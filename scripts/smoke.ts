import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { root, loadTeam, configPath, type Team, check, friendly } from "../src/config.ts";
import { connectServer, serverOptions } from "../src/codex/rpc.ts";
import { catalog, limits } from "../src/codex/settings.ts";
import { workSession, archiveFinished } from "../src/codex/sessions.ts";
import { Store } from "../src/tasks/store.ts";
import { runJob } from "../src/codex/turn.ts";
import { propose } from "../src/codex/roles.ts";
import { resultOf, resultSchema } from "../src/workflows/policy.ts";

process.umask(0o077);
const temp = mkdtempSync("/tmp/fcb-test-");
const team: Team = existsSync(configPath(root))
  ? loadTeam(root)
  : {
      apps: [{ id: "test" }],
      roles: [{ id: "helper", app: "test", name: "助手", instructions: "协助工作" }],
    };
const socket = join(temp, "smoke.sock");
const settings = { ...team, codex: { ...team.codex, socket } };
const { binary, env, args } = serverOptions(root, settings);
const child = spawn(binary, args, { cwd: temp, env, stdio: "ignore" });
let failed = false;
child.on("error", () => {
  failed = true;
});
const timer = setTimeout(() => {
  child.kill();
  console.error("验证超时");
  process.exitCode = 1;
}, 180000);
let stage = "本地服务";
try {
  for (let i = 0; !existsSync(socket) && !failed && child.exitCode === null && i < 150; i++) await delay(100);
  check(existsSync(socket), "隔离验证服务未启动。");
  const rpc = await connectServer(root, settings);
  try {
    stage = "模型目录";
    const c = await catalog(rpc, temp);
    console.log("可用模型", c.models.length, "当前", c.model);
    if (settings.codex?.provider !== "configured") {
      await limits(rpc);
      console.log("订阅额度查询通过");
    }
    stage = "AI 角色设计";
    const drafts = await propose(
      rpc,
      temp,
      team,
      team.apps[0].id,
      "只增加两个岗位，资料搜集和简报编辑，搜集员可以派给简报编辑。",
    );
    check(drafts.length === 2, "没有生成要求的两个角色。");
    console.log("AI 岗位草案验证通过");
    stage = "结构化任务";
    const proof = randomBytes(5).toString("hex");
    const reply = await runJob(rpc, {
      role: {
        id: "test",
        name: "验证",
        instructions: "不要调用工具或访问文件。仅返回结构化数据。",
        app: "test",
      },
      cwd: temp,
      ephemeral: true,
      text: "outcome 填 done，summary 仅写 " + proof + "，其余字段留空字符串或空数组。",
      schema: resultSchema,
    });
    check(resultOf(reply).summary === proof, "结构化回复核验失败。");
    console.log("独立任务验证通过。");
    stage = "同一个任务的第二轮";
    const db = new Store(temp);
    const role = { id: "sample", name: "接续验证", app: "test", instructions: "只回答问题，不调用工具。" };
    const work = { ticket: "T-1", stage: "work", label: "接续验证" };
    const token = randomBytes(6).toString("hex");
    const next = (text: string) =>
      runJob(rpc, { cwd: temp, role, text, session: workSession(db, role, work) });
    try {
      await next("记住随机码 " + token + "，只回复 OK。");
      check((await next("只回复上轮的随机码。")).trim() === token, "任务上下文未接续。");
      console.log("同单接续验证通过。");
    } finally {
      try {
        await archiveFinished(db, rpc, () => true);
        check(!db.values("session:").length, "验证线程归档失败。");
      } finally {
        db.close();
      }
    }
    console.log("结单归档验证通过。没有连接飞书。");
  } finally {
    rpc.close();
  }
} catch (e) {
  console.error(stage, friendly(e));
  process.exitCode = 1;
} finally {
  clearTimeout(timer);
  if (child.exitCode === null) child.kill();
  await Promise.race([new Promise((resolve) => child.once("exit", resolve)), delay(2000)]);
  rmSync(temp, { recursive: true, force: true });
}
