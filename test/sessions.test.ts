import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { mockHub } from "./channel.ts";
import { makeTeam } from "./helpers.ts";
import { Hub } from "../src/hub.ts";
import { validate, withProposal } from "../src/config.ts";
import { runJob } from "../src/codex/turn.ts";
import { workSession, archiveFinished } from "../src/codex/sessions.ts";
import { addTimer } from "../src/scheduler/timers.ts";

function setup(t: Parameters<typeof mockHub>[0], team = makeTeam(2)) {
  const f = mockHub(t, team);
  const { rpc, db } = f;
  let { hub } = f;
  const calls = (method: string) => rpc.calls.filter((c) => c.method === method).map((c) => c.p);
  const run = async (outcome = "done", extra = {}) => {
    rpc.answer = JSON.stringify({ outcome, summary: "测试", ...extra });
    await hub.scheduler.tick();
    await hub.scheduler.settle();
  };
  const restart = () => {
    hub.stop();
    hub = new Hub(f.home, team, db, rpc, f.apps);
    t.after(() => hub.stop());
  };
  return {
    ...f,
    run,
    calls,
    restart,
    ids: () => calls("turn/start").map((v) => v.threadId),
    archived: () => calls("thread/archive").map((v) => v.threadId),
  };
}

test("同一单等待、进程重启、补充后在原会话开新轮，其他任务独立，结单归档", async (t) => {
  const { hub, db, run, ids, archived, restart, calls } = setup(t);
  hub.flow.assign("role0", "长期观察");
  await run("wait", { wake: "2026-01-02T01:00:00Z" });
  const first = ids()[0];
  assert.equal(db.get(1).state, "sleeping");
  hub.flow.assign("role0", "即时工作");
  await run();
  assert.notEqual(ids()[1], first);
  restart();
  db.now = () => Date.parse("2026-01-02T01:00:00Z");
  await run("question");
  assert.equal(ids()[2], first);
  assert.deepEqual(archived(), [ids()[1]]);
  hub.flow.note(1, "最新要求");
  await run();
  await run();
  assert.equal(ids()[3], first);
  assert.equal(db.get(1).state, "done");
  assert.equal(calls("thread/start").length, 2);
  assert.deepEqual(archived(), [ids()[1], first]);
  assert.match(calls("thread/name/set")[0].name, /T-1/);
});

test("默认循环每期临时，明确复用只续同一计划，停止后归档", async (t) => {
  const { db, run, ids, calls, archived } = setup(t);
  const timer = addTimer(db, "role0", "日报", { everyMinutes: 1 });
  let now = timer.next;
  db.now = () => now;
  await run();
  now += 60000;
  await run();
  assert.notEqual(ids()[0], ids()[1]);
  assert.deepEqual(
    calls("thread/start").map((v) => v.ephemeral),
    [true, true],
  );
  db.dropTimer(timer.id);
  const long = addTimer(db, "role0", "日报", { everyMinutes: 1, session: "persistent" });
  now = long.next;
  await run();
  now += 60000;
  await run();
  assert.equal(ids()[2], ids()[3]);
  assert.equal(calls("thread/start").length, 3);
  assert.deepEqual(archived(), []);
  db.dropTimer(long.id);
  await run();
  assert.deepEqual(archived(), [ids()[2]]);
});

test("同单来回交接各用各的会话，取消后两边一起归档", async (t) => {
  const team = makeTeam(2, true);
  team.roles[0].delegates = ["role1"];
  team.roles[1].delegates = ["role0"];
  const { hub, run, ids, archived } = setup(t, team);
  hub.flow.assign("role0", "校对");
  await run("handoff", { to: "role1" });
  await run("handoff", { to: "role0" });
  await run("question");
  assert.notEqual(ids()[0], ids()[1]);
  assert.equal(ids()[0], ids()[2]);
  hub.scheduler.cancel(1);
  await run();
  assert.deepEqual(archived().sort(), ids().slice(0, 2).sort());
});

test("配置和 AI 草案可选择会话策略，不能跨单共用或授予其他能力", () => {
  const team = makeTeam(1);
  const base = { id: "reader", name: "读者", instructions: "阅读" };
  const next = withProposal(team, "a0", [
    { ...base, sessions: { chat: "persistent", task: "ephemeral", timer: "persistent" } },
  ]);
  assert.equal(next.roles[1].sandbox, "read-only");
  for (const invalid of [
    { chat: "task" },
    { task: "persistent" },
    { timer: "typo" },
    { other: "task" },
    null,
    [],
  ])
    assert.throws(
      () => validate({ ...team, roles: [{ ...team.roles[0], sessions: invalid as any }] }),
      /会话/,
    );
});

test("临时对话只持续一轮，不留聊天绑定；清空私聊不影响未结束任务", async (t) => {
  const team = makeTeam(2);
  team.roles[0].sessions = { chat: "ephemeral" };
  const { send, db, calls, hub, run, ids, archived } = setup(t, team);
  await send("一");
  await delay(15);
  await send("二");
  await delay(15);
  assert.equal(db.values("chat:").length, 0);
  assert.notEqual(ids()[0], ids()[1]);
  assert.ok(calls("thread/start").every((v) => v.ephemeral));
  await send("/role role1");
  await send("持久私聊");
  await delay(15);
  hub.flow.assign("role1", "观察");
  await run("question");
  await send("/clear");
  hub.flow.note(1, "继续");
  await run();
  assert.equal(ids()[3], ids()[4]);
  assert.ok(archived().includes(ids()[2]));
});

test("通过飞书命令覆盖角色默认值，非法值不创建任务", async (t) => {
  const team = makeTeam(1);
  team.roles[0].sessions = { task: "ephemeral", timer: "persistent" };
  const { send, db, rpc, hub, bot, run, calls } = setup(t, team);
  await send("/status");
  assert.match(bot.messages.at(-1)!.text, /任务逐次独立.*循环跨期接续/);
  await send("/task role0 --session=persistent 不允许");
  await send("/daily 08:00 --session=task 不允许");
  await send("/task role0 --session");
  assert.equal(db.list().length + db.timers().length, 0);
  rpc.answer = JSON.stringify({ outcome: "done", summary: "验证" });
  await send("/task role0 --session=task 独立工作");
  await hub.scheduler.tick();
  await hub.scheduler.settle();
  assert.equal(db.get(1).title, "独立工作");
  assert.equal(calls("thread/start")[0].ephemeral, false);
  await send("/every 30 --session=ephemeral 周报");
  await send("/timers");
  assert.match(bot.messages.at(-1)!.text, /每期独立/);
  const timer = db.timers()[0];
  assert.equal(timer.prompt, "周报");
  db.now = () => timer.next;
  await run();
  assert.equal(calls("thread/start")[1].ephemeral, true);
  await send("/every 30 --session=persistent 周报");
  assert.equal(db.timers().length, 1);
  assert.equal(db.timers()[0].session, "persistent");
});
test("找回已提交的结果只认本轮编号，缺失时不能返回上一轮或重放", async (t) => {
  const { team, db, home, rpc, ids } = setup(t);
  const role = team.roles[0];
  const session = workSession(db, role, { ticket: "T-1", stage: "work", label: "处理" });
  const job = { role, session, cwd: home, text: "任务" };
  const first = await runJob(rpc, job);
  const thread = ids()[0];
  const turn = rpc.turns.get(thread).id;
  assert.equal(await runJob(rpc, { ...job, thread, turn }), first);
  for (const missing of [undefined, "unconfirmed"])
    await assert.rejects(runJob(rpc, { ...job, thread, turn: missing }), /原轮次状态未知/);
  assert.equal(ids().length, 1);
});
test("同单审查、运维与不同的确认相互隔离，归档失败只重试归档", async (t) => {
  const { team, db, rpc } = setup(t);
  const open = async (stage: string, approval?: string) => {
    const session = workSession(db, team.roles[0], { ticket: "T-1", stage, label: "处理", approval });
    return (await session.open(rpc, {})).thread.id;
  };
  const ids = [
    await open("work"),
    await open("review"),
    await open("operate", "a"),
    await open("operate", "b"),
  ];
  assert.equal(new Set(ids).size, 4);
  assert.equal(await open("review"), ids[1]);
  assert.equal(await open("operate", "b"), ids[3]);
  let n = 0;
  const offline = {
    request: async () => {
      n++;
      throw new Error("offline");
    },
  };
  await archiveFinished(db, offline, () => true);
  await archiveFinished(db, offline, () => true);
  assert.equal(n, 4);
  const now = db.now();
  db.now = () => now + 60001;
  await archiveFinished(db, rpc, () => true);
  assert.equal(db.values("session:").length, 0);
  assert.equal(rpc.turns.size, 0);
});
test("停止循环保留已生成的待补充单，结单后再归档", async (t) => {
  const { db, run, hub, ids, archived } = setup(t);
  const timer = addTimer(db, "role0", "连续核对", { everyMinutes: 5, session: "persistent" });
  db.now = () => timer.next;
  await run("question");
  db.dropTimer(timer.id);
  await run();
  assert.deepEqual(archived(), []);
  hub.flow.note(1, "补充资料");
  await run();
  await run();
  assert.equal(ids()[0], ids()[1]);
  assert.deepEqual(archived(), [ids()[0]]);
});
