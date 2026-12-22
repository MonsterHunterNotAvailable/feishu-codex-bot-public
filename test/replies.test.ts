import test from "node:test";
import assert from "node:assert/strict";
import { normalize } from "@larksuiteoapi/node-sdk";
import { Hub } from "../src/hub.ts";
import { Store } from "../src/tasks/store.ts";
import { fixture, makeTeam } from "./helpers.ts";
import { message, mockHub, type FakeBot } from "./channel.ts";

function quote(bot: FakeBot, pattern: RegExp) {
  const parent = bot.messages.findLast((m) => pattern.test(m.text));
  assert.ok(parent, "没有找到回执 " + pattern);
  return { replyToMessageId: parent.id };
}
async function drain(hub: Hub) {
  await hub.scheduler.tick();
  await hub.scheduler.settle();
  await hub.scheduler.tick();
}

test("真实 SDK 的回复字段定位原单，重开数据库后续用同一线程，结单归档", async (t) => {
  const { hub, home, apps, team, db, bot, app, rpc, send } = mockHub(t, makeTeam(1));
  rpc.answer = JSON.stringify({ outcome: "question", summary: "给谁看？" });
  await send("/task role0 整理简报");
  await drain(hub);
  const parent = quote(bot, /已接单/);
  const thread = db.values<{ thread: string }>("session:")[0].thread;
  hub.stop();
  const disk = new Store(home, db.now);
  const next = new Hub(home, team, disk, rpc, apps);
  t.after(() => {
    next.stop();
    disk.close();
  });
  const msg = await normalize(
    {
      sender: { sender_type: "user", sender_id: { open_id: "owner" } },
      message: {
        message_id: "reply",
        parent_id: parent.replyToMessageId,
        root_id: "different",
        chat_id: "chat",
        message_type: "text",
        chat_type: "p2p",
        content: JSON.stringify({ text: "给新同事看" }),
        create_time: String(Date.now()),
      },
    } as any,
    { botIdentity: { openId: "assistant", name: "助手" }, includeRaw: true },
  );
  rpc.answer = JSON.stringify({ outcome: "done", summary: "交付简报" });
  await next.receive(app, msg);
  await next.receive(app, msg);
  await drain(next);
  assert.equal(disk.get(1).state, "done");
  assert.equal(disk.list("all").length, 1);
  const turns = rpc.calls.filter((c) => c.method === "turn/start");
  assert.deepEqual(
    turns.map((c) => c.p.threadId),
    [thread, thread],
  );
  assert.match(turns[1].p.input[0].text, /给新同事看/);
  assert.deepEqual(disk.values("session:"), []);
  assert.ok(rpc.calls.some((c) => c.method === "thread/archive" && c.p.threadId === thread));
  assert.match(bot.messages.find((m) => m.id === parent.replyToMessageId)!.text, /直接回复/);
  await next.receive(app, message("再加一段", parent));
  assert.match(bot.messages.at(-1)!.text, /T-1.*已结束/);
  assert.equal(disk.list().length, 0);
});

test("同一应用多角色、多单、切换角色后仍按派单回执和提问定位，连续回复不会覆盖", async (t) => {
  const { hub, bot, send, rpc, db } = mockHub(t, makeTeam(3));
  rpc.answer = JSON.stringify({ outcome: "question", summary: "需要哪些部分？" });
  await send("/task role1 甲");
  await drain(hub);
  const assigned = quote(bot, /T-1 已派给/);
  const question = quote(bot, /T-1.*请补充任务信息/);
  await send("/task role2 乙");
  await drain(hub);
  await send("/role role2");
  assert.equal(db.get(2).state, "asking");
  rpc.auto = false;
  await send("带上时间线", question);
  const ack = quote(bot, /T-1.*已补充/);
  await send("控制在一页", ack);
  await send("附上出处", assigned);
  assert.equal(db.get(1).role, "role1");
  // Answering the first question releases the second one for delivery in this app.
  assert.equal(db.get(2).state, "waiting");
  assert.equal(db.get(2).feedback, undefined);
  assert.equal(db.list("all").length, 2);
  assert.equal(db.values("chat:").length, 0);
  await hub.scheduler.tick();
  const thread = db.get(1).thread!;
  rpc.finish(thread, JSON.stringify({ outcome: "done", summary: "初稿" }));
  await hub.scheduler.settle();
  rpc.auto = true;
  rpc.answer = JSON.stringify({ outcome: "done", summary: "定稿" });
  await drain(hub);
  const inputs = rpc.calls.filter((c) => c.method === "turn/start" && c.p.threadId === thread);
  assert.equal(inputs.length, 3);
  assert.match(inputs[2].p.input[0].text, /带上时间线[\s\S]*控制在一页[\s\S]*附上出处/);
  assert.equal(db.get(1).state, "done");
  assert.equal(db.get(2).state, "waiting");
});

test("同名消息 ID 按应用和所有者隔离，跨应用委派和统一身份均可继续", async (t) => {
  const { hub, apps, bots, rpc, db, send } = mockHub(t, makeTeam(5, true));
  const target = apps.get("a4")!;
  target.owner = "on_team";
  rpc.answer = JSON.stringify({ outcome: "question", summary: "何时交付？" });
  await send("/task role4 甲");
  await drain(hub);
  await send("/task role1 乙");
  await drain(hub);
  const parent = quote(bots.get("a4")!, /已接单/);
  assert.deepEqual(parent, quote(bots.get("a1")!, /已接单/));
  const reply = (union: string) =>
    message("周五交付", {
      ...parent,
      senderId: "user",
      raw: { sender: { sender_type: "user", sender_id: { open_id: "user", union_id: union } } },
    });
  const first = db.get(1);
  await hub.receive("a4", reply("on_other"));
  assert.equal(db.get(1).version, first.version);
  rpc.answer = JSON.stringify({ outcome: "done", summary: "完成" });
  await hub.receive("a4", reply("on_team"));
  await drain(hub);
  assert.equal(db.get(1).state, "done");
  assert.equal(db.get(2).state, "waiting");
  await hub.receive("a1", message("周六交付", parent));
  await drain(hub);
  assert.equal(db.get(2).state, "done");
  assert.equal(db.list("all").length, 2);
});

test("群聊、其他用户、普通引用和命令不追加到单，补充也不会批准运维", async (t) => {
  const team = makeTeam(1);
  team.roles[0].operations = true;
  team.apps[0].allowedUsers = ["guest"];
  team.apps[0].groups = "mention";
  const { hub, bot, send, db, rpc } = mockHub(t, team);
  rpc.answer = JSON.stringify({ outcome: "plan", summary: "方案甲" });
  await send("/ops 核查");
  await drain(hub);
  const ack = quote(bot, /已接单/);
  const old = db.get(1);
  bot.message = async () => ({ line: "[本助手] T-1 已接单", media: [] });
  await send("普通对话", { replyToMessageId: "unrelated" });
  await send("改时间", { ...ack, senderId: "guest" });
  await send("改时间", { ...ack, chatType: "group", chatId: "group", mentionedBot: true });
  await send("/status", ack);
  await send("确认", ack);
  await send("继续", ack);
  assert.equal(db.get(1).version, old.version);
  assert.equal(db.get(1).approval, undefined);
  rpc.answer = JSON.stringify({ outcome: "plan", summary: "方案乙" });
  await send("只检查测试环境", ack);
  await drain(hub);
  const revised = db.get(1);
  assert.equal(revised.prompt?.summary, "方案乙");
  assert.equal(revised.state, "waiting");
  await send("OK", { replyToMessageId: old.prompt!.receipt!.message });
  assert.equal(db.get(1).approval, undefined);
  rpc.answer = JSON.stringify({ outcome: "done", summary: "执行完成" });
  await send("OK", { replyToMessageId: revised.prompt!.receipt!.message });
  await drain(hub);
  assert.equal(db.get(1).state, "done");
  assert.equal(db.get(1).approval?.summary, "方案乙");
});

test("回复资料问题可以直接说好，回复批准请求仍按原单确认", async (t) => {
  const { hub, rpc, send, db, bot } = mockHub(t, makeTeam(1));
  rpc.answer = JSON.stringify({ outcome: "question", summary: "改用短标题，可以吗？" });
  await send("/task role0 起标题");
  await drain(hub);
  const parent = quote(bot, /请补充任务信息/);
  rpc.answer = JSON.stringify({ outcome: "done", summary: "简报" });
  await send("好", parent);
  await drain(hub);
  assert.equal(db.get(1).state, "done");
  assert.equal(db.get(1).approval, undefined);
  assert.match(db.get(1).feedback!, /好/);
});

test("同一角色两单并行，进度写入保留新要求，另一张可独立取消", async (t) => {
  const team = makeTeam(1);
  team.roles[0].parallel = 2;
  const { hub, bot, rpc, db, send } = mockHub(t, team);
  rpc.auto = false;
  hub.flow.assign("role0", "甲");
  hub.flow.assign("role0", "乙");
  await hub.scheduler.tick();
  const first = quote(bot, /T-1.*已接单/);
  const second = quote(bot, /T-2.*已接单/);
  await send("只给甲加附录", first);
  await send("只给乙加摘要", second);
  const threadId = db.get(1).thread!;
  rpc.emit("item/started", { threadId, item: { type: "commandExecution" } });
  assert.match(db.get(1).note, /运行命令/);
  await send("/cancel T-2", second);
  rpc.finish(threadId, JSON.stringify({ outcome: "done", summary: "初稿" }));
  await hub.scheduler.settle();
  assert.equal(db.get(1).state, "queued");
  assert.match(db.get(1).feedback!, /只给甲加附录/);
  assert.doesNotMatch(db.get(1).feedback!, /只给乙/);
  assert.equal(db.get(2).state, "cancelled");
  rpc.auto = true;
  rpc.answer = JSON.stringify({ outcome: "done", summary: "终稿" });
  await drain(hub);
  await send("追加一段", second);
  assert.match(bot.messages.at(-1)!.text, /T-2.*已结束/);
  assert.equal(db.list().length, 0);
  assert.equal(db.values("session:").length, 0);
});

test("保留两种命令入口，回复暂停提醒也能在原单继续", async (t) => {
  const { hub, bot, rpc, db, send } = mockHub(t, makeTeam(1));
  const task = hub.flow.assign("role0", "收集资料");
  hub.flow.pause(task, "等待范围");
  await hub.scheduler.tick();
  rpc.answer = JSON.stringify({ outcome: "question", summary: "还需要什么？" });
  await send("收集本周资料", quote(bot, /已暂停/));
  await drain(hub);
  await send("/补充 T-1 加摘要");
  await drain(hub);
  rpc.answer = JSON.stringify({ outcome: "done", summary: "已交付" });
  await send("/note 1 加图表");
  await drain(hub);
  assert.equal(db.get(1).state, "done");
  assert.match(db.get(1).feedback!, /收集本周资料[\s\S]*加摘要[\s\S]*加图表/);
  assert.equal(db.list("all").length, 1);
});

test("补充不会绕过三轮确认，也不会重放已经开始的出包和运维", async (t) => {
  const { db, flow, run, actor } = fixture(t, makeTeam(1), async () => ({
    outcome: "problem",
    issue: "missing",
    summary: "缺少样本",
  }));
  flow.assign("role0", "统计");
  for (let i = 0; i < 4; i++) await run();
  const prompt = db.get(1).prompt!;
  const held = flow.note(1, "补充一份样本");
  assert.equal(held.state, "waiting");
  assert.equal(held.prompt?.receipt?.message, prompt.receipt!.message);
  assert.equal(flow.decide(actor(), "yes")?.state, "queued");
  for (const stage of ["package", "operate"] as const) {
    const active = db.create({ role: "role0", title: "执行", stage, state: "running" });
    assert.throws(() => flow.note(active.id, "变更范围"), /无法中途修改/);
    assert.deepEqual(db.get(active.id), active);
  }
});

test("合并前补充要求会交回开发核对，补充已取消的任务不会复活它", (t) => {
  const { db, flow } = fixture(t, makeTeam(1));
  const ready = db.create({ role: "role0", title: "更新说明", stage: "merge" });
  const changed = flow.note(ready.id, "加上迁移步骤");
  assert.equal(changed.state, "queued");
  assert.equal(changed.stage, "develop");
  assert.match(changed.feedback!, /迁移/);
  flow.cancel(changed, "取消");
  assert.throws(() => flow.note(changed.id, "继续"), /已结束/);
  assert.equal(db.get(changed.id).state, "cancelled");
});
