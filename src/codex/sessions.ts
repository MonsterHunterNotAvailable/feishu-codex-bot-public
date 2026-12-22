import { check, type Role, type Sessions } from "../config.ts";
import type { Store } from "../tasks/store.ts";
import type { Rpc } from "./rpc.ts";

type Client = Pick<Rpc, "request">;
type Binding = {
  key: string;
  role: string;
  ticket: string;
  timer?: string;
  thread: string;
  retryAt?: number;
};
type Work = {
  ticket: string;
  stage: string;
  label: string;
  timer?: string;
  mode?: Sessions["task"] | Sessions["timer"];
  // Keep different approvals for the same ticket separate.
  approval?: string;
};

export function sessionText(r: Pick<Role, "sessions">) {
  const s = r.sessions;
  return [
    s?.chat === "ephemeral" ? "对话逐次独立" : "对话长期保留",
    s?.task === "ephemeral" ? "任务逐次独立" : "任务结单归档",
    s?.timer === "persistent" ? "循环跨期接续" : "循环每期独立",
  ].join(" · ");
}

export function sessionArg(text: string, timer: true): { text: string; mode?: Sessions["timer"] };
export function sessionArg(text: string, timer: false): { text: string; mode?: Sessions["task"] };
export function sessionArg(text: string, timer: boolean) {
  const m = /^--session(?:=|\s+|$)(\S*)(?:\s+|$)/.exec(text);
  if (!m) return { text };
  const mode = m[1];
  const other = timer ? "persistent" : "task";
  check(mode === "ephemeral" || mode === other, "会话策略可选 " + other + " 或 ephemeral。");
  return { text: text.slice(m[0].length).trim(), mode };
}

// A binding survives completed turns. It never owns a task's state or permission to run.
export function workSession(db: Store, role: Role, work: Work) {
  const { ticket, stage, timer, label, approval } = work;
  const mode = work.mode ?? (timer ? (role.sessions?.timer ?? "ephemeral") : (role.sessions?.task ?? "task"));
  const ephemeral = mode === "ephemeral";
  const scope = timer ? "timer:" + timer : "task:" + ticket;
  const key = "session:" + JSON.stringify([role.app, role.id, scope, stage, approval]);
  return {
    ephemeral,
    async open(rpc: Client, opts: object) {
      const prior = !ephemeral && db.read<Binding | undefined>(key, undefined);
      if (prior) {
        const r = await rpc.request("thread/resume", { ...opts, threadId: prior.thread, excludeTurns: true });
        check(
          r.thread.id === prior.thread && r.thread.status?.type !== "active",
          "原会话仍在执行或未正确恢复，请核对原单。",
        );
        return r;
      }
      const r = await rpc.request("thread/start", { ...opts, ephemeral });
      if (!ephemeral) {
        const thread = r.thread.id;
        db.write(key, { key, role: role.id, ticket, timer, thread } satisfies Binding);
        const name = [timer ? "循环 #" + timer : ticket, role.name, label].join(" · ");
        await rpc.request("thread/name/set", { threadId: thread, name }).catch(() => {});
      }
      return r;
    },
  };
}

// Only retire bindings explicitly closed by the owning board. Never sweep unrelated chats.
export async function archiveFinished(db: Store, rpc: Client, finished: (b: Binding) => boolean) {
  for (const b of db.values<Binding>("session:")) {
    if ((b.retryAt ?? 0) > db.now() || !finished(b)) continue;
    try {
      await rpc.request("thread/archive", { threadId: b.thread });
      db.remove(b.key);
    } catch {
      db.write(b.key, { ...b, retryAt: db.now() + 60000 });
      console.warn("会话归档未完成，稍后重试。");
    }
  }
}
