import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { fixture, makeTeam } from "./helpers.ts";
import { policyFor, type Finding, type Result } from "../src/workflows/policy.ts";
import { inspect, record } from "../src/maintenance.ts";
import { validate, type Team } from "../src/config.ts";

function repo(home: string) {
  const cwd = join(home, "project");
  mkdirSync(cwd);
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("init", "-b", "main");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.invalid");
  git("config", "commit.gpgsign", "false");
  git("config", "core.hooksPath", "/dev/null");
  writeFileSync(join(cwd, "demo.txt"), "first\n");
  git("add", ".");
  git("commit", "-m", "fixture");
  return git;
}
const finding = (severity: Finding["severity"], key: string, evidence = "test suite line 1") => ({
  severity,
  key,
  evidence,
  description: "检查失败",
});
test("隔离工作树、首轮与增量审查、快进合并、出包与运维各自确认", async (t) => {
  const team: Team = validate(JSON.parse(readFileSync("examples/engineering.json", "utf8")));
  let reviews = 0;
  const actions: string[] = [];
  const { db, home, run, flow, actor, advance } = fixture(t, team, async (job): Promise<Result> => {
    actions.push(job.stage);
    if (job.stage === "develop") {
      assert.ok(job.workspace?.includes("trees"));
      writeFileSync(join(job.workspace!, "demo.txt"), "update-" + reviews);
    }
    if (job.stage === "review") {
      const p = policyFor(team, job);
      assert.equal(p.role.sandbox, "read-only");
      if (!reviews++) {
        assert.match(p.text, /首次全审/);
        return {
          outcome: "done",
          summary: "审查完毕",
          findings: [finding("P1", "broken"), finding("P2", "guess", "")],
        };
      }
      assert.match(p.text, /仅复审/);
      assert.ok(p.text.includes(job.reviewed + ".." + job.candidate));
    }
    if (job.stage === "package")
      return { outcome: "done", summary: "测试通过", artifact: "demo.tar.gz v2 checksum" };
    if (job.stage === "operate") assert.equal(job.approval?.kind, "operate");
    return { outcome: "done", summary: "完成" };
  });
  const git = repo(home);
  const base = git("rev-parse", "main");
  flow.assign("dev", "更新示例");
  for (let i = 0; i < 4; i++) await run();
  assert.equal(db.get(1).stage, "merge");
  assert.equal(db.list("all").length, 1);
  assert.equal(git("rev-parse", "main"), base);
  await run();
  await run();
  const job = db.get(1);
  assert.equal(job.stage, "package");
  assert.equal(job.state, "waiting");
  assert.equal(git("rev-parse", "main"), job.reviewed);
  assert.equal(git("show", "main:demo.txt"), "update-1");
  assert.equal(flow.decide({ ...actor(), app: "ops" }, "yes"), undefined);
  flow.decide({ ...actor(), app: "build" }, "yes");
  await run();
  await run();
  assert.equal(db.get(1).state, "waiting");
  assert.equal(db.get(1).role, "operator");
  assert.equal(flow.decide({ ...actor(), app: "build" }, "yes"), undefined);
  advance(1);
  flow.decide({ ...actor(), app: "ops" }, "yes");
  await run();
  assert.equal(db.get(1).state, "done");
  assert.deepEqual(actions, ["develop", "review", "develop", "review", "package", "operate"]);
});
test("次要问题独立跟进，同单同问题只开一次，跟进单不递归", (t) => {
  const { db, flow } = fixture(t);
  const findings = [finding("P2", "minor"), finding("P3", "minor"), finding("P1", "hypothetical", "")];
  const first = db.create({
    title: "a",
    origin: "role0",
    role: "role1",
    stage: "review",
    state: "running",
    candidate: "test",
  });
  const reviewed = flow.result(first, { outcome: "done", summary: "minor", findings });
  assert.equal(reviewed.state, "done");
  assert.equal(db.list().length, 1);
  const child = db.get(2);
  assert.equal(child.parent, 1);
  assert.equal(child.followup, true);
  flow.result(db.save({ ...child, state: "running", stage: "review" }), {
    outcome: "done",
    summary: "minor",
    findings,
  });
  assert.equal(db.list("all").length, 2);
});
test("审查中收到补充，已证实的问题和用户要求都交给开发角色", (t) => {
  const { db, flow } = fixture(t);
  const review = db.create({
    title: "补充验收",
    origin: "role0",
    role: "role1",
    stage: "review",
    state: "running",
    candidate: "test",
  });
  const updated = flow.note(review.id, "同时验证导出");
  const task = flow.result(updated, {
    outcome: "done",
    summary: "存在缺陷",
    findings: [finding("P1", "broken"), finding("P2", "minor")],
  });
  assert.equal(task.role, "role0");
  assert.equal(task.stage, "develop");
  assert.match(task.feedback!, /broken[\s\S]*同时验证导出/);
  assert.equal(task.pendingNote, undefined);
  assert.equal(db.get(2).parent, task.id);
});
test("已审候选改变时不得合并", async (t) => {
  const team = makeTeam(1);
  team.roles[0].workspace = "project";
  team.roles[0].git = { base: "main", merge: true };
  const { home, flow, run, db } = fixture(t, team, async (job) => {
    writeFileSync(join(job.workspace!, "demo.txt"), "change");
    return { outcome: "done", summary: "已测试" };
  });
  const git = repo(home);
  flow.assign("role0", "新需求");
  await run();
  writeFileSync(join(db.get(1).workspace!, "demo.txt"), "unexpected");
  await run();
  assert.equal(db.get(1).state, "paused");
  assert.equal(git("show", "main:demo.txt"), "first");
});
test("运维先只读检查，变更须匹配已核对方案，失败不自动重放", async (t) => {
  const team = makeTeam(1);
  team.roles[0].operations = true;
  team.roles[0].sandbox = "workspace-write";
  let calls = 0;
  const { flow, actor, db, run } = fixture(t, team, async (task) => {
    calls++;
    if (task.stage === "work") {
      assert.equal(policyFor(team, task).role.sandbox, "read-only");
      return { outcome: "plan", summary: "方案 A" };
    }
    assert.equal(task.approval?.summary, "方案 A");
    assert.equal(policyFor(team, task).role.sandbox, "workspace-write");
    return { outcome: "problem", summary: "未知结果" };
  });
  flow.assign("role0", "检查并调整");
  await run();
  await run();
  const t1 = flow.decide(actor(), "yes")!;
  assert.throws(() => flow.prepare({ ...t1, actionPlan: "替换方案" }), /确认/);
  await run();
  await run();
  assert.equal(db.get(1).state, "paused");
  assert.equal(calls, 2);
});
test("同一故障重复报送只计一轮，不同问题分别累计", (t) => {
  const { flow, db } = fixture(t);
  const t1 = db.create({ title: "a", role: "role0", stage: "review", state: "running", candidate: "abc" });
  const f = finding("P1", "one");
  const r: Result = { outcome: "done", summary: "issue", findings: [f, f] };
  const updated = flow.result(t1, r);
  assert.throws(() => flow.result(t1, r), /过期/);
  const newer = flow.result(db.save({ ...updated, stage: "review", state: "running" }), {
    ...r,
    findings: [finding("P0", "two")],
  });
  assert.deepEqual(newer.issues, { one: 1, two: 1 });
});
test("本地维护只读检查，不泄露任务正文，不把定时等待当故障", (t) => {
  const { home, db, team } = fixture(t);
  const now = db.now();
  db.write("health", { at: now, apps: ["a0"], offline: [], busy: 0 });
  db.create({ role: "role0", title: "private title", state: "sleeping", due: now + 50000 });
  db.create({ role: "role1", title: "no receipt", state: "waiting" });
  db.write("session:active", { thread: "private-thread" });
  db.write("session:closed", { thread: "private-thread", retryAt: now + 60000 });
  const late = db.create({ role: "role1", title: "late", state: "queued" });
  const count = db.list("all").length;
  db.write("health", { at: now + 200000, apps: ["a0"], offline: [], busy: 0 });
  const r = inspect(home, team, 7, now + 200000);
  assert.equal(r.issues.find((i) => i.code === "queue")?.id, late.id);
  assert.ok(r.issues.find((i) => i.code === "receipt"));
  assert.match(r.issues.find((i) => i.code === "archive_pending")!.detail, /^1 个/);
  assert.ok(r.issues.find((i) => i.code === "wake"));
  assert.equal(
    inspect(home, team, 7, now).issues.some((i) => i.code === "wake"),
    false,
  );
  record(home, r);
  assert.doesNotMatch(
    readFileSync(join(home, "maintenance", "reports.jsonl"), "utf8"),
    /private title|no receipt|private-thread/,
  );
  assert.equal(db.list("all").length, count);
});

test("同一基线的两次合并只问最新包，撤销旧请求和旧引用", async (t) => {
  const team = makeTeam(2);
  for (const role of team.roles) {
    role.workspace = "project";
    role.git = { base: "main", merge: true, package: true };
  }
  const built: number[] = [];
  const { home, db, flow, run, actor, advance } = fixture(t, team, async (job) => {
    if (job.stage === "develop") writeFileSync(join(job.workspace!, "change-" + job.id), "verified");
    if (job.stage === "package") built.push(job.id);
    return { outcome: "done", summary: "完成", artifact: "release bundle" };
  });
  const git = repo(home);
  flow.assign("role0", "第一项");
  for (let i = 0; i < 3; i++) await run();
  const first = db.get(1),
    old = actor();
  assert.equal(first.state, "waiting");
  advance(2000);
  flow.assign("role1", "第二项");
  for (let i = 0; i < 3; i++) await run();
  const latest = db.get(2);
  assert.equal(db.list().filter((x) => x.state === "waiting").length, 1);
  assert.equal(latest.state, "waiting");
  assert.ok(latest.prompt!.summary.includes("T-1") && latest.prompt!.summary.includes("T-2"));
  assert.ok(latest.prompt!.summary.includes(git("rev-parse", "main")));
  assert.equal(flow.decide(old, "yes"), undefined);
  assert.equal(flow.decide({ ...actor(), replyTo: first.prompt!.receipt!.message }, "yes"), undefined);
  assert.equal(flow.decide(actor(), "yes")?.id, 2);
  await run();
  assert.deepEqual(built, [2]);
  assert.equal(db.get(1).state, "done");
  assert.equal(db.get(2).state, "done");
});

test("三名普通角色沿同一任务自动接力，每段有独立线程，不带上游审批", async (t) => {
  const team = makeTeam(3, true);
  team.roles[0].delegates = ["role1"];
  team.roles[1].delegates = ["role2"];
  const { flow, run, db, sent } = fixture(t, team, async (job, _signal, started) => {
    assert.equal(job.approval, undefined);
    assert.equal(job.thread, undefined);
    started(job.role + "thread");
    if (job.role === "role0") return { outcome: "handoff", to: "role1", summary: "资料已准备，请撰稿" };
    if (job.role === "role1") {
      assert.match(job.feedback!, /请撰稿/);
      return { outcome: "handoff", to: "role2", summary: "初稿已完成，请校对" };
    }
    assert.match(job.feedback!, /请校对/);
    return { outcome: "done", summary: "校对完成" };
  });
  flow.assign("role0", "从资料收集到校对");
  for (let i = 0; i < 3; i++) await run();
  assert.equal(db.list("all").length, 1);
  assert.equal(db.get(1).state, "done");
  assert.equal(db.get(1).handoffs, 2);
  assert.equal(sent.filter((s) => s.includes("已接单")).length, 3);
  assert.ok(sent.some((s) => /角色1 已接单[\s\S]*角色0 → 角色1 · 资料已准备/.test(s)));
  assert.ok(sent.some((s) => /角色2 已接单[\s\S]*角色1 → 角色2 · 初稿已完成/.test(s)));
  assert.ok(db.history(1).some((e) => e.body.includes("资料已准备")));
});
test("拒绝向协作清单外的角色转交任务", (t) => {
  const { flow, db } = fixture(t);
  const job = db.create({ role: "role0", title: "工作", state: "running" });
  assert.throws(() => flow.result(job, { outcome: "handoff", to: "role1", summary: "超范围" }), /协作范围/);
  assert.equal(db.get(1).role, "role0");
});

test("普通工作与中间交接同时保留实际产出，长终稿分条完整送达", async (t) => {
  const team = makeTeam(2);
  team.roles[0].delegates = ["role1"];
  const article = "稿件".repeat(3000) + "收尾";
  const { run, flow, sent, db } = fixture(t, team, async (job) =>
    job.role === "role0"
      ? { outcome: "handoff", summary: "初稿完成", artifact: "交给审校的关键句", to: "role1" }
      : { outcome: "done", summary: "终稿已校对", artifact: article },
  );
  flow.assign("role0", "交付文章");
  await run();
  assert.ok(db.get(1).feedback!.includes("交给审校的关键句"));
  await run();
  await run();
  assert.ok(db.get(1).note.includes(article));
  assert.ok(sent.at(-1)?.endsWith("收尾"));
  assert.ok(sent.every((s) => Array.from(s).length <= 4000));
});
