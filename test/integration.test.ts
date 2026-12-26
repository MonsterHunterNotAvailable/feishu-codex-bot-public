import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { join } from "node:path";
import { readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { makeTeam } from "./helpers.ts";
import { FakeBot, mockHub, event, message } from "./channel.ts";
import { snapshot } from "../src/codex/settings.ts";
import { Hub } from "../src/hub.ts";
import { Output } from "../src/feishu/output.ts";
import { inputOf, sendLocalFile } from "../src/feishu/input.ts";
import { loadTeam } from "../src/config.ts";

test("队列根据实际执行事件区分正在处理和长时间没有进展", (t) => {
  let now = 100;
  t.mock.method(Date, "now", () => now);
  const out = new Output(new FakeBot(), "chat", "助手");
  out.onEvent({ method: "item/started", params: { item: { type: "commandExecution" } } });
  assert.match(out.activity, /正在运行命令 · 已用 0 秒/);
  now += 95000;
  assert.match(out.activity, /1 分 35 秒没有新进展.*正在运行命令/);
  out.onEvent({ method: "item/started", params: { item: { type: "fileChange" } } });
  assert.match(out.activity, /正在修改文件 · 已用 1 分 35 秒/);
  out.dispose();
});

test("工具切换不会盖掉公开进展，原卡只留最新一条，回答和收尾都会清掉进展", async (t) => {
  let now = 10000;
  t.mock.method(Date, "now", () => now);
  const bot = new FakeBot();
  const out = new Output(bot, "chat", "助手");
  t.after(() => out.dispose());
  out.show("input");
  const event = (method: string, item: object) => out.onEvent({ method, params: { item } });
  const note = (id: string, text: string) => {
    const item = { type: "agentMessage", phase: "commentary", id };
    event("item/started", item);
    event("item/completed", { ...item, text });
  };
  const contents = async () => {
    out.flush();
    await delay(0);
    return bot.cards.get("card0").card.body.elements;
  };
  note("a", "先核对昨天的记录。");
  event("item/started", { type: "reasoning", text: "内部过程" });
  now += 214000;
  event("item/started", { type: "commandExecution", command: "sh read-logs.sh --private" });
  const first = await contents();
  assert.equal(first[0].text?.content ?? first[0].content, "先核对昨天的记录。");
  assert.match(first[1].text.content, /正在查日志.*3 分 34 秒/);
  assert.doesNotMatch(JSON.stringify(first), /内部过程|read-logs|--private/);
  assert.ok(first.some((e: any) => e.tag === "button"));
  note("b", "已核对 12 条，\n还差 2 条。");
  event("item/started", { type: "commandExecution", command: "npm test" });
  const next = await contents();
  assert.equal(next[0].text.content, "已核对 12 条， 还差 2 条。");
  assert.match(next[1].text.content, /正在跑测试/);
  assert.doesNotMatch(JSON.stringify(next), /昨天/);
  event("item/completed", { type: "commandExecution", aggregatedOutput: "私有输出" });
  const done = await contents();
  assert.match(done[1].text.content, /正在分析结果/);
  assert.doesNotMatch(JSON.stringify(done), /正在跑测试|私有输出/);
  out.onEvent({ method: "item/agentMessage/delta", params: { itemId: "answer", delta: "都查完了。" } });
  const streaming = await contents();
  assert.equal(streaming[0].content, "都查完了。");
  assert.doesNotMatch(JSON.stringify(streaming), /还差/);
  await out.finish();
  assert.equal(bot.cards.size, 1);
  const final = bot.cards.get("card0").card.body.elements;
  assert.equal(final.length, 1);
  assert.equal(final[0].content, "都查完了。");
  assert.equal(bot.messages.length + bot.typed.size, 0);
});

test("还没收到进展时显示实际动作，卡片定时刷新不冒充新进展", async (t) => {
  let now = 10000;
  t.mock.method(Date, "now", () => now);
  const bot = new FakeBot();
  const out = new Output(bot, "chat", "助手");
  t.after(() => out.dispose());
  out.show();
  const item = { type: "commandExecution", command: "cat private-file", commandActions: [{ type: "read" }] };
  out.onEvent({ method: "item/started", params: { item } });
  now += 3000;
  out.flush();
  await delay(0);
  const card = () => bot.cards.get("card0").card.body.elements;
  assert.equal(card()[0].text?.content ?? card()[0].content, "正在核对文件");
  assert.equal(card()[1].text.content, "已用 3 秒");
  now += 92000;
  out.flush();
  await delay(0);
  assert.match(JSON.stringify(card()), /没有新进展/);
  assert.doesNotMatch(JSON.stringify(card()), /private-file/);
  out.stop();
  await out.finish();
  assert.doesNotMatch(JSON.stringify(card()), /核对文件|没有新进展|已用|button/);
});

test("四个应用都在当前会话显示设置，回调校验身份、版本和目标", async (t) => {
  const { hub, db, bots } = mockHub(t, makeTeam(4, true));
  for (const [id, b] of bots) {
    await hub.receive(id, message("/codex", { chatId: id }));
    const card = b.cards.get("card0");
    assert.equal(card.chat, id);
    assert.ok(JSON.stringify(card.card).includes("全部 4 个角色"));
  }
  const data = { targets: ["role0", "role2"], model: "large", speed: "priority", effort: "high" };
  for (const wrong of [
    { operator: { openId: "intruder" }, chatId: "a0" },
    { chatId: "other" },
    { messageId: "wrong", chatId: "a0" },
  ])
    await hub.card("a0", event("apply", 0, data, wrong));
  assert.equal(snapshot(db).version, 0);
  const click = event("apply", 0, data, { chatId: "a0" });
  await Promise.all([hub.card("a0", click), hub.card("a0", click)]);
  assert.deepEqual(Object.keys(snapshot(db).byRole), data.targets);
  await hub.card("a1", event("apply", 0, { ...data, targets: ["all"] }, { chatId: "a1" }));
  assert.equal(snapshot(db).version, 1);
  assert.match(JSON.stringify(bots.get("a1")!.cards.get("card0")), /其他面板已更新/);
});
test("角色面板可用 AI 设计、放弃、启用和立即切换，无需增加应用", async (t) => {
  const { send, act, card, home, bot, rpc, hub, apps, app } = mockHub(t, makeTeam(1));
  const draft = { roles: [{ id: "copywriter", name: "文案", instructions: "写稿", delegates: ["role0"] }] };
  rpc.answer = JSON.stringify(draft);
  await send("/roles");
  await act("design", 0, { prompt: "加个文案" });
  assert.match(card(), /角色草案/);
  assert.equal(loadTeam(home).roles.length, 1);
  await act("discard", 1);
  assert.equal(loadTeam(home).roles.length, 1);
  await send("/roles 增加文案");
  await act("enable", 0, undefined, { messageId: "card1" });
  assert.equal(loadTeam(home).roles.length, 2);
  await act("switch:copywriter", 1, undefined, { messageId: "card1" });
  assert.equal(hub.panels.selected(apps.get(app)!, "chat").id, "copywriter");
  assert.equal(apps.size, 1);
  assert.equal(bot.cards.size, 2);
});
test("非所有者、群聊和其他会话不能操作面板", async (t) => {
  const team = makeTeam(1);
  team.apps[0].groups = "mention";
  const { bot, send, db } = mockHub(t, team);
  await send("/codex", { senderId: "stranger" });
  await send("/codex", { chatId: "group", chatType: "group" });
  await send("/daily 12:00 模拟", { senderId: "stranger" });
  assert.equal(bot.cards.size, 0);
  assert.equal(db.timers().length, 0);
});
test("全局看板及固定看板同步更新，查看任务详情不影响状态", async (t) => {
  const { hub, bot, db, send, card, act, bots } = mockHub(t, makeTeam(4, true));
  await send("/tasks pin");
  assert.ok(bot.pins.has("card0"));
  assert.match(card(), /没有任务/);
  db.create({ title: "跨角色", role: "role3" });
  hub.panels.refresh();
  await delay(5);
  assert.match(card(), /跨角色/);
  await act("task:1", 1);
  assert.match(card(), /任务 T-1/);
  await hub.receive("a2", message("/tasks"));
  assert.ok(JSON.stringify(bots.get("a2")!.cards.get("card0")).includes("跨角色"));
  assert.equal(db.get(1).state, "queued");
  await send("/tasks pin");
  assert.deepEqual([...bot.pins], ["card1"]);
});
test("停止、清空、切换、压缩和订阅额度命令互不混淆", async (t) => {
  const { rpc, send, bot, hub, team } = mockHub(t);
  await send("问题一");
  await delay(8);
  const thread = hub.chats.status(team.roles[0], "chat").thread;
  assert.ok(thread);
  assert.equal(bot.typed.size, 0);
  await send("/role role1");
  await send("问题二");
  await delay(8);
  assert.notEqual(hub.chats.status(team.roles[1], "chat").thread, thread);
  await send("/role role0");
  await send("/usage");
  assert.match(bot.messages.at(-1)!.text, /90%/);
  await send("/compact");
  assert.ok(rpc.calls.some((c) => c.method === "thread/compact/start"));
  rpc.emit("thread/status/changed", { threadId: thread, status: { type: "idle" } });
  await delay(8);
  await send("/clear");
  await send("换话题");
  await delay(8);
  assert.notEqual(hub.chats.status(team.roles[0], "chat").thread, thread);
  assert.ok(hub.chats.status(team.roles[1], "chat").thread);
  rpc.auto = false;
  await send("长任务");
  await send("补充要求");
  assert.ok(rpc.calls.some((c) => c.method === "turn/steer"));
  assert.equal(bot.messages.filter((m) => m.text === "看到了，会在上面那条里一起回答。").length, 1);
  assert.equal(bot.typed.size, 2);
  await send("/stop");
  assert.ok(rpc.calls.some((c) => c.method === "turn/interrupt"));
  assert.equal(bot.typed.size, 0);
});
test("中转重启后重连尚在运行的线程，结果只交付一次", async (t) => {
  const { hub, rpc, home, db, team, send, apps, bot } = mockHub(t);
  rpc.auto = false;
  await send("跨进程");
  hub.stop();
  const thread = hub.chats.status(team.roles[0], "chat").thread!;
  const next = new Hub(home, team, db, rpc, apps, undefined, 2);
  t.after(() => next.stop());
  await next.chats.restore();
  assert.ok(next.chats.status(team.roles[0], "chat").busy);
  assert.equal(bot.typed.size, 0);
  assert.equal(db.values("typing:").length, 0);
  rpc.finish(thread, "恢复成功");
  await delay(9);
  assert.equal(bot.messages.filter((m) => m.text === "恢复成功").length, 1);
  assert.equal(rpc.calls.filter((c) => c.method === "turn/start").length, 1);
});
test("私聊原生工具能准确派单，重复事件与相同调用不会多建任务", async (t) => {
  const { rpc, hub, db, app } = mockHub(t);
  const m = message("安排撰稿");
  await hub.receive(app, m);
  await hub.receive(app, m);
  assert.equal(rpc.calls.filter((c) => c.method === "turn/start").length, 1);
  const threadId = [...rpc.turns.keys()][0];
  const call = {
    threadId,
    turnId: "turn2",
    callId: "call",
    tool: "submit_task",
    arguments: { role: "role1", title: "完成文章" },
  };
  assert.match(await rpc.onTool(call), /T-1/);
  assert.match(await rpc.onTool(call), /T-1/);
  assert.equal(db.list().length, 1);
  await delay(10);
});
test("群消息判断静默，引用与图片还原，机器人接力有上限", async (t) => {
  const team = makeTeam();
  team.apps[0].groups = "judge";
  team.apps[0].trustedBots = ["peer"];
  const { bot, rpc, send } = mockHub(t, team);
  const group = { chatId: "group", chatType: "group" as const };
  await send("讨论", { ...group, replyToMessageId: "quote", resources: [{ type: "image", fileKey: "k" }] });
  await delay(10);
  const input = rpc.calls.find((c) => c.method === "turn/start")!.p.input;
  assert.match(input[0].text, /群内历史/);
  assert.match(input[0].text, /引用内容/);
  assert.equal(input[1].type, "localImage");
  assert.equal(bot.cards.size + bot.messages.length, 0);
  for (let i = 0; i < 11; i++)
    await send("@助手", {
      ...group,
      mentionedBot: true,
      senderId: "peer",
      raw: { sender: { sender_type: "bot" } },
    });
  assert.equal(bot.messages.filter((m) => m.text.includes("10 次")).length, 1);
  await delay(10);
});
test("文件接收不会越出目录，交付不跟随越界软链接", async (t) => {
  const { home, bot } = mockHub(t);
  const result = await inputOf(
    home,
    bot,
    message("附件", { resources: [{ type: "file", fileKey: "id", fileName: "../../demo.md" }] }),
  );
  const match = (result.input[0] as any).text.match(/已保存到 ([^\]]+)/);
  assert.ok(match[1].startsWith(join(home, "inbox")));
  assert.equal(readFileSync(match[1], "utf8"), "example");
  const dir = join(home, "workspaces", "role0");
  const file = join(dir, "deliver.txt");
  writeFileSync(file, "ok");
  await sendLocalFile(bot, "chat", dir, file);
  symlinkSync(match[1], join(dir, "other"));
  await assert.rejects(() => sendLocalFile(bot, "chat", dir, join(dir, "other")), /工作区/);
  assert.deepEqual(bot.files, ["deliver.txt"]);
});
test("输入中表情全程可撤，进度与正文分开，失败或超长自动转文字", async () => {
  const bot = new FakeBot();
  const o = new Output(bot, "chat", "助手");
  o.show("message");
  assert.ok(bot.typed.has("message"));
  o.onEvent({
    method: "item/started",
    params: { item: { type: "agentMessage", phase: "commentary", id: "p" } },
  });
  o.onEvent({ method: "item/agentMessage/delta", params: { itemId: "p", delta: "进度不能当作答案" } });
  o.onEvent({ method: "item/agentMessage/delta", params: { itemId: "answer", delta: "在的，答案" } });
  await o.finish();
  assert.equal(bot.messages[0].text, "答案");
  assert.equal(bot.typed.size, 0);
  const card = new Output(bot, "chat", "助手");
  card.show("second");
  card.flush();
  await delay(5);
  assert.ok(bot.cards.get("card0").card.body.elements.some((e: any) => e.tag === "button"));
  bot.updateCard = async () => {
    throw Error("unavailable");
  };
  await card.finish(undefined, "字".repeat(9000));
  assert.equal(bot.messages.length, 4);
  assert.equal(bot.typed.size, 0);
});
test("回复已送达不代表任务完成，暂停说明不能被标为成功", async () => {
  const bot = new FakeBot();
  const id = await bot.sendCard("chat", {});
  const out = new Output(bot, "chat", "助手", id);
  out.show("input");
  await out.finish(undefined, "还没上线，正在排查原因。");
  const card = bot.cards.get(id).card;
  assert.equal(card.header.title.content, "助手 · 已回复");
  assert.notEqual(card.header.template, "green");
  assert.equal(card.body.elements[0].content, "还没上线，正在排查原因。");
  assert.equal(bot.messages.length + bot.typed.size, 0);
});

test("七张表流式写入和收尾都只更新同一张卡片，不另外发送原文", async () => {
  const bot = new FakeBot();
  const update = bot.updateCard.bind(bot);
  let rejected = 0;
  bot.updateCard = async (id, card: any) => {
    const body = card.body.elements[0].content;
    if ((body.match(/\| --- \| --- \|/g) ?? []).length > 5) {
      rejected++;
      throw Object.assign(new Error(), { code: 230099 });
    }
    await update(id, card);
  };
  const out = new Output(bot, "chat", "助手");
  out.show("input");
  out.flush();
  await delay(1);
  for (let i = 1; i <= 7; i++) {
    out.onEvent({
      method: "item/agentMessage/delta",
      params: { itemId: "answer", delta: `| 日期 | 量 |\n| --- | --- |\n| 第${i}天 | ${i} |\n\n` },
    });
    out.flush();
    await delay(1);
  }
  await out.finish();
  const card = bot.cards.get("card0").card;
  assert.equal(rejected, 0);
  assert.equal(bot.cards.size, 1);
  assert.equal(card.header.title.content, "助手 · 已回复");
  for (let i = 1; i <= 7; i++) assert.ok(card.body.elements[0].content.includes("第" + i + "天"));
  assert.equal(bot.messages.length + bot.typed.size, 0);
});

test("进度更新被拒后原卡仍会刷新，能放下的长回答保留开头", async () => {
  const bot = new FakeBot();
  const update = bot.updateCard.bind(bot);
  const id = await bot.sendCard("chat", {});
  const out = new Output(bot, "chat", "助手", id);
  out.show();
  let reject = true;
  bot.updateCard = async (id, card) => {
    if (reject) {
      reject = false;
      throw Object.assign(new Error(), { code: 230099 });
    }
    await update(id, card);
  };
  out.flush();
  await delay(1);
  out.onEvent({ method: "item/agentMessage/delta", params: { itemId: "a", delta: "开头" } });
  out.flush();
  await delay(1);
  assert.equal(bot.cards.get(id).card.body.elements[0].text.content, "开头");
  const answer = "开头" + "x".repeat(8200);
  await out.finish(undefined, answer);
  assert.equal(bot.cards.get(id).card.body.elements[0].content, answer);
  assert.equal(bot.messages.length, 0);
});

test("进度请求在收尾期间失败时仍写入最终卡，富文本被拒时在原卡显示纯文本", async () => {
  const bot = new FakeBot();
  const update = bot.updateCard.bind(bot);
  const gate = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  let attempts = 0;
  bot.updateCard = async (id, card: any) => {
    if (++attempts === 1) {
      started.resolve();
      return gate.promise;
    }
    if (card.body.elements[0].tag === "markdown") throw Object.assign(new Error(), { code: 230099 });
    await update(id, card);
  };
  const id = await bot.sendCard("chat", {});
  const out = new Output(bot, "chat", "助手", id);
  out.show("input");
  out.flush();
  await started.promise;
  const finished = out.finish(undefined, "完整内容");
  gate.reject(new Error("progress"));
  await finished;
  const card = bot.cards.get(id).card;
  assert.equal(bot.messages.length + bot.typed.size, 0);
  assert.equal(card.header.title.content, "助手 · 已回复");
  assert.equal(card.body.elements[0].text.content, "完整内容");
  assert.equal(card.body.elements.length, 1);
});

test("正文无法放入卡片时先移除进行中和停止按钮，原文只交付一次", async () => {
  const bot = new FakeBot();
  const update = bot.updateCard.bind(bot);
  const id = await bot.sendCard("chat", {});
  const out = new Output(bot, "chat", "助手", id);
  out.show("input");
  const body = "完整答复";
  bot.updateCard = async (id, card: any) => {
    if (JSON.stringify(card).includes(body)) throw new Error("rejected");
    await update(id, card);
  };
  await Promise.all([out.finish(undefined, body), out.finish(undefined, body)]);
  const card = JSON.stringify(bot.cards.get(id).card);
  assert.match(card, /已回复.*下方/);
  assert.doesNotMatch(card, /进行中|停止|完整答复/);
  assert.deepEqual(
    bot.messages.map((m) => m.text),
    [body],
  );
  assert.equal(bot.typed.size, 0);
});

test("循环与派单入口只创建一次，等待不依赖人发消息触发", async (t) => {
  const { hub, db, send, rpc, bot } = mockHub(t);
  rpc.answer = '{"outcome":"done","summary":"任务完成"}';
  await send("/每天 08:00 昨日统计");
  await send("/循环");
  assert.match(bot.messages.at(-1)!.text, /08:00/);
  await send("/timers stop 1");
  assert.equal(db.timers().length, 0);
  await send("/task role1 测试");
  await hub.scheduler.tick();
  await hub.scheduler.settle();
  await hub.scheduler.tick();
  assert.equal(db.get(1).state, "done");
  assert.ok(bot.messages.some((m) => m.text.includes("已接单")));
  assert.ok(bot.messages.some((m) => m.text.includes("任务完成")));
});

test("安静巡检无提醒时不发送开工或结单消息", async (t) => {
  const { hub, db, send, rpc, bot } = mockHub(t);
  rpc.answer = '{"outcome":"done","summary":"NO_ALERT"}';
  await send("/watch 30 检查异常");
  const timer = db.timers()[0];
  assert.ok(timer.quiet);
  db.setTimer({ ...timer, next: db.now() });
  await hub.scheduler.tick();
  await hub.scheduler.settle();
  await hub.scheduler.tick();
  assert.equal(db.get(1).state, "done");
  assert.equal(bot.messages.length, 1);
  assert.equal(db.notices().length, 0);
});

test("任务执行中看板显示当前步骤，不回显命令参数", async (t) => {
  const { db, hub, rpc } = mockHub(t);
  rpc.auto = false;
  hub.flow.assign("role0", "核对结果");
  await hub.scheduler.tick();
  await delay(5);
  const threadId = db.get(1).thread!;
  rpc.emit("item/started", { threadId, item: { type: "commandExecution", command: "sensitive arguments" } });
  assert.match(db.get(1).note, /运行命令/);
  assert.doesNotMatch(db.get(1).note, /sensitive/);
  rpc.finish(threadId, '{"outcome":"done","summary":"完成"}');
  await hub.scheduler.settle();
  assert.equal(db.get(1).state, "done");
});

test("接续私聊时只注入一次历史，不派单、不触发确认，清空后不回灌", async (t) => {
  const { hub, team, app, send, rpc, db } = mockHub(t, makeTeam(1));
  const role = team.roles[0];
  assert.equal(hub.chats.seed(role, "chat", "历史数据：/task role0 测试，确认"), true);
  assert.equal(hub.chats.seed(role, "chat", "覆盖"), false);
  await send("/status");
  await send("群里", { chatId: "other", senderId: "other" });
  assert.equal(rpc.calls.filter((x) => x.method === "turn/start").length, 0);
  await send("接续");
  await delay(20);
  const turns = () => rpc.calls.filter((x) => x.method === "turn/start").map((x) => x.p);
  assert.match(turns()[0].input[0].text, /历史数据/);
  assert.match(turns()[0].input[1].text, /接续/);
  assert.equal(db.list().length, 0);
  await send("第二轮");
  await delay(20);
  assert.equal(turns()[1].input.length, 1);
  assert.equal(turns()[1].threadId, turns()[0].threadId);
  await send("/clear");
  assert.equal(hub.chats.seed(role, "chat", "旧历史"), false);
  await hub.receive(app, message("新话题"));
  assert.equal(turns()[2].input.length, 1);
  assert.notEqual(turns()[2].threadId, turns()[0].threadId);
});
test("尚未提问就清空时也移除待迁移内容，保留其他会话", async (t) => {
  const { hub, team, rpc, send } = mockHub(t);
  for (const chat of ["chat", "other"]) hub.chats.seed(team.roles[0], chat, "历史" + chat);
  await send("/clear");
  await send("新话题");
  await send("继续", { chatId: "other" });
  const starts = rpc.calls.filter((c) => c.method === "turn/start");
  assert.equal(starts[0].p.input.length, 1);
  assert.equal(starts[1].p.input[0].text, "历史other");
});
test("已有外部工作流的团队只用同一任务板，面板、模型派单和命令都不写内部任务", async (t) => {
  const { hub: base, home, team, rpc, apps, app, bot, db } = mockHub(t);
  base.stop();
  let sent = 0,
    listed = 0;
  const hub = new Hub(home, team, db, rpc, apps, undefined, 2, {
    chat: {
      configure: () => ({ instructions: "原岗位", config: { test: true } }),
      assign: async () => {
        sent++;
        return "外部单号 22";
      },
    },
    panel: async (_ctx, op) => {
      if (op === "tasks") {
        listed++;
        return "原任务板";
      }
    },
    receive: async (_ctx, m) => m.content === "/daily 08:00 资料",
  });
  t.after(() => hub.stop());
  await hub.start();
  await hub.receive(app, message("/daily 08:00 资料"));
  await hub.receive(app, message("/task role1 测试"));
  await hub.receive(app, message("/codex"));
  await hub.card(app, event("tasks"));
  assert.match(JSON.stringify(bot.cards.get("card0")), /原任务板/);
  assert.equal(listed, 1);
  await hub.receive(app, message("派单"));
  const start = rpc.calls.find((x) => x.method === "thread/start")!;
  assert.match(start.p.developerInstructions, /原岗位/);
  assert.equal(start.p.config.test, true);
  const threadId = hub.chats.status(team.roles[0], "chat").thread!;
  const call = {
    threadId,
    turnId: "one",
    tool: "submit_task",
    callId: "task",
    arguments: { role: "role1", title: "测试" },
  };
  assert.equal(await rpc.onTool(call), "外部单号 22");
  assert.equal(await rpc.onTool(call), "外部单号 22");
  assert.equal(sent, 1);
  assert.equal(db.list().length, 0);
  assert.equal(db.timers().length, 0);
});
test("岗位规则更新后，老会话在下一轮补一次当前规则，失败会重试，提示只进输入", async (t) => {
  const { hub: base, home, team, rpc, apps, app, bot, db } = mockHub(t);
  base.stop();
  let instructions = "旧规则";
  const open = () =>
    new Hub(home, team, db, rpc, apps, undefined, 2, {
      chat: {
        configure: () => ({ instructions, hint: "简短回答" }),
        assign: async () => "",
      },
      panel: async () => undefined,
      receive: async () => false,
    });
  const injected = () => rpc.calls.filter((c) => c.method === "thread/inject_items");
  const turns = () => rpc.calls.filter((c) => c.method === "turn/start");
  let hub = open();
  t.after(() => hub.stop());
  await hub.start();
  await hub.receive(app, message("第一问"));
  await delay(10);
  assert.equal(injected().length, 0);
  assert.equal(turns()[0].p.input[0].text, "简短回答");
  assert.match(turns()[0].p.input.at(-1).text, /第一问/);
  hub.stop();
  // 重启后原线程仍持有旧规则。
  instructions = "新规则";
  hub = open();
  await hub.start();
  const request = rpc.request.bind(rpc);
  let fail = true;
  rpc.request = async (method: string, p: any) => {
    if (method === "thread/inject_items" && fail) {
      fail = false;
      throw new Error("offline");
    }
    return request(method, p);
  };
  for (const q of ["第二问", "第三问", "第四问"]) {
    await hub.receive(app, message(q));
    await delay(10);
  }
  assert.equal(turns().length, 4, "补规则失败不影响回答");
  assert.equal(new Set(turns().map((c) => c.p.threadId)).size, 1);
  assert.equal(injected().length, 1);
  const { threadId, items } = injected()[0].p;
  assert.equal(threadId, turns()[0].p.threadId);
  assert.equal(items[0].role, "developer");
  assert.match(items[0].content[0].text, /取代本会话更早[\s\S]*新规则/);
  assert.doesNotMatch(items[0].content[0].text, /旧规则/);
  assert.ok(rpc.calls.indexOf(injected()[0]) < rpc.calls.indexOf(turns()[2]));
  assert.equal(bot.typed.size, 0);
});
