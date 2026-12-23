import { check, UserError, type Role, type Sessions } from "../config.ts";
import type { Store } from "../tasks/store.ts";
import type { Rpc } from "./rpc.ts";

type Client = Pick<Rpc, "request">;
type ArchiveJob = { key: string; thread: string; retryAt?: number };
type Binding = ArchiveJob & {
  role: string;
  ticket: string;
  timer?: string;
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

// Only failures before turn/start may assert that no new action was submitted.
export function openingFailed(error: unknown): never {
  const rpc = error as { code?: number; rpcMethod?: string } | undefined;
  const safe =
    error instanceof UserError
      ? error
      : new UserError("Codex 未能打开会话。本轮未提交新操作，原进度已保留。");
  throw Object.assign(safe, { sessionOpenFailed: true, rpcMethod: rpc?.rpcMethod, code: rpc?.code });
}

// A desktop window may own the writer even after a turn has ended. Recovery of a
// submitted turn is read-only in that case. Only a new turn may use a fork.
export async function resumeThread(rpc: Client, threadId: string, opts: object, purpose: "next" | "recover") {
  try {
    const result = await rpc.request("thread/resume", { ...opts, threadId });
    check(result.thread?.id === threadId, "返回的会话与原会话不符，已停止。");
    if (purpose === "next") check(result.thread.status?.type !== "active", "原会话仍在执行，未重复提交。");
    return result;
  } catch (error) {
    const e = error as { rpcMessage?: string; message?: string };
    if (!/already has an active writer/i.test(e?.rpcMessage ?? e?.message ?? "")) throw error;
    const { thread } = await rpc.request("thread/read", { threadId, includeTurns: true });
    check(thread?.id === threadId, "无法核对原会话，未启动新操作。");
    check(
      thread.status?.type !== "active" && thread.turns?.at(-1)?.status !== "inProgress",
      "原会话仍在执行，未重复提交。",
    );
    if (purpose === "recover") return { thread, readOnly: true };
    const result = await rpc.request("thread/fork", {
      ...opts,
      threadId,
      ephemeral: false,
      excludeTurns: true,
    });
    check(
      result.thread?.id &&
        result.thread.id !== threadId &&
        result.thread.status?.type !== "active" &&
        (!result.thread.forkedFromId || result.thread.forkedFromId === threadId),
      "未能接续原会话，已保留原进度。",
    );
    return result;
  }
}

// Start at a binding explicitly closed by its owner. Never search by name.
export async function archiveThread(rpc: Client, threadId: string) {
  let child: { name?: string; cwd?: string } | undefined;
  while (threadId) {
    const { thread } = await rpc.request("thread/read", { threadId, includeTurns: false });
    check(thread?.id === threadId, "归档时无法核实原会话。");
    if (child && (!child.name || child.name !== thread.name || child.cwd !== thread.cwd)) break;
    check(thread.status?.type !== "active", "会话还在执行，稍后归档。");
    if (!/[\\/]archived_sessions[\\/][^\\/]+$/.test(thread.path ?? ""))
      await rpc.request("thread/archive", { threadId });
    child = thread;
    threadId = thread.forkedFromId;
  }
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
      const r = await (
        prior
          ? resumeThread(rpc, prior.thread, { ...opts, excludeTurns: true }, "next")
          : rpc.request("thread/start", { ...opts, ephemeral })
      ).catch(openingFailed);
      check(r.thread?.id && r.thread.status?.type !== "active", "会话仍在执行或未正确恢复，请核对原单。");
      if (!ephemeral && (!prior || prior.thread !== r.thread.id)) {
        const thread = r.thread.id;
        db.write(key, { key, role: role.id, ticket, timer, thread } satisfies Binding);
        const name = [timer ? "循环 #" + timer : ticket, role.name, label].join(" · ");
        await rpc.request("thread/name/set", { threadId: thread, name }).catch(() => {});
      }
      return r;
    },
  };
}

export async function tryArchive(db: Store, rpc: Client, job: ArchiveJob) {
  try {
    await archiveThread(rpc, job.thread);
    db.remove(job.key);
    return true;
  } catch {
    db.write(job.key, { ...job, retryAt: db.now() + 60000 });
    if (!job.retryAt) console.warn("会话暂时无法归档，一分钟后重试。");
    return false;
  }
}

// Retire only explicit closures. In a shared store, each server owns its apps' cleared chats.
export async function archiveFinished(
  db: Store,
  rpc: Client,
  finished: (b: Binding) => boolean,
  apps: string[] = [],
) {
  for (const b of db.values<Binding>("session:")) {
    if ((b.retryAt ?? 0) <= db.now() && finished(b)) await tryArchive(db, rpc, b);
  }
  for (const chat of db.values<ArchiveJob & { app: string }>("cleared:")) {
    if ((chat.retryAt ?? 0) <= db.now() && apps.includes(chat.app)) await tryArchive(db, rpc, chat);
  }
}
