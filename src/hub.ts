import type { NormalizedMessage, CardActionEvent } from "@larksuiteoapi/node-sdk";
import { createHash } from "node:crypto";
import { check, friendly, workdir, type Team } from "./config.ts";
import { Flow } from "./workflows/flow.ts";
import { decision, replyHint } from "./workflows/policy.ts";
import { Scheduler, executor, type Execute } from "./scheduler/index.ts";
import { addTimer, localTime } from "./scheduler/timers.ts";
import { Panels, type Bound, type Context, type PanelAction } from "./cards/controller.ts";
import type { Rpc } from "./codex/rpc.ts";
import { sessionArg } from "./codex/sessions.ts";
import { Chats, type ChatBridge } from "./codex/chat.ts";
import { apply, catalog, snapshot } from "./codex/settings.ts";
import { propose } from "./codex/roles.ts";
import { Store } from "./tasks/store.ts";
import { followup, statusShortcut } from "./feishu/questions.ts";

const aliases: Record<string, string> = {
  new: "clear",
  reset: "clear",
  limits: "usage",
  settings: "codex",
  modelsettings: "codex",
  模型设置: "codex",
  任务: "task",
  派单: "task",
  补充: "note",
  运维: "ops",
  每天: "daily",
  循环: "timers",
  角色: "roles",
};
function taskId(input: string) {
  const id = /^(?:t-?)?([1-9]\d*)$/i.exec(input);
  check(id, "请带上任务号，例如 T-1。");
  return Number(id[1]);
}
const split = (s: string) => [s.split(/\s/)[0], s.slice(s.split(/\s/)[0].length).trim()];
/** Integration for teams that already operate their own board and approval queue. */
export type TeamBridge = {
  chat: ChatBridge;
  panel: PanelAction;
  receive(ctx: Context, message: NormalizedMessage, owner: boolean): Promise<boolean>;
  groupMember?(message: NormalizedMessage, isBot: boolean): boolean;
};
export class Hub {
  readonly scheduler: Scheduler;
  readonly chats: Chats;
  readonly panels: Panels;
  readonly flow: Flow;
  constructor(
    readonly home: string,
    readonly team: Team,
    readonly db: Store,
    readonly rpc: Rpc,
    readonly apps: Map<string, Bound>,
    execute?: Execute,
    settleMs?: number,
    private bridge?: TeamBridge,
  ) {
    this.flow = new Flow(db, team, home);
    this.scheduler = new Scheduler(
      this.flow,
      execute ?? executor(this.flow, rpc),
      async (role, body, key) => {
        const r = team.roles.find((r) => r.id === role)!;
        const b = this.apps.get(r.app)!;
        const uuid = createHash("sha256")
          .update(home + key)
          .digest("hex")
          .slice(0, 40);
        const message = await b.bot.notify(b.owner, body, uuid);
        return { app: r.app, owner: b.owner, message };
      },
      rpc,
    );
    this.chats = new Chats(
      home,
      team,
      db,
      rpc,
      new Map([...apps].map(([id, b]) => [id, b.bot])),
      (by, to, title) => this.flow.assign(to, title, by).id,
      settleMs,
      bridge?.chat,
    );
    this.panels = new Panels(home, this.scheduler, rpc, this.chats, bridge?.panel);
    this.scheduler.onChange = () => this.panels.refresh();
  }
  async start() {
    await this.chats.restore();
    if (this.bridge) return;
    for (const b of this.apps.values()) await this.panels.restore(b);
    this.scheduler.start();
  }
  stop() {
    this.scheduler.stop();
    this.chats.dispose();
  }
  async card(app: string, e: CardActionEvent) {
    const b = this.apps.get(app)!;
    const value = e.action?.value as any;
    if (value?.act === "stop" && typeof value.run === "string")
      return this.chats.stopCard(app, e.chatId, e.operator.openId, value.run, e.messageId);
    return this.panels.handle(b, e);
  }
  async receive(id: string, m: NormalizedMessage) {
    const b = this.apps.get(id)!;
    const { app, bot, owner } = b;
    const group = m.chatType === "group";
    const raw = m.raw as any;
    const sender = raw?.sender ?? raw?.event?.sender;
    const isBot = ["bot", "app"].includes(sender?.sender_type);
    const isOwner =
      !isBot &&
      (owner.startsWith("on_")
        ? sender?.sender_type === "user" &&
          sender.sender_id?.open_id === m.senderId &&
          sender.sender_id?.union_id === owner
        : owner === m.senderId);
    if (group && (!app.groups || app.groups === "off")) return;
    const member = group && this.bridge?.groupMember?.(m, isBot);
    if (isBot) {
      if (!group || !m.mentionedBot || (!member && !app.trustedBots?.includes(m.senderId))) return;
    } else if (!isOwner && !member && !app.allowedUsers?.includes(m.senderId)) return;
    if (!m.messageId || !this.db.first("in:" + id + ":" + m.messageId)) return;
    const judge = group && !m.mentionedBot;
    if (judge && app.groups !== "judge") return;
    const count = "relay:" + id + ":" + m.chatId;
    const n = isBot ? this.db.read<number>(count, 0) + 1 : 0;
    this.db.write(count, n);
    if (n > 10) {
      if (n === 11) await bot.sendText(m.chatId, "机器人已连续接力 10 次，等你决定下一步。");
      return;
    }
    const ctx: Context = { ...b, chat: m.chatId, actor: m.senderId, role: this.panels.selected(b, m.chatId) };
    try {
      if (this.bridge && (await this.bridge.receive(ctx, m, isOwner))) return;
      const text = (m.content ?? "").trim();
      if (!group && isOwner) {
        if (text.startsWith("/") || text === "模型设置") return await this.command(ctx, text, m.messageId);
        if (!this.bridge && m.chatType === "p2p" && !m.resources?.length) {
          const shortcut = statusShortcut(text, this.chats.status(ctx.role, m.chatId).busy);
          if (shortcut) return await this.command(ctx, shortcut, m.messageId);
        }
        const answer = this.bridge ? undefined : decision(text);
        const target =
          !this.bridge &&
          m.chatType === "p2p" &&
          m.replyToMessageId &&
          text &&
          !m.resources?.length &&
          !followup(text)
            ? this.db.replyTask({ app: id, owner, message: m.replyToMessageId })
            : undefined;
        if (target) {
          const question =
            target.prompt?.kind === "question" && target.prompt.receipt?.message === m.replyToMessageId;
          const resume = text === "继续" && !target.prompt && !target.approval;
          if (!answer || resume || (question && answer === "yes"))
            return await this.addNote(ctx, target.id, text);
        }
        if (answer) {
          const at = Number(m.createTime);
          const t = this.flow.decide(
            {
              app: id,
              p2p: true,
              sender: owner,
              at: at < 1e11 ? at * 1000 : at,
              message: m.messageId,
              replyTo: m.replyToMessageId,
              discussionAt: this.chats.discussionAt(ctx.role, m),
            },
            answer,
          );
          if (t) {
            await bot.sendText(m.chatId, `T-${t.id} · ${t.note}`);
            this.scheduler.kick();
            return;
          }
        }
        if (target) {
          await bot.sendText(m.chatId, `T-${target.id} · 如需确认或取消，请回复对应的确认消息。`);
          return;
        }
      }
      if (text || m.resources?.length) await this.chats.message(ctx.role, m, isOwner, judge);
    } catch (e) {
      if (!judge) await bot.sendText(m.chatId, friendly(e));
    }
  }
  private async taskReply(ctx: Context, id: number, body: string) {
    const message = await ctx.bot.sendText(ctx.chat, `T-${id} ${body}`);
    this.db.linkReply(id, { app: ctx.app.id, owner: ctx.owner, message });
    this.scheduler.kick();
  }
  private async addNote(ctx: Context, id: number, text: string) {
    const task = this.flow.note(id, text);
    await this.taskReply(ctx, id, task.note);
  }
  private async command(ctx: Context, text: string, message: string) {
    const { bot, role, chat } = ctx;
    const reply = async (s: string) => {
      await bot.sendText(chat, s);
    };
    const [cmd, args] = split(text.replace(/^\//, ""));
    const k = cmd.toLowerCase(),
      op = Object.hasOwn(aliases, k) ? aliases[k] : k;
    const [first, rest] = split(args);
    if (op === "codex" || (!args && ["model", "speed", "effort", "fast"].includes(op)))
      return this.panels.show(ctx, "home");
    if (op === "ping") return reply(role.name + " 在线。");
    if (op === "role" && args) return reply(this.panels.switch(ctx, args));
    if (op === "roles" || op === "role") {
      if (!args) return this.panels.show(ctx, "roles");
      const done = bot.typing(message).catch(() => undefined);
      try {
        const draft = await propose(this.rpc, this.home, this.team, ctx.app.id, args);
        await this.panels.show(ctx, "draft", draft);
      } finally {
        const cleanup = await done;
        await cleanup?.().catch(() => {});
      }
      return;
    }
    if (["model", "speed", "effort", "fast"].includes(op)) {
      const speed: Record<string, string> = {
        fast: "priority",
        on: "priority",
        off: "default",
        normal: "default",
      };
      const key = op === "fast" ? "speed" : op;
      const value = key === "speed" && Object.hasOwn(speed, args) ? speed[args] : args;
      const c = await catalog(this.rpc, workdir(this.home, role));
      apply(this.db, [role.id], snapshot(this.db).version, c, { targets: [role.id], [key]: value });
      return reply("下轮生效。\n" + (await this.panels.command(ctx, "status")));
    }
    if (this.bridge) return reply(await this.panels.command(ctx, op === "cancel" && !args ? "stop" : op));
    if (op === "tasks" || op === "pending") {
      if (args === "pin") return this.panels.show(ctx, "tasks", undefined, true);
      return this.panels.show(ctx, args ? "task:" + taskId(args) : op);
    }
    if (op === "task" || op === "ops") {
      const target = op === "ops" ? this.team.roles.find((r) => r.operations)?.id : first;
      check(target, op === "ops" ? "请先指定运维角色。" : "用法　/task 角色ID 需求");
      const { text, mode } = sessionArg(op === "ops" ? args : rest, false);
      const t = this.flow.assign(target, text, undefined, { assignedBy: role.id, session: mode });
      return this.taskReply(ctx, t.id, `已派给 ${t.role}。\n${replyHint}`);
    }
    if (op === "note") return this.addNote(ctx, taskId(first), rest);
    if (op === "cancel" && args) {
      const id = taskId(first);
      const task = this.scheduler.cancel(id);
      await reply(`T-${id} · ${task.note}`);
      this.scheduler.kick();
      return;
    }
    if (op === "daily" || op === "every" || op === "watch") {
      const time =
        op === "daily" || (op === "watch" && first.includes(":"))
          ? { at: first }
          : { everyMinutes: Number(first) };
      const { text, mode } = sessionArg(rest, true);
      const timer = addTimer(
        this.db,
        role.id,
        text,
        { ...time, session: mode },
        this.team.timezone,
        op === "watch",
      );
      const modeText = (timer.session ?? role.sessions?.timer) === "persistent" ? "跨期接续" : "每期独立";
      return reply(
        `循环 #${timer.id} 已设置（${modeText}），${role.name} 下次执行时间 ${localTime(timer.next, this.team.timezone)}。`,
      );
    }
    if (op === "timers" && ["stop", "停止"].includes(first)) {
      const id = Number(rest.replace(/^#/, ""));
      this.db.dropTimer(id);
      return reply("已停止循环 #" + id + "，已生成的任务保留。");
    }
    return reply(await this.panels.command(ctx, op === "cancel" ? "stop" : op));
  }
}
