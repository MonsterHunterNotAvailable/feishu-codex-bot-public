import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { check, type Sessions } from "../config.ts";

export type State =
  | "queued"
  | "running"
  | "sleeping"
  | "bundled"
  | "asking"
  | "waiting"
  | "paused"
  | "done"
  | "cancelled";
export type Stage = "work" | "develop" | "review" | "merge" | "package" | "operate";
export type Receipt = { app: string; owner: string; message: string };
const replyKey = ({ app, owner, message }: Receipt) => "task-reply:" + JSON.stringify([app, owner, message]);
export type Approval = {
  kind: "retry" | "package" | "operate" | "question";
  role: string;
  summary: string;
  receipt?: Receipt & { at: number };
};
export type Task = {
  id: number;
  version: number;
  title: string;
  role: string;
  origin: string;
  state: State;
  stage: Stage;
  created: number;
  updated: number;
  note: string;
  parent?: number;
  followup?: boolean;
  handoffs?: number;
  retrying?: boolean;
  bundledInto?: number;
  due?: number;
  schedule?: string;
  session?: Sessions["task"] | Sessions["timer"];
  workspace?: string;
  repo?: string;
  branch?: string;
  base?: string;
  candidate?: string;
  reviewed?: string;
  issues?: Record<string, number>;
  prompt?: Approval;
  approval?: { kind: Approval["kind"]; summary: string; message: string; at: number };
  thread?: string;
  turn?: string;
  attempt?: string;
  feedback?: string;
  pendingNote?: string;
  artifact?: string;
  actionPlan?: string;
  quiet?: boolean;
  assignedBy?: string;
};
export type NewTask = Pick<Task, "title" | "role"> &
  Partial<Omit<Task, "id" | "version" | "title" | "role" | "created" | "updated">>;
export type Notice = { id: number; role: string; body: string; task: number };
export type Timer = {
  session?: Sessions["timer"];
  id: number;
  role: string;
  prompt: string;
  at?: string;
  everyMinutes?: number;
  next: number;
  quiet?: boolean;
};
export const terminal = (t: Task) => t.state === "done" || t.state === "cancelled";
export const stateText: Record<State, string> = {
  queued: "排队中",
  bundled: "随单出包",
  running: "执行中",
  sleeping: "等观察时间",
  asking: "待通知",
  waiting: "等你决定",
  paused: "已暂停",
  done: "已完成",
  cancelled: "已取消",
};
export const stageText: Record<Stage, string> = {
  work: "处理",
  develop: "开发",
  review: "审查",
  merge: "合并",
  package: "出包",
  operate: "运维",
};
const decode = <T>(row?: Record<string, unknown>): T | undefined =>
  row ? JSON.parse(String(row.data)) : undefined;

export class Store {
  private db: DatabaseSync;
  private depth = 0;
  constructor(
    home: string,
    public now: () => number = Date.now,
  ) {
    this.db = new DatabaseSync(home === ":memory:" ? home : join(home, "state.sqlite"));
    this.db.exec(`PRAGMA busy_timeout=3000; PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS task (id INTEGER PRIMARY KEY, rev INTEGER NOT NULL, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS event (seq INTEGER PRIMARY KEY, task INTEGER NOT NULL, at INTEGER NOT NULL, body TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS history ON event(task,seq);
      CREATE TABLE IF NOT EXISTS notice(id INTEGER PRIMARY KEY AUTOINCREMENT, role TEXT NOT NULL, task INTEGER NOT NULL, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS timer(id INTEGER PRIMARY KEY AUTOINCREMENT, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS seen(key TEXT PRIMARY KEY, at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS expiry ON seen(at);`);
  }
  close() {
    this.db.close();
  }
  atomic<T>(fn: () => T): T {
    if (this.depth) return fn();
    this.db.exec("BEGIN IMMEDIATE");
    this.depth++;
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    } finally {
      this.depth--;
    }
  }
  read<T>(key: string, fallback: T): T {
    return decode<T>(this.db.prepare("SELECT data FROM kv WHERE key=?").get(key)) ?? fallback;
  }
  write(key: string, value: unknown) {
    this.db.prepare("INSERT OR REPLACE INTO kv VALUES (?,?)").run(key, JSON.stringify(value));
  }
  values<T>(prefix: string): T[] {
    return this.db
      .prepare("SELECT data FROM kv WHERE substr(key,1,?)=?")
      .all(prefix.length, prefix)
      .map((r) => decode<T>(r)!);
  }
  remove(key: string) {
    this.db.prepare("DELETE FROM kv WHERE key=?").run(key);
  }
  first(key: string) {
    this.db.prepare("DELETE FROM seen WHERE at<?").run(this.now() - 7 * 86400000);
    return this.db.prepare("INSERT OR IGNORE INTO seen VALUES(?,?)").run(key, this.now()).changes === 1;
  }
  create(input: NewTask): Task {
    check(input.title?.trim() && input.title.length <= 12000, "任务内容不能为空，最多 12000 字。");
    return this.atomic(() => {
      const { lastInsertRowid } = this.db.prepare("INSERT INTO task(rev,data) VALUES (0,'{}')").run();
      const now = this.now();
      return this.save(
        {
          origin: input.role,
          note: "已派单",
          state: "queued",
          stage: "work",
          ...input,
          id: Number(lastInsertRowid),
          version: 0,
          created: now,
          updated: now,
        },
        input.note ?? "已派单",
      );
    });
  }
  get(id: number) {
    const t = decode<Task>(this.db.prepare("SELECT data FROM task WHERE id=?").get(id));
    check(t, "找不到这张任务单。");
    return t;
  }
  list(view: "open" | "closed" | "all" = "open"): Task[] {
    const where =
      view === "all"
        ? ""
        : `WHERE json_extract(data,'$.state') ${view === "open" ? "NOT" : ""} IN ('done','cancelled')`;
    return this.db
      .prepare(
        "SELECT data FROM task " +
          where +
          " ORDER BY " +
          (view === "closed" ? "json_extract(data,'$.updated') DESC, id DESC" : "id ASC"),
      )
      .all()
      .map((r) => decode<Task>(r)!);
  }
  save(t: Task, note?: string): Task {
    return this.atomic(() => {
      const updated = this.now(),
        next = { ...t, version: t.version + 1, updated, note: note ?? t.note };
      const ok = this.db
        .prepare("UPDATE task SET rev=?, data=? WHERE id=? AND rev=?")
        .run(next.version, JSON.stringify(next), next.id, t.version).changes;
      check(ok, "任务已有新进展，请刷新后重试。");
      this.write("board-rev", this.read<number>("board-rev", 0) + 1);
      if (note) this.db.prepare("INSERT INTO event(task,at,body) VALUES(?,?,?)").run(t.id, updated, note);
      return next;
    });
  }
  history(task: number, limit = 10) {
    return this.db
      .prepare("SELECT at,body FROM event WHERE task=? ORDER BY seq DESC LIMIT ?")
      .all(task, limit) as { at: number; body: string }[];
  }
  notify(t: Task, body: string, role = t.role) {
    const chars = Array.from(body);
    const send = this.db.prepare("INSERT INTO notice(role,task,body) VALUES(?,?,?)");
    const pages = Math.ceil(chars.length / 3800);
    for (let i = 0; i < pages; i++) {
      const page = pages > 1 ? " (" + (i + 1) + "/" + pages + ")" : "";
      send.run(role, t.id, "T-" + t.id + page + " · " + chars.slice(i * 3800, i * 3800 + 3800).join(""));
    }
  }
  notices() {
    return this.db.prepare("SELECT * FROM notice ORDER BY id").all() as unknown as Notice[];
  }
  // Only index receipts returned by Feishu. Never infer a task from quoted text or the selected role.
  linkReply(id: number, receipt: Receipt) {
    if (receipt.message) this.write(replyKey(receipt), id);
  }
  replyTask(receipt: Receipt) {
    const id = this.read<number | undefined>(replyKey(receipt), undefined);
    return id ? this.get(id) : undefined;
  }
  sent(n: Notice, receipt: Receipt) {
    this.atomic(() => {
      if (!terminal(this.get(n.task))) this.linkReply(n.task, receipt);
      this.db.prepare("DELETE FROM notice WHERE id=?").run(n.id);
    });
  }
  timers(): Timer[] {
    return this.db
      .prepare("SELECT data FROM timer ORDER BY id")
      .all()
      .map((r) => decode<Timer>(r)!);
  }
  setTimer(input: Omit<Timer, "id"> & { id?: number }) {
    return this.atomic(() => {
      const id =
        input.id ?? Number(this.db.prepare("INSERT INTO timer(data) VALUES('{}')").run().lastInsertRowid);
      const timer = { ...input, id };
      check(
        this.db.prepare("UPDATE timer SET data=? WHERE id=?").run(JSON.stringify(timer), id).changes,
        "定时任务不存在。",
      );
      return timer;
    });
  }
  dropTimer(id: number) {
    check(this.db.prepare("DELETE FROM timer WHERE id=?").run(id).changes, "定时任务不存在。");
  }
}
