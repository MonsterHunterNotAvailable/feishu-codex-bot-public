import test from "node:test";
import assert from "node:assert/strict";
import { normalize, normalizeCardAction } from "@larksuiteoapi/node-sdk";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeTeam, folder, models } from "./helpers.ts";
import { mockHub, message } from "./channel.ts";
import { snapshot } from "../src/codex/settings.ts";
import { init, loadTeam, validate } from "../src/config.ts";
import { roleCard, settingsCard } from "../src/cards/index.ts";
import { cardMarkdown } from "../src/feishu/markdown.ts";
import { Bot } from "../src/feishu/bot.ts";
import { serverOptions } from "../src/codex/rpc.ts";

test("SDK 标准化消息与表单，按同一所有者跨应用核对，按发卡会话校验操作者", async (t) => {
  const team = makeTeam(2, true);
  team.apps[1].ownerFrom = "a0";
  const { hub, apps, bots, db } = mockHub(t, validate(team));
  const target = apps.get("a1")!;
  target.owner = "on_test";
  const actor = "ou_test";
  const raw = {
    sender: { sender_type: "user", sender_id: { open_id: actor, union_id: target.owner } },
    message: {
      message_id: "m1",
      chat_id: "c1",
      chat_type: "p2p",
      message_type: "text",
      create_time: String(Date.now()),
      content: JSON.stringify({ text: "/codex" }),
    },
  };
  const msg = await normalize(raw as any, { botIdentity: { openId: "bot", name: "测试" }, includeRaw: true });
  await hub.receive("a1", msg);
  assert.equal(bots.get("a1")!.cards.size, 1);
  const click = (id: string) =>
    normalizeCardAction(
      {
        operator: { open_id: id },
        context: { open_message_id: "card0", open_chat_id: "c1" },
        action: {
          tag: "button",
          name: "apply_0",
          value: { op: "apply", rev: 0 },
          form_value: { targets: ["all"], effort: "high", model: "large", speed: "priority" },
        },
      } as any,
      { includeRaw: true },
    )!;
  await hub.card("a1", click("other"));
  assert.equal(snapshot(db).version, 0);
  await hub.card("a1", click(actor));
  assert.equal(snapshot(db).version, 1);
  assert.equal(snapshot(db).byRole.role0.speed, "priority");
  await hub.receive(
    "a1",
    message("/codex", {
      senderId: actor,
      raw: { sender: { sender_type: "user", sender_id: { open_id: actor, union_id: "other" } } },
    }),
  );
  assert.equal(bots.get("a1")!.cards.size, 1);
});
test("角色和设置长列表分页，保留应用到全员", () => {
  const { roles } = makeTeam(101);
  const c = settingsCard(
    roles,
    roles[100],
    { model: "large", models },
    { version: 0, byRole: {} },
    "空闲",
    0,
    4,
  );
  assert.match(JSON.stringify(c), /全部 101 个角色/);
  assert.match(JSON.stringify(c), /role100/);
  assert.ok(Buffer.byteLength(JSON.stringify(c)) < 30000);
  const page = roleCard(roles, roles[0], 0, 16);
  assert.match(JSON.stringify(page), /role100/);
  assert.doesNotMatch(JSON.stringify(page), /"switch:role0"/);
});
test("私聊命令立即生效，清空偏好恢复默认值", async (t) => {
  const { send, db } = mockHub(t);
  await send("/model large");
  await send("/effort high");
  await send("/fast on");
  assert.deepEqual(snapshot(db).byRole.role0, { model: "large", effort: "high", speed: "priority" });
  await send("/effort auto");
  await send("/speed auto");
  await send("/model auto");
  assert.deepEqual(snapshot(db).byRole, {});
});
test("代码块保留原样，缩进和勾选项转换成飞书 Markdown", () => {
  const input = "1. 列表\n  - [x] 任务\n```sh\n  - 照抄\n```";
  assert.equal(cardMarkdown(input), "1. 列表\n    - ☑ 任务\n```sh\n  - 照抄\n```");
});
test("每张卡片最多五张表，代码示例不计数，超出的表按行保留字段和内容", () => {
  const table = "| 时段 | 数量 |\n| :--- | ---: |\n| 周一 | 42 |";
  const first = ["~~~md\n" + table + "\n~~~", ...Array(5).fill(table)].join("\n\n");
  assert.equal(cardMarkdown(first), first);
  const rest = "\n\n地区 | 备注\n:--|--:\n东部 | 甲\\|乙\n\n" + table.replace("周一", "周二");
  const result = cardMarkdown(first + rest + "\n\n结论");
  assert.ok(result.startsWith(first));
  const extra = result.slice(first.length);
  assert.doesNotMatch(extra, /--/);
  for (const s of ["地区", "备注", "东部", "甲\\|乙", "时段", "数量", "周二", "42", "结论"])
    assert.ok(extra.includes(s));
});
test("飞书更新卡片时，接口返回的业务错误也能触发回退", async () => {
  const bot = new Bot("test", "test");
  const api = bot.channel.rawClient.im.v1.message;
  api.patch = async (request) => {
    assert.equal(request?.path.message_id, "card");
    assert.deepEqual(JSON.parse(request!.data.content), { schema: "2.0" });
    return { code: 230099 };
  };
  await assert.rejects(bot.updateCard("card", { schema: "2.0" }), { code: 230099 });
});
test("首次应用独立 AI 团队不夹带其他职责，已有配置不能覆盖", (t) => {
  const home = folder(t);
  writeFileSync(
    join(home, "initial-roles.json"),
    JSON.stringify([{ id: "solo", name: "助手", instructions: "整理文档", delegates: [] }]),
  );
  const args = ["--import", "tsx", "src/cli.ts", "init", "apply"];
  const run = () =>
    spawnSync(process.execPath, args, { encoding: "utf8", env: { ...process.env, FEISHU_BOT_HOME: home } });
  assert.equal(run().status, 0);
  assert.equal(loadTeam(home).roles.length, 1);
  assert.ok(existsSync(join(home, "workspaces", "solo")));
  assert.notEqual(run().status, 0);
});
test("服务端不继承飞书密钥，外部网关仅按显式配置启用", (t) => {
  const home = folder(t);
  const team = makeTeam();
  init(home, team);
  const k = "EXAMPLE_CREDENTIAL";
  writeFileSync(join(home, "codex.env"), k + "=fixture");
  const { env } = serverOptions(home, team);
  assert.equal(env[k], undefined);
  assert.equal(env.FEISHU_APP_SECRET, undefined);
  team.codex = { provider: "configured", home: "gateway" };
  const configured = serverOptions(home, team);
  assert.equal(configured.env[k], "fixture");
  assert.equal(configured.env.CODEX_HOME, join(home, "gateway"));
});
test("配置示例都有效，不要求本地项目目录存在", () => {
  for (const name of ["personal", "team", "engineering"])
    validate(JSON.parse(readFileSync("examples/" + name + ".json", "utf8")));
});

test("发布清单屏蔽本机运行文件，校验结果不会回显敏感值", () => {
  const r = spawnSync(
    "python3",
    [
      "-B",
      "-c",
      [
        "from scripts.share import FILES, scan",
        "assert all(name not in FILES for name in ['credentials.env','team.json','state.sqlite','maintenance/NOTES.md'])",
        "samples = ['DEMO_APP_SECRET=' + 'x'*30, 'ou_'+'a'*30, 'sk-'+'a'*35, '192.'+'168.1.1', '/Us'+'ers/example/sample']",
        "for item in samples:",
        "    try: scan('sample.md',item.encode())",
        "    except ValueError as e: assert item not in str(e)",
        "    else: raise AssertionError('sensitive content was accepted')",
      ].join("\n"),
    ],
    { encoding: "utf8" },
  );
  assert.equal(r.status, 0);
});
