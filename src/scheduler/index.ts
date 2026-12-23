import { randomUUID } from "node:crypto";
import { friendly, workdir, check } from "../config.ts";
import { workSession, archiveFinished } from "../codex/sessions.ts";
import { runJob } from "../codex/turn.ts";
import type { Rpc } from "../codex/rpc.ts";
import { turnSettings } from "../codex/settings.ts";
import { stageText, terminal, type Receipt, type Task } from "../tasks/store.ts";
import { Flow } from "../workflows/flow.ts";
import {
  acceptsRunningNote,
  policyFor,
  promptText,
  replyHint,
  resultOf,
  resultSchema,
  roleOf,
  type Result,
} from "../workflows/policy.ts";
import { steps } from "../feishu/output.ts";
import { wakeTimers } from "./timers.ts";

export type { Receipt } from "../tasks/store.ts";
export type Deliver = (role: string, body: string, key: string) => Promise<Receipt>;
export type Execute = (
  task: Task,
  signal: AbortSignal,
  started: (thread: string, turn?: string) => void,
  progress: (step: string) => void,
) => Promise<Result>;
export function executor(flow: Flow, rpc: Rpc): Execute {
  return async (t, signal, started, progress) => {
    const { role, text } = policyFor(flow.team, t);
    const cwd = t.workspace || workdir(flow.home, role);
    const settings = await turnSettings(rpc, flow.db, cwd, role.id);
    const session = workSession(flow.db, role, {
      ticket: "T-" + t.id,
      stage: t.stage,
      label: stageText[t.stage],
      timer: t.stage === "work" ? t.schedule : undefined,
      mode: t.stage === "work" || !t.schedule ? t.session : undefined,
      approval: t.stage === "operate" || t.stage === "package" ? t.approval?.message : undefined,
    });
    const response = await runJob(rpc, {
      session,
      role,
      cwd,
      text,
      signal,
      settings,
      schema: resultSchema,
      thread: t.thread,
      turn: t.turn,
      started,
      event: (n) => {
        if (n.method === "item/started") {
          const label = steps[n.params.item?.type];
          if (label) progress(label);
        }
      },
    });
    return resultOf(response);
  };
}

export class Scheduler {
  private jobs = new Map<number, { controller: AbortController; run: Promise<void> }>();
  private pump?: Promise<void>;
  private interval?: NodeJS.Timeout;
  private retry = new Map<string, number>();
  onChange: () => void = () => {};
  constructor(
    readonly flow: Flow,
    private execute: Execute,
    private deliver: Deliver,
    private rpc?: Rpc,
  ) {}
  get db() {
    return this.flow.db;
  }
  start() {
    if (this.interval) return;
    this.interval = setInterval(() => this.kick(), 2000);
    this.kick();
  }
  stop() {
    clearInterval(this.interval);
    this.interval = undefined;
  }
  kick() {
    void this.tick().catch(() => console.warn("调度检查失败，下次继续。"));
  }
  tick() {
    return (this.pump ??= this.scan().finally(() => {
      this.pump = undefined;
    }));
  }
  async settle() {
    while (this.jobs.size) await Promise.all([...this.jobs.values()].map((j) => j.run));
  }
  private async scan() {
    const team = this.flow.team;
    wakeTimers(this.db, team.timezone);
    const active = this.db.list();
    for (const t of active) {
      if (t.state === "sleeping" && t.due! <= this.db.now())
        this.db.save({ ...t, state: "queued", due: undefined }, "已到观察时间，继续原单。");
      if (t.state === "running" && !this.jobs.has(t.id)) {
        if (t.thread) this.launch(t);
        else this.flow.pause(t, "服务在接单期间中断，执行结果未知，已保留现场。");
      }
    }
    const load = new Map<string, number>();
    const pending = this.db.list();
    for (const t of pending) if (t.state === "running") load.set(t.role, (load.get(t.role) ?? 0) + 1);
    for (const t of pending) {
      if (t.state !== "queued" || this.jobs.has(t.id)) continue;
      if (this.jobs.size >= (team.concurrency ?? Math.max(2, team.roles.length))) break;
      const role = team.roles.find((r) => r.id === t.role);
      if (!role) {
        this.flow.pause(t, "负责角色不存在，请检查配置。");
        continue;
      }
      const busy = load.get(t.role) ?? 0;
      if (busy >= (role.parallel ?? 1)) continue;
      const current = this.db.atomic(() => {
        const task = this.db.save(
          { ...t, state: "running", attempt: randomUUID(), retrying: undefined },
          t.retrying ? `${role.name} 正在重试。` : `${role.name} 已接单，开始${stageText[t.stage]}。`,
        );
        if (!t.quiet && !t.retrying) {
          const hint = acceptsRunningNote(t) ? "\n" + replyHint : "";
          const handoff = t.handoffs && t.feedback === t.note ? "\n" + t.note.slice(0, 180) : "";
          this.db.notify(task, task.note + "\n" + task.title.slice(0, 180) + handoff + hint);
        }
        return task;
      });
      load.set(role.id, busy + 1);
      this.launch(current);
    }
    await this.flush();
    if (this.rpc) {
      const timers = new Set(
        this.db
          .timers()
          .filter(
            (t) => (t.session ?? team.roles.find((r) => r.id === t.role)?.sessions?.timer) === "persistent",
          )
          .map((t) => String(t.id)),
      );
      for (const t of this.db.list()) if (t.schedule) timers.add(t.schedule);
      await archiveFinished(
        this.db,
        this.rpc,
        ({ ticket, timer }) => {
          if (timer) return !timers.has(timer);
          const id = Number(ticket.slice(2));
          return !this.jobs.has(id) && terminal(this.db.get(id));
        },
        team.apps.map((app) => app.id),
      );
    }
    this.onChange();
  }
  private launch(t: Task) {
    const controller = new AbortController();
    const run = Promise.resolve()
      .then(async () => {
        // Replies can update the task while the model runs. Preserve them in progress and result writes.
        const live = () => {
          const value = this.db.get(t.id);
          check(value.state === "running" && value.attempt === t.attempt, "本轮任务已结束。");
          return value;
        };
        try {
          const current = this.flow.prepare(live());
          if (current.stage === "merge") {
            this.flow.merge(current);
            return;
          }
          let lastProgress = 0;
          const result = await this.execute(
            current,
            controller.signal,
            (thread, turn) => {
              if (!controller.signal.aborted) this.db.save({ ...live(), thread, turn });
            },
            (step) => {
              if (controller.signal.aborted || this.db.now() - lastProgress < 5000) return;
              const task = live();
              const label = stageText[task.stage] + " · " + step;
              if (task.note === label) return;
              lastProgress = this.db.now();
              this.db.save({ ...task, note: label });
            },
          );
          if (!controller.signal.aborted) this.flow.result(live(), result);
        } catch (e) {
          const latest = this.db.get(t.id);
          if (!controller.signal.aborted && latest.state === "running" && latest.attempt === t.attempt)
            this.flow.pause(latest, friendly(e));
        }
      })
      .finally(() => {
        this.jobs.delete(t.id);
        if (this.interval) setImmediate(() => this.kick());
      });
    this.jobs.set(t.id, { controller, run });
  }
  cancel(id: number) {
    const t = this.db.get(id);
    check(!terminal(t), "这张单已结束。");
    this.jobs.get(id)?.controller.abort();
    return this.flow.cancel(t, "已停止后续步骤。发生过的外部操作不会撤销。");
  }
  private async send(role: string, body: string, key: string) {
    if ((this.retry.get(key) ?? 0) > this.db.now()) return;
    try {
      const r = await this.deliver(role, body, key);
      check(r?.message && r.owner && r.app === roleOf(this.flow.team, role).app, "没有收到送达回执。");
      this.retry.delete(key);
      return r;
    } catch {
      if (!this.retry.has(key)) console.warn("私聊未送达，保留通知并稍后重试。");
      this.retry.set(key, this.db.now() + 30000);
    }
  }
  private async flush() {
    const failed = new Set<string>();
    for (const n of this.db.notices()) {
      const group = n.role + ":" + n.task;
      if (failed.has(group)) continue;
      const receipt = await this.send(n.role, n.body, "notice-" + n.id);
      if (receipt) this.db.sent(n, receipt);
      else failed.add(group);
    }
    // 每个应用私聊同一时刻只有一个可直接回答的请求。
    const waiting = new Set(
      this.db
        .list()
        .filter((t) => t.state === "waiting")
        .map((t) => t.prompt?.receipt?.app),
    );
    for (const t of this.db.list().sort((a, b) => a.updated - b.updated || a.id - b.id)) {
      if (t.state !== "asking" || !t.prompt) continue;
      const role = t.prompt.role;
      const app = roleOf(this.flow.team, role).app;
      if (waiting.has(app)) continue;
      waiting.add(app);
      const receipt = await this.send(role, promptText(t, t.prompt), `approval-${t.id}-${t.version}`);
      if (!receipt || this.db.get(t.id).version !== t.version) continue;
      const prompt = t.prompt;
      this.db.atomic(() => {
        if (prompt.kind === "question") this.db.linkReply(t.id, receipt);
        this.db.save(
          { ...t, prompt: { ...prompt, receipt: { ...receipt, at: this.db.now() } }, state: "waiting" },
          "已私聊送达，等你回复。",
        );
      });
    }
  }
}
