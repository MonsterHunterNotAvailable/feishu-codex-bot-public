import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdirSync, appendFileSync } from "node:fs";
import { join } from "node:path";
import type { Task } from "./tasks/store.ts";
import { type Team, check } from "./config.ts";
export type Health = {
  at: number;
  apps: string[];
  offline: string[];
  busy: number;
};
export type Finding = { code: string; detail: string; id?: number };
export function inspect(home: string, team: Team, days = 7, now = Date.now()) {
  check(Number.isInteger(days) && days > 0, "回看天数应为正整数。");
  const file = join(home, "state.sqlite");
  const result = {
    at: new Date(now).toISOString(),
    days,
    roles: team.roles.length,
    applications: team.apps.length,
    service: "尚未启动",
    open: 0,
    waiting: 0,
    sleeping: 0,
    completed: 0,
    overdueTimers: 0,
    undelivered: 0,
    issues: [] as Finding[],
  };
  if (!existsSync(file)) return result;
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec("PRAGMA query_only=ON; BEGIN");
    const since = now - days * 86400000;
    const row = db.prepare("SELECT data FROM kv WHERE key='health'").get();
    const beat: Health | undefined = row ? JSON.parse(String(row.data)) : undefined;
    const online = !!beat && now - beat.at < 90000;
    result.service = online ? "运行中" : "没有近期心跳";
    const flag = (code: string, detail: string, id?: number) =>
      result.issues.push({ code, detail, ...(id ? { id } : {}) });
    if (!online) flag("heartbeat", "先核对中转进程和最近一次启动记录。");
    const archives = Number(
      db
        .prepare(
          "SELECT COUNT(*) AS n FROM kv WHERE (key LIKE 'session:%' OR key LIKE 'cleared:%') AND json_extract(data,'$.retryAt') IS NOT NULL",
        )
        .get()!.n,
    );
    if (archives) flag("archive_pending", `${archives} 个会话等待重试归档。任务状态不受影响。`);
    for (const app of team.apps)
      if (online && (!beat!.apps.includes(app.id) || beat!.offline.includes(app.id)))
        flag("offline", "应用 " + app.id + " 的连接需要核对。");
    const tasks = db
      .prepare(
        "SELECT data FROM task WHERE json_extract(data,'$.state') NOT IN ('done','cancelled') OR json_extract(data,'$.updated')>=?",
      )
      .all(since)
      .map((row) => JSON.parse(String(row.data)) as Task);
    const active = tasks.filter((t) => t.state !== "done" && t.state !== "cancelled");
    const requested = new Set<string>();
    result.completed = tasks.filter((t) => t.state === "done").length;
    result.open = active.length;
    for (const t of active) {
      const role = team.roles.find((r) => r.id === t.role);
      if (!role) {
        flag("role", "没有对应的负责角色。", t.id);
        continue;
      }
      if (t.state === "waiting") {
        result.waiting++;
        const receipt = t.prompt?.receipt;
        if (!receipt) flag("receipt", "标记为待确认，却没有送达记录。", t.id);
        else if (requested.has(receipt.app)) flag("conflict", "同一个应用有多张等待直接回复的单。", t.id);
        else requested.add(receipt.app);
      }
      if (t.state === "sleeping") {
        result.sleeping++;
        if (!t.due || t.due + 60000 < now) flag("wake", "观察时间已过或缺失。", t.id);
      }
      if (t.state === "paused") flag("paused", "查看暂停原因和执行证据，不重放未核实操作。", t.id);
      if (t.state === "asking" && now - t.updated > 120000) {
        const dest = team.roles.find((r) => r.id === t.prompt?.role)?.app;
        if (!active.some((x) => x.state === "waiting" && x.prompt?.receipt?.app === dest))
          flag("delivery", "确认请求尚未送达，检查消息权限和投递。", t.id);
      }
      if (
        t.state === "queued" &&
        now - t.updated > 120000 &&
        active.filter((x) => x.state === "running" && x.role === t.role).length < (role.parallel ?? 1) &&
        active.filter((x) => x.state === "running").length <
          (team.concurrency ?? Math.max(team.roles.length, 2))
      )
        flag("queue", "有空闲执行槽，任务仍未接单。", t.id);
      if (t.state === "running" && !t.thread && now - t.updated > 120000)
        flag("startup", "已接单但没有记录到运行线程。", t.id);
    }
    result.overdueTimers = Number(
      db.prepare("SELECT COUNT(*) AS n FROM timer WHERE json_extract(data,'$.next') < ?").get(now - 60000)!.n,
    );
    result.undelivered = Number(db.prepare("SELECT COUNT(*) AS n FROM notice").get()!.n);
    if (result.overdueTimers) flag("timer", "有循环任务未按时检查。");
    return result;
  } finally {
    db.close();
  }
}
export function record(home: string, result: ReturnType<typeof inspect>) {
  const dir = join(home, "maintenance");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  appendFileSync(join(dir, "reports.jsonl"), JSON.stringify(result) + "\n", { mode: 0o600 });
}
