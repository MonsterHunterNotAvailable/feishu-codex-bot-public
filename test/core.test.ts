import test from "node:test";
import assert from "node:assert/strict";
import { fixture, makeTeam, models, FakeRpc } from "./helpers.ts";
import { init, loadTeam, saveProposal, validate, withProposal } from "../src/config.ts";
import { propose } from "../src/codex/roles.ts";
import { apply, snapshot } from "../src/codex/settings.ts";
import { runJob } from "../src/codex/turn.ts";
import { addTimer, localTime, nextTime } from "../src/scheduler/timers.ts";
import { decision } from "../src/workflows/policy.ts";
import type { Result } from "../src/workflows/policy.ts";

for (const n of [1, 2, 4, 17, 101])
  test(`${n} 个角色，批量改设置与并发冲突`, (t) => {
    const { db, team } = fixture(t, validate(makeTeam(n)));
    const roles = team.roles.map((r) => r.id),
      catalog = { model: "small", models };
    apply(db, roles, 0, catalog, { targets: ["all"], model: "large", effort: "high", speed: "priority" });
    assert.equal(Object.keys(snapshot(db).byRole).length, n);
    assert.throws(() => apply(db, roles, 0, catalog, { targets: roles, model: "small" }), /已更新/);
    assert.throws(() => apply(db, roles, 1, catalog, { targets: roles, model: "small" }), /强度/);
    assert.equal(snapshot(db).version, 1);
    apply(db, roles, 1, catalog, { targets: roles, model: "inherit", effort: "inherit", speed: "inherit" });
    assert.deepEqual(snapshot(db).byRole, {});
  });
test("生成方案后本地确认才写入，新增角色不授予权限", async (t) => {
  const { home, team } = fixture(t, makeTeam(1));
  init(home, team);
  const rpc = new FakeRpc();
  rpc.answer = JSON.stringify({
    roles: [{ id: "writer", name: "作者", instructions: "写作", delegates: ["role0"] }],
  });
  const draft = await propose(rpc, home, team, "a0", "再加个作者");
  assert.equal(loadTeam(home).roles.length, 1);
  saveProposal(home, team, "a0", draft);
  assert.equal(loadTeam(home).roles[1].sandbox, "read-only");
  assert.throws(() => saveProposal(home, team, "a0", draft), /重复/);
  assert.throws(
    () => withProposal(team, "a0", [{ ...draft[0], id: "bad", operations: true } as any]),
    /只能指定/,
  );
  assert.throws(
    () => withProposal(team, "a0", [{ ...draft[0], id: "bad", delegates: ["absent"] }]),
    /不存在/,
  );
  assert.throws(() => validate(makeTeam(0)));
});
test("同一任务的三个执行轮次仍失败才停，所有者确认继续", async (t) => {
  const { scheduler, run, db, flow, actor, advance } = fixture(t, makeTeam(2), async () => ({
    outcome: "problem",
    issue: "check",
    summary: "失败",
  }));
  const job = flow.assign("role1", "验证");
  for (let i = 0; i < 3; i++) await run();
  assert.equal(db.get(job.id).prompt?.kind, "retry");
  assert.equal(db.get(job.id).issues!.check, 3);
  await scheduler.tick();
  assert.equal(db.get(job.id).state, "waiting");
  const a = actor();
  for (const bad of [
    { p2p: false },
    { app: "a1" },
    { sender: "other" },
    { at: a.at - 2000 },
    { replyTo: "other" },
  ])
    assert.equal(flow.decide({ ...a, ...bad }, "yes"), undefined);
  advance(1);
  assert.equal(flow.decide(actor(), "yes")?.state, "queued");
  assert.equal(flow.decide(actor(), "yes"), undefined);
});
test("回复意图有明确边界", () => {
  for (const v of ["OK", "确认啊", "好", "好的！", "可以", "嗯嗯", "继续吧"])
    assert.equal(decision(v), "yes");
  for (const v of ["确认一下工作量", "不要确认", "OK 但先别动", "收到", ""])
    assert.equal(decision(v), undefined);
  assert.equal(decision("不同意"), "no");
});
test("通知发送失败不算待用户确认，恢复后一次只问一单", async (t) => {
  let online = false;
  const { run, flow, db, advance, actor } = fixture(
    t,
    makeTeam(2),
    async () => ({ outcome: "plan", summary: "调整配置" }),
    async () => {
      if (!online) throw Error("offline");
      return { owner: "owner", app: "a0", message: "receipt" };
    },
  );
  flow.team.roles.forEach((r) => (r.operations = true));
  flow.assign("role0", "一");
  flow.assign("role1", "二");
  await run();
  await run();
  assert.deepEqual(
    db.list().map((x) => x.state),
    ["asking", "asking"],
  );
  online = true;
  advance(31000);
  await run();
  assert.deepEqual(
    db.list().map((x) => x.state),
    ["waiting", "asking"],
  );
  const old = actor();
  advance(1);
  flow.note(1, "重新检查版本");
  assert.equal(flow.decide(old, "yes"), undefined);
  await run();
  assert.equal(db.get(2).state, "waiting");
  assert.equal(flow.decide(old, "yes"), undefined);
  assert.equal(flow.decide(actor(), "no")?.id, 2);
});
test("等待观察让出执行槽，不会挡下一单，也不新建单", async (t) => {
  let tries = 0;
  const { db, run, flow, advance } = fixture(
    t,
    makeTeam(1),
    async (): Promise<Result> =>
      ++tries === 1
        ? { outcome: "wait", wake: "2026-01-01T01:00:00Z", summary: "稍后再看" }
        : { outcome: "done", summary: "完成" },
  );
  flow.assign("role0", "观察");
  flow.assign("role0", "并行工作");
  await run();
  await run();
  assert.equal(db.get(1).state, "sleeping");
  assert.equal(db.get(2).state, "done");
  advance(3600000);
  await run();
  assert.equal(db.get(1).state, "done");
  assert.equal(db.list("all").length, 2);
});
test("循环到点计算当地昨天，重复注册和重扫不重复派单", async (t) => {
  const { db, flow, run, advance } = fixture(t);
  const tz = (flow.team.timezone = "Asia/Shanghai");
  const timer = addTimer(db, "role0", "分析 {yesterday}", { at: "08:00" }, tz);
  assert.equal(localTime(timer.next, tz), "2026-01-02 08:00");
  assert.equal(addTimer(db, "role0", "分析 {yesterday}", { at: "08:00" }, tz).id, timer.id);
  assert.throws(() => nextTime({ at: "25:60" }, db.now()));
  assert.throws(() => nextTime({ everyMinutes: 0 }, db.now()));
  advance(86400000);
  await run();
  await run();
  assert.equal(db.list("all").length, 1);
  assert.equal(db.get(1).title, "分析 2026-01-01");
  db.dropTimer(timer.id);
  advance(86400000);
  await run();
  assert.equal(db.list("all").length, 1);
});
test("多次扫描只接单一次，后台运行中仍可并行接单", async (t) => {
  const gate = Promise.withResolvers<Result>();
  const { flow, scheduler, db } = fixture(t, makeTeam(2), async () => gate.promise);
  flow.assign("role0", "一");
  flow.assign("role1", "二");
  await Promise.all([scheduler.tick(), scheduler.tick()]);
  await scheduler.tick();
  assert.equal(db.list().filter((x) => x.state === "running").length, 2);
  assert.equal(db.history(1).filter((x) => x.body.includes("已接单")).length, 1);
  scheduler.cancel(1);
  gate.resolve({ outcome: "done", summary: "结果" });
  await scheduler.settle();
  assert.equal(db.get(1).state, "cancelled");
  assert.equal(db.get(2).state, "done");
});
test("服务重启恢复已完成的轮次，不会重放动作", async (t) => {
  const { team, home } = fixture(t);
  const rpc = new FakeRpc();
  const job = { role: team.roles[0], cwd: home, text: "测试" };
  await runJob(rpc, job);
  const thread = [...rpc.turns.keys()][0];
  assert.equal(await runJob(rpc, { ...job, thread }), "测试回答");
  assert.equal(rpc.calls.filter((c) => c.method === "turn/start").length, 1);
});
