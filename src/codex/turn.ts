import { resumeThread, type workSession } from "./sessions.ts";
import type { Notification, Rpc } from "./rpc.ts";
import { check, UserError, type Role } from "../config.ts";

export const textInput = (text: string) => ({ type: "text", text, text_elements: [] });
export const style =
  "先直接回答用户的问题，日常追问用几句白话，用户要细节再展开。省略寒暄、收到和准备做什么的开场。" +
  "谈任务时按单号区分已完成、已交接和已验证，别把发单当成接单。卡住就说清原因、影响、接下来谁处理，只有确实等用户决定才说去哪回复什么。" +
  "追问原因或进度不代表同意执行，不新派单、不重试。不要显示内部推理、密钥或原始命令参数。";
export function options(role: Role, cwd: string, instructions = role.instructions) {
  return {
    cwd,
    sandbox: role.sandbox ?? "read-only",
    approvalPolicy: "never",
    developerInstructions: [style, instructions].join("\n"),
  };
}
export function lastAnswer(turn: any) {
  return (turn?.items ?? [])
    .filter((i: any) => i.type === "agentMessage" && i.phase !== "commentary")
    .map((i: any) => i.text)
    .join("\n\n");
}
export async function interrupt(rpc: Rpc, threadId: string, turnId?: string) {
  const arg = { threadId };
  const res = await rpc.request("thread/goal/get", arg).catch(() => null);
  if (res?.goal?.status === "active")
    await rpc.request("thread/goal/set", { threadId, status: "paused", origin: "user" }).catch(() => {});
  if (turnId) await rpc.request("turn/interrupt", { threadId, turnId });
  await rpc.request("thread/backgroundTerminals/clean", arg).catch(() => {});
}
export type Job = {
  role: Role;
  cwd: string;
  text: string;
  settings?: object;
  schema?: object;
  ephemeral?: boolean;
  session?: ReturnType<typeof workSession>;
  withoutEnvironment?: boolean;
  thread?: string;
  turn?: string;
  started?: (thread: string, turn?: string) => void;
  event?: (n: Notification) => void;
  signal?: AbortSignal;
};

// 新任务先落线程号再启动。进程恢复时只订阅原轮次，绝不自动重放操作。
export async function runJob(rpc: Rpc, job: Job): Promise<string> {
  if (job.session && job.thread) check(job.turn, "原轮次状态未知，已暂停，未重复执行。");
  const opts = options(job.role, job.cwd);
  const { thread, readOnly } = job.thread
    ? await resumeThread(rpc, job.thread, { ...opts, excludeTurns: false }, "recover").catch((e) => {
        throw e instanceof UserError ? e : new UserError("无法核实原轮次的结果，已暂停，未重复执行。");
      })
    : job.session
      ? await job.session.open(rpc, opts)
      : await rpc.request("thread/start", {
          ...opts,
          ephemeral: !!job.ephemeral,
          ...(job.withoutEnvironment ? { environments: [] } : {}),
        });
  try {
    return await runTurn(rpc, job, thread);
  } finally {
    if (!readOnly && (job.ephemeral || job.session))
      await rpc.request("thread/unsubscribe", { threadId: thread.id }).catch(() => {});
  }
}
async function runTurn(rpc: Rpc, job: Job, thread: any) {
  const threadId = thread.id;
  const prior = job.thread ? thread.turns?.findLast((t: any) => !job.turn || t.id === job.turn) : undefined;
  if (job.thread) {
    check(prior, "原轮次状态未知，已暂停，未重复执行。");
    if (prior.status !== "inProgress") {
      check(prior.status === "completed", "原任务已中断，请核对执行结果。");
      return lastAnswer(prior);
    }
  }
  job.signal?.throwIfAborted();
  let id: string | undefined = prior?.id;
  let answer = "";
  const parts = new Map<string, string>();
  const done = Promise.withResolvers<string>();
  const unsubscribe = rpc.subscribe((n) => {
    const p = n.params;
    if (p?.threadId !== threadId) return;
    const turn = p.turn?.id ?? p.turnId;
    if (id && turn && turn !== id) return;
    job.event?.(n);
    if (n.method === "turn/started") id = p.turn.id;
    if (n.method === "item/agentMessage/delta") parts.set(p.itemId, (parts.get(p.itemId) ?? "") + p.delta);
    if (n.method === "item/completed" && p.item.type === "agentMessage") {
      parts.delete(p.item.id);
      if (p.item.phase !== "commentary") answer += (answer ? "\n\n" : "") + p.item.text;
    }
    if (n.method === "turn/completed") {
      if (p.turn.status === "completed")
        done.resolve(lastAnswer(p.turn) || answer || [...parts.values()].join("\n"));
      else done.reject(new UserError("本轮未完成，请核对执行结果。"));
    }
  });
  done.promise.catch(() => {});
  const abort = () => {
    void interrupt(rpc, threadId, id).catch(() => {});
    done.reject(new UserError("本次任务已停止。"));
  };
  job.signal?.addEventListener("abort", abort, { once: true });
  try {
    if (!prior) {
      job.started?.(threadId);
      const result = await rpc.request("turn/start", {
        threadId,
        input: [textInput(job.text)],
        ...job.settings,
        outputSchema: job.schema,
      });
      id = result.turn.id;
      if (job.signal?.aborted) abort();
      else job.started?.(threadId, id);
    } else {
      const snapshot = await rpc.request("thread/read", { threadId, includeTurns: true });
      const current = snapshot.thread.turns.find((t: any) => t.id === id);
      if (current?.status === "completed") done.resolve(lastAnswer(current));
      else check(current?.status === "inProgress", "无法确认原任务状态，已暂停。");
    }
    return await done.promise;
  } finally {
    unsubscribe();
    job.signal?.removeEventListener("abort", abort);
  }
}
export const objectSchema = (properties: Record<string, object>) => ({
  type: "object",
  properties,
  additionalProperties: false,
  required: Object.keys(properties),
});
export const stringField = { type: "string" };
export function parseAnswer(text: string) {
  try {
    return JSON.parse(
      text
        .trim()
        .replace(/^\x60\x60\x60(?:json)?\s*/, "")
        .replace(/\s*\x60\x60\x60$/, ""),
    );
  } catch {
    throw new UserError("模型没有生成有效的结构化结果，请重新生成。");
  }
}
