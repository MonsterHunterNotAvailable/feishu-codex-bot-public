import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import type { Team } from "../src/config.ts";
import type { Notification, Rpc, ToolCall } from "../src/codex/rpc.ts";
import { Store } from "../src/tasks/store.ts";
import { Flow } from "../src/workflows/flow.ts";
import { Scheduler, type Execute, type Deliver } from "../src/scheduler/index.ts";

export function folder(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "fcb-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
export function makeTeam(n = 1, multi = false): Team {
  return {
    apps: Array.from({ length: multi ? n : 1 }, (_, i) => ({ id: "a" + i })),
    roles: Array.from({ length: n }, (_, i) => ({
      id: "role" + i,
      name: "角色" + i,
      app: "a" + (multi ? i : 0),
      instructions: "处理任务",
    })),
  };
}
export function fixture(t: TestContext, team = makeTeam(2), fn?: Execute, deliver?: Deliver) {
  let now = Date.parse("2026-01-01T00:00Z");
  const home = folder(t);
  const db = new Store(home, () => now);
  const flow = new Flow(db, team, home);
  const sent: string[] = [];
  const scheduler = new Scheduler(
    flow,
    fn ?? (async () => ({ outcome: "done", summary: "完成了" })),
    deliver ??
      (async (role, body) => {
        sent.push(body);
        return {
          owner: "owner",
          message: "m" + sent.length,
          app: team.roles.find((r) => r.id === role)!.app,
        };
      }),
  );
  t.after(() => {
    scheduler.stop();
    db.close();
  });
  const run = async () => {
    await scheduler.tick();
    await scheduler.settle();
  };
  return {
    home,
    db,
    flow,
    team,
    scheduler,
    sent,
    run,
    advance: (ms: number) => (now += ms),
    actor: () => ({ app: "a0", sender: "owner", p2p: true, at: now, message: "r" + now }),
  };
}
export const models = [
  {
    model: "small",
    defaultReasoningEffort: "medium",
    supportedReasoningEfforts: [{ reasoningEffort: "medium" }],
    serviceTiers: [],
  },
  {
    model: "large",
    defaultReasoningEffort: "medium",
    supportedReasoningEfforts: [{ reasoningEffort: "medium" }, { reasoningEffort: "high" }],
    serviceTiers: [{ id: "priority" }],
  },
];
export class FakeRpc implements Rpc {
  calls: { method: string; p: any }[] = [];
  events = new Set<(n: Notification) => void>();
  answer = "测试回答";
  auto = true;
  seq = 0;
  turns = new Map<string, any>();
  onTool = async (_call: ToolCall) => "";
  subscribe(fn: (n: Notification) => void) {
    this.events.add(fn);
    return () => {
      this.events.delete(fn);
    };
  }
  emit(method: string, params: any) {
    for (const fn of this.events) fn({ method, params });
  }
  finish(threadId: string, text = this.answer, status = "completed") {
    const turn = this.turns.get(threadId);
    const item = { id: "i1", type: "agentMessage", text, phase: "final_answer" };
    this.emit("item/started", { threadId, item });
    this.emit("item/agentMessage/delta", { threadId, itemId: "i1", delta: text });
    this.emit("item/completed", { threadId, item });
    turn.status = status;
    turn.items = [item];
    this.emit("turn/completed", { threadId, turn });
    this.emit("thread/status/changed", { threadId, status: { type: "idle" } });
  }
  async request(method: string, p: any): Promise<any> {
    this.calls.push({ method, p });
    const threadId = p.threadId;
    switch (method) {
      case "thread/start":
        return { thread: { id: "thread" + ++this.seq, turns: [] } };
      case "thread/loaded/list":
        return { data: [...this.turns.keys()] };
      case "thread/resume":
      case "thread/read": {
        const turn = this.turns.get(threadId);
        return {
          thread: {
            id: threadId,
            turns: turn ? [turn] : [],
            status: { type: turn?.status === "inProgress" ? "active" : "idle" },
          },
        };
      }
      case "turn/start": {
        const turn = { id: "turn" + ++this.seq, status: "inProgress", items: [] };
        this.turns.set(threadId, turn);
        this.emit("thread/status/changed", { threadId, status: { type: "active" } });
        this.emit("turn/started", { threadId, turn });
        if (this.auto) queueMicrotask(() => this.finish(threadId));
        return { turn };
      }
      case "turn/interrupt":
        this.finish(threadId, "", "interrupted");
        return {};
      case "account/read":
        return { account: { type: "chatgpt" } };
      case "config/read":
        return { config: { model: "small" } };
      case "model/list":
        return { data: models };
      case "account/rateLimits/read":
        return { rateLimits: { primary: { usedPercent: 10, windowDurationMins: 300 } } };
      default:
        return {};
    }
  }
}
