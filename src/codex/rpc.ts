import WebSocket from "ws";
import { join, resolve } from "node:path";
import { existsSync, readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { spawn, spawnSync } from "node:child_process";
import { parseEnv } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { check, UserError, type Team } from "../config.ts";

export type Notification = { method: string; params: any };
export type ToolCall = { threadId: string; tool: string; arguments: any; turnId: string; callId: string };
export interface Rpc {
  request(method: string, params: unknown): Promise<any>;
  subscribe(fn: (n: Notification) => void): () => void;
  onTool: (call: ToolCall) => Promise<string>;
}
type Pending = { resolve: (v: any) => void; reject: (e: Error) => void; timeout: NodeJS.Timeout };

export class Codex implements Rpc {
  private ws!: WebSocket;
  private seq = 0;
  private pending = new Map<number, Pending>();
  private subscribers = new Set<(n: Notification) => void>();
  onTool = async (_call: ToolCall): Promise<string> => {
    throw new UserError("会话未绑定。");
  };
  onDisconnect = () => {};
  private closed = false;
  subscribe(fn: (n: Notification) => void) {
    this.subscribers.add(fn);
    return () => {
      this.subscribers.delete(fn);
    };
  }
  async connect(socket: string) {
    const ws = (this.ws = new WebSocket(`ws+unix://${socket}:/`, { handshakeTimeout: 8000 }));
    await new Promise<void>((resolve, reject) => {
      ws.once("open", resolve);
      ws.once("error", reject);
    });
    ws.on("message", (data) => {
      try {
        this.receive(JSON.parse(String(data)));
      } catch {
        console.warn("无法处理一条 Codex 事件。");
      }
    });
    ws.on("error", () => ws.terminate());
    ws.on("close", () => {
      for (const p of this.pending.values()) {
        clearTimeout(p.timeout);
        p.reject(new UserError("Codex 服务已断开。"));
      }
      this.pending.clear();
      if (!this.closed) this.onDisconnect();
    });
    await this.request("initialize", {
      clientInfo: { name: "feishu_codex_bot", title: "飞书助手", version: "1.3.0" },
      capabilities: { experimentalApi: true },
    });
    ws.send(JSON.stringify({ method: "initialized" }));
  }
  close() {
    this.closed = true;
    this.ws?.close();
  }
  request(method: string, params: unknown): Promise<any> {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      check(this.ws.readyState === WebSocket.OPEN, "Codex 未连接。");
      const timeout = setTimeout(() => {
        this.pending.delete(id);
        reject(new UserError(`Codex ${method} 超时，请检查本机服务。`));
      }, 60000);
      this.pending.set(id, { resolve, reject, timeout });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  private receive(m: any) {
    if (m.id === undefined) {
      for (const fn of this.subscribers) fn(m);
      return;
    }
    const reply = (msg: object) => {
      if (this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify({ id: m.id, ...msg }));
    };
    if (m.method) {
      if (m.method !== "item/tool/call")
        return reply({ error: { code: -32601, message: "该请求不能通过聊天批准。" } });
      const finish = (success: boolean, text: string) =>
        reply({ result: { success, contentItems: [{ type: "inputText", text }] } });
      void this.onTool(m.params).then(
        (v) => finish(true, v),
        (e) => finish(false, e instanceof UserError ? e.message : "工具执行失败"),
      );
      return;
    }
    const p = this.pending.get(m.id);
    if (!p) return;
    clearTimeout(p.timeout);
    this.pending.delete(m.id);
    if (m.error) p.reject(new Error(String(m.error.message ?? "RPC error")));
    else p.resolve(m.result);
  }
}
export function serverOptions(home: string, team: Team) {
  const settings = team.codex;
  const binary = settings?.binary || fileURLToPath(new URL("../../node_modules/.bin/codex", import.meta.url));
  const socket = resolve(home, settings?.socket ?? "codex.sock");
  check(
    Buffer.byteLength(socket) < 102 && !socket.includes(":"),
    "本地 socket 路径过长或含冒号，请缩短配置目录路径。",
  );
  const env: NodeJS.ProcessEnv = {};
  for (const k of [
    "HOME",
    "TMPDIR",
    "PATH",
    "SHELL",
    "USER",
    "LANG",
    "LC_ALL",
    "CODEX_HOME",
    "SSH_AUTH_SOCK",
    "HTTPS_PROXY",
    "HTTP_PROXY",
    "NO_PROXY",
    "ALL_PROXY",
  ])
    if (process.env[k]) env[k] = process.env[k];
  if (settings?.home) env.CODEX_HOME = resolve(home, settings.home);
  if (settings?.provider === "configured") {
    const file = join(home, "codex.env");
    if (existsSync(file)) Object.assign(env, parseEnv(readFileSync(file, "utf8")));
  }
  return {
    binary,
    socket,
    env,
    args: [
      "app-server",
      "--listen",
      "unix://" + socket,
      "-c",
      "mcp_servers.node_repl.enabled=false",
      "--disable",
      "apps",
      "--disable",
      "plugins",
      "--disable",
      "computer_use",
      "--disable",
      "hooks",
    ],
  };
}
export function attach(home: string, team: Team, id?: string) {
  const { binary, socket, env } = serverOptions(home, team);
  const r = spawnSync(binary, ["--remote", "unix://" + socket, "resume", ...(id ? [id] : ["--all"])], {
    env,
    stdio: "inherit",
  });
  process.exitCode = r.status ?? 1;
}
export async function connectServer(home: string, team: Team) {
  const { binary, socket, env, args } = serverOptions(home, team);
  if (!existsSync(socket) || !statSync(socket).isSocket()) {
    const child = spawn(binary, args, { env, cwd: home, detached: true, stdio: "ignore" });
    let error = false;
    child.on("error", () => {
      error = true;
    });
    child.unref();
    for (let i = 0; i < 150 && !existsSync(socket) && !error && child.exitCode === null; i++)
      await delay(100);
    check(existsSync(socket) && !error, "无法启动 Codex，请检查 CLI 路径和配置。");
  }
  const client = new Codex();
  try {
    await client.connect(socket);
    if (team.codex?.provider !== "configured") {
      const { account } = await client.request("account/read", {});
      check(account?.type === "chatgpt", "请先在本机运行 codex login，使用 ChatGPT 账号登录。");
    }
    return client;
  } catch (e) {
    client.close();
    if (e instanceof UserError) throw e;
    throw new UserError("无法连接本机 Codex 服务，请检查 socket 和登录状态。");
  }
}
