import { mkdirSync, readFileSync, unlinkSync, writeFileSync, statSync, existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  root,
  init,
  withProposal,
  loadTeam,
  validate,
  readJson,
  check,
  workdir,
  saveProposal,
  atomic,
  credentials,
  UserError,
  friendly,
  type Team,
} from "./config.ts";
import { Hub } from "./hub.ts";
import { Store, stateText } from "./tasks/store.ts";
import { Bot } from "./feishu/bot.ts";
import { attach, connectServer } from "./codex/rpc.ts";
import { propose, describe } from "./codex/roles.ts";
import { catalog } from "./codex/settings.ts";
import type { Bound } from "./cards/controller.ts";

process.umask(0o077);
const [command, sub, ...rest] = process.argv.slice(2);
const usage = `feishu-codex-bot
  init [personal|team|engineering]  初始化独立配置
  init ai "需求" / init apply       全新团队，先生成独立草案再确认
  roles                            查看角色
  roles plan "需求"                 用 AI 生成草案
  roles apply [应用ID]              启用本机草案
  tasks                            查看任务
  doctor                           检查应用和 Codex
  start                            连接飞书，开始接单
  attach [线程ID]                   用终端接入会话
数据目录由 FEISHU_BOT_HOME 指定，默认 ~/.feishu-codex-bot`;

function lock(home: string) {
  const path = join(home, "bridge.pid");
  if (existsSync(path)) {
    const pid = Number(readFileSync(path, "utf8"));
    let alive = !!pid;
    if (pid)
      try {
        process.kill(pid, 0);
      } catch (e: any) {
        if (e.code === "ESRCH") alive = false;
      }
    check(!alive, "本配置已有运行中的机器人，请勿重复连接。");
    unlinkSync(path);
  }
  writeFileSync(path, String(process.pid), { flag: "wx", mode: 0o600 });
  process.on("exit", () => {
    try {
      if (readFileSync(path, "utf8") === String(process.pid)) unlinkSync(path);
    } catch {}
  });
}
async function bindings(team: Team) {
  const apps = new Map<string, Bound>();
  const seen = new Set<string>();
  const bots = new Map<string, Bot>();
  for (const app of team.apps) {
    const { appId, appSecret } = credentials(root, app);
    check(!seen.has(appId), "飞书应用重复，请通过角色绑定复用同一个应用。");
    seen.add(appId);
    const bot = new Bot(appId, appSecret);
    if (command === "doctor") {
      const info = await bot.channel.rawClient
        .request({ url: "/open-apis/bot/v3/info", method: "GET" })
        .catch(() => null);
      check(info?.bot?.open_id, "飞书身份核验失败，请检查 " + app.id + " 的凭据及机器人能力。");
    }
    bots.set(app.id, bot);
  }
  for (const app of team.apps) {
    const bot = bots.get(app.id)!;
    let owner = app.owner;
    if (!owner) {
      try {
        owner = app.ownerFrom ? await bots.get(app.ownerFrom)!.owner("union_id") : await bot.owner();
      } catch {
        throw new UserError(`应用 ${app.id} 无法读取所有者。请核对凭据、权限或在本机配置 owner。`);
      }
    }
    apps.set(app.id, { app, owner, bot });
  }
  return apps;
}
async function run() {
  if (!command || ["--help", "help", "-h"].includes(command)) {
    console.log(usage);
    return;
  }
  if (command === "init") {
    if (sub === "ai" || sub === "apply") {
      check(!existsSync(join(root, "team.json")), "已有团队，请通过 roles plan 添加角色。");
      const seed: Team = { apps: [{ id: "main" }], roles: [] };
      mkdirSync(root, { recursive: true, mode: 0o700 });
      const file = join(root, "initial-roles.json");
      if (sub === "apply") {
        init(root, withProposal(seed, "main", readJson(file)));
        console.log("已启用完整团队。请配置 credentials.env 后运行 doctor。");
        return;
      }
      check(rest.length, "请在 init ai 后描述需要的完整团队。");
      const rpc = await connectServer(root, seed);
      try {
        const draft = await propose(rpc, root, seed, "main", rest.join(" "));
        atomic(file, draft);
        console.log(describe(draft) + "\n\n核对 initial-roles.json 后，执行 npm run bot -- init apply。");
      } finally {
        rpc.close();
      }
      return;
    }
    const template = sub || "personal";
    check(["personal", "team", "engineering"].includes(template), "请选择 personal、team 或 engineering。");
    init(
      root,
      validate(readJson(fileURLToPath(new URL("../examples/" + template + ".json", import.meta.url)))),
    );
    console.log(`已生成 ${root}/team.json 和 credentials.env。配置飞书应用后执行 npm run bot -- doctor。`);
    return;
  }
  const team = loadTeam(root);
  if (command === "roles" && (!sub || sub === "list")) {
    console.log(describe(team.roles));
    return;
  }
  if (command === "attach") {
    attach(root, team, sub);
    return;
  }
  if (command === "tasks") {
    const db = new Store(root);
    try {
      for (const t of db.list(sub === "all" ? "all" : "open"))
        console.log("T-" + t.id, t.role, stateText[t.state], t.title.slice(0, 80));
    } finally {
      db.close();
    }
    return;
  }
  if (command === "roles") {
    const file = join(root, "draft.json");
    if (sub === "plan") {
      const rpc = await connectServer(root, team);
      try {
        const draft = await propose(rpc, root, team, team.apps[0].id, rest.join(" "));
        atomic(file, draft);
        console.log(
          describe(draft) + "\n\n草案已写入本机 draft.json。核对后运行 npm run bot -- roles apply [应用ID]。",
        );
      } finally {
        rpc.close();
      }
      return;
    }
    if (sub === "apply") {
      saveProposal(root, team, rest[0] ?? team.apps[0].id, readJson(file));
      console.log("已更新 team.json，重启中转服务后生效。");
      return;
    }
    throw new UserError(usage);
  }
  check(command === "start" || command === "doctor", usage);
  if (command === "start") lock(root);
  for (const role of team.roles) {
    const dir = workdir(root, role);
    if (!role.workspace) mkdirSync(dir, { recursive: true, mode: 0o700 });
    check(existsSync(dir) && statSync(dir).isDirectory(), "找不到 " + role.id + " 的工作目录。");
  }
  const apps = await bindings(team);
  const rpc = await connectServer(root, team);
  if (command === "doctor") {
    try {
      const c = await catalog(rpc, workdir(root, team.roles[0]));
      console.log(`配置有效，${apps.size} 个应用，${team.roles.length} 个角色，默认模型 ${c.model}。`);
    } finally {
      rpc.close();
    }
    return;
  }
  const db = new Store(root);
  const hub = new Hub(root, team, db, rpc, apps);
  const offline = new Set<string>();
  const heartbeat = () =>
    db.write("health", {
      at: Date.now(),
      apps: [...apps.keys()],
      offline: [...offline],
      busy: db.list().filter((t) => t.state === "running").length,
    });
  let closing = false;
  const shutdown = async (status: number) => {
    if (closing) return;
    closing = true;
    hub.stop();
    const timeout = setTimeout(() => process.exit(status), 3000);
    timeout.unref();
    await Promise.allSettled([...apps.values()].map(({ bot }) => (bot as Bot).channel.disconnect()));
    db.write("health", { at: 0, apps: [], offline: [], busy: 0 });
    rpc.close();
    db.close();
    process.exit(status);
  };
  rpc.onDisconnect = () => void shutdown(1);
  process.once("SIGTERM", () => void shutdown(0));
  process.once("SIGINT", () => void shutdown(0));
  for (const [id, b] of apps) {
    const bot = b.bot as Bot;
    bot.channel.on({
      message: (m) => hub.receive(id, m).catch(() => console.error("消息处理失败", id)),
      cardAction: (e) => {
        void hub.card(id, e).catch(() => console.warn("卡片操作失败", id));
      },
      error: () => console.error("飞书连接异常", id),
      reconnecting: () => {
        offline.add(id);
        heartbeat();
      },
      reconnected: () => {
        offline.delete(id);
        heartbeat();
        hub.scheduler.kick();
      },
    });
    await bot.channel.connect();
    console.log("飞书已连接", id);
  }
  await hub.start();
  heartbeat();
  setInterval(heartbeat, 20000).unref();
  console.log(`已就绪，${team.roles.length} 个角色，发送 /codex 打开面板。`);
}
run().catch((e) => {
  console.error(friendly(e));
  process.exit(1);
});
