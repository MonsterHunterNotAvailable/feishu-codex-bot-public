import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseEnv } from "node:util";
import { randomUUID } from "node:crypto";

export type Sandbox = "read-only" | "workspace-write" | "danger-full-access";
export type App = {
  id: string;
  env?: string;
  owner?: string;
  ownerFrom?: string;
  defaultRole?: string;
  groups?: "off" | "mention" | "judge";
  allowedUsers?: string[];
  trustedBots?: string[];
};
export type GitPolicy = {
  base: string;
  reviewer?: string;
  merge?: boolean;
  package?: boolean;
  operator?: string;
};
export type Sessions = {
  chat?: "persistent" | "ephemeral";
  task?: "task" | "ephemeral";
  timer?: "ephemeral" | "persistent";
};
export type Role = {
  sessions?: Sessions;
  id: string;
  name: string;
  instructions: string;
  app: string;
  workspace?: string;
  sandbox?: Sandbox;
  parallel?: number;
  delegates?: string[];
  git?: GitPolicy;
  operations?: boolean;
};
export type Team = {
  apps: App[];
  roles: Role[];
  timezone?: string;
  concurrency?: number;
  codex?: { binary?: string; provider?: "chatgpt" | "configured"; home?: string; socket?: string };
};
export type Proposal = Pick<Role, "id" | "name" | "instructions" | "delegates" | "sessions">;
export const root = resolve(process.env.FEISHU_BOT_HOME || join(homedir(), ".feishu-codex-bot"));
export const configPath = (home: string) => join(home, "team.json");
export function workdir(home: string, role: Role) {
  return resolve(home, role.workspace ?? join("workspaces", role.id));
}
export class UserError extends Error {}
export function check(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new UserError(msg);
}
export function friendly(error: unknown) {
  return error instanceof UserError ? error.message : "处理失败。请检查本机服务、模型和飞书权限。";
}
export function atomic(file: string, value: unknown) {
  const tmp = file + "." + randomUUID();
  writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", { mode: 0o600, flag: "wx" });
  renameSync(tmp, file);
}
export function readJson(file: string) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    throw new UserError("配置文件缺失或 JSON 格式错误。请先运行 init 并检查 team.json。");
  }
}
export function loadTeam(home: string): Team {
  return validate(readJson(configPath(home)));
}
function nonempty(v: unknown): v is string {
  return typeof v === "string" && !!v.trim();
}
function list(v: unknown): v is string[] {
  return Array.isArray(v) && v.every(nonempty);
}
function positive(v: unknown) {
  return v === undefined || (Number.isSafeInteger(v) && Number(v) > 0);
}
function uniqueId(v: string, ids: Set<string>) {
  check(
    nonempty(v) && /^[a-z][a-z0-9_-]{0,39}$/.test(v) && !["all", "constructor", "prototype"].includes(v),
    "ID 需要小写字母开头，只能含小写字母、数字、下划线和连字符，最长 40 位。",
  );
  check(!ids.has(v), `ID 重复了，检查 ${v}。`);
  ids.add(v);
}
export function validate(t: Team): Team {
  check(t && Array.isArray(t.apps) && t.apps.length > 0, "请配置至少一个飞书应用。");
  check(Array.isArray(t.roles) && t.roles.length > 0, "请配置至少一个角色。");
  check(positive(t.concurrency), "并发数应为正整数。");
  try {
    new Intl.DateTimeFormat("en", { timeZone: t.timezone });
  } catch {
    throw new UserError("时区无效，例如 Asia/Shanghai。");
  }
  check(["chatgpt", "configured"].includes(t.codex?.provider ?? "chatgpt"), "Codex 登录方式无效。");
  const apps = new Set<string>(),
    roles = new Set<string>();
  for (const a of t.apps) {
    uniqueId(a.id, apps);
    check(["off", "mention", "judge"].includes(a.groups ?? "off"), "群模式只能选 off、mention 或 judge。");
    check(!a.env || /^[A-Z][A-Z0-9_]*$/.test(a.env), "应用环境变量前缀无效。");
    check(!a.owner || /^ou_[a-zA-Z0-9_-]+$/.test(a.owner), "owner 需要填写应用下的 open_id。");
    for (const users of [a.allowedUsers, a.trustedBots])
      check(users === undefined || list(users), "成员列表格式错误。");
  }
  for (const r of t.roles) {
    uniqueId(r.id, roles);
    check(nonempty(r.name) && r.name.length <= 60 && nonempty(r.instructions), "每个角色都要有名称和职责。");
    check(apps.has(r.app), `${r.id} 指向了不存在的飞书应用。`);
    check(!r.workspace || nonempty(r.workspace), "工作目录无效。");
    check(
      !r.sandbox || ["read-only", "workspace-write", "danger-full-access"].includes(r.sandbox),
      "沙箱配置无效。",
    );
    if (r.sessions !== undefined) {
      const s = r.sessions;
      check(
        s &&
          typeof s === "object" &&
          !Array.isArray(s) &&
          Object.entries(s).every(
            ([k, v]) =>
              (k === "chat" || k === "task" || k === "timer") &&
              (v === "ephemeral" || v === (k === "task" ? "task" : "persistent")),
          ),
        "会话策略无效，请核对 chat、task 和 timer。",
      );
    }
    check(positive(r.parallel), "每个角色的并发数应为正整数。");
    check(r.operations === undefined || typeof r.operations === "boolean", "运维开关应为布尔值。");
  }
  for (const a of t.apps) {
    check(
      !a.ownerFrom || (!a.owner && a.ownerFrom !== a.id && apps.has(a.ownerFrom)),
      "ownerFrom 需要另一个可读取所有者的应用，不能同时填写 owner。",
    );
    const bound = t.roles.filter((r) => r.app === a.id);
    check(
      bound.length && (!a.defaultRole || bound.some((r) => r.id === a.defaultRole)),
      `应用 ${a.id} 需要有效的默认角色。`,
    );
  }
  for (const r of t.roles) {
    check(
      r.delegates === undefined || (list(r.delegates) && r.delegates.every((id) => roles.has(id))),
      `${r.id} 的协作对象不存在。`,
    );
    if (r.git) {
      const g = r.git;
      check(
        r.workspace && nonempty(g.base) && /^[\w][\w./-]*$/.test(g.base),
        "Git 流程需要工作目录和有效的基线分支。",
      );
      check(!g.reviewer || (roles.has(g.reviewer) && g.reviewer !== r.id), "请指定另一个角色审查。");
      check(!g.operator || t.roles.find((o) => o.id === g.operator)?.operations, "发布需要指定运维角色。");
      check(
        [g.merge, g.package].every((v) => v === undefined || typeof v === "boolean"),
        "合并和出包开关应为布尔值。",
      );
      check(!g.package || g.merge, "出包流程需要先启用快进合并。");
    }
  }
  return t;
}

// AI 只提供岗位定义。应用、目录、运维和执行权限由本地配置决定。
export function withProposal(t: Team, app: string, draft: Proposal[]): Team {
  check(Array.isArray(draft) && draft.length > 0, "方案中没有角色。");
  const keys = new Set(["id", "name", "instructions", "delegates", "sessions"]);
  const roles = draft.map((p) => {
    check(p && Object.keys(p).every((k) => keys.has(k)), "方案只能指定 ID、名称、职责、会话策略和协作对象。");
    return { ...p, app, sandbox: "read-only" as const };
  });
  return validate({ ...t, roles: t.roles.concat(roles) });
}
export function saveProposal(home: string, team: Team, app: string, draft: Proposal[]) {
  const next = withProposal(team, app, draft);
  check(JSON.stringify(loadTeam(home)) === JSON.stringify(team), "本地配置已更新，请重启后再试。");
  for (const role of next.roles.slice(team.roles.length))
    mkdirSync(workdir(home, role), { recursive: true, mode: 0o700 });
  atomic(configPath(home), next);
  team.roles = next.roles;
}
export function init(home: string, team: Team) {
  validate(team);
  check(!existsSync(configPath(home)), "这个目录已经有 team.json，原有配置未改动。");
  mkdirSync(home, { recursive: true, mode: 0o700 });
  for (const r of team.roles) if (!r.workspace) mkdirSync(workdir(home, r), { recursive: true, mode: 0o700 });
  atomic(configPath(home), team);
  const env = join(home, "credentials.env");
  if (!existsSync(env)) {
    const prefixes = new Set(team.apps.map((a) => a.env ?? "FEISHU"));
    writeFileSync(env, [...prefixes].map((p) => `${p}_APP_ID=\n${p}_APP_SECRET=\n`).join("\n"), {
      mode: 0o600,
      flag: "wx",
    });
  }
}
export function credentials(home: string, app: App) {
  const file = join(home, "credentials.env");
  const values = existsSync(file) ? parseEnv(readFileSync(file, "utf8")) : {};
  const get = (key: string) => process.env[key] || values[key];
  const prefix = app.env ?? "FEISHU";
  const appId = get(prefix + "_APP_ID"),
    appSecret = get(prefix + "_APP_SECRET");
  check(appId && appSecret, `请在 credentials.env 配置 ${prefix}_APP_ID 和 ${prefix}_APP_SECRET。`);
  return { appId, appSecret };
}
