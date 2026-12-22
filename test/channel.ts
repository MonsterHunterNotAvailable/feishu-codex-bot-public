import type { NormalizedMessage, CardActionEvent } from "@larksuiteoapi/node-sdk";
import type { TestContext } from "node:test";
import type { Port } from "../src/feishu/bot.ts";
import type { Bound } from "../src/cards/controller.ts";
import { Hub } from "../src/hub.ts";
import { init, type Team } from "../src/config.ts";
import { FakeRpc, fixture, makeTeam } from "./helpers.ts";

export class FakeBot implements Port {
  appId = "app";
  botName = "Bot";
  typed = new Set<string>();
  cards = new Map<string, any>();
  pins = new Set<string>();
  messages: { id: string; chat: string; text: string }[] = [];
  files: string[] = [];
  updates = 0;
  async sendCard(chat: string, card: object) {
    const id = "card" + this.cards.size;
    this.cards.set(id, { chat, card });
    return id;
  }
  async updateCard(id: string, card: object) {
    this.cards.get(id).card = card;
    this.updates++;
  }
  async pin(id: string) {
    this.pins.add(id);
  }
  async unpin(id: string) {
    this.pins.delete(id);
  }
  async sendText(chat: string, text: string) {
    const id = "message" + (this.messages.length + 1);
    this.messages.push({ id, chat, text });
    return id;
  }
  async notify(owner: string, text: string) {
    return this.sendText(owner, text);
  }
  async typing(id: string) {
    this.typed.add(id);
    return Object.assign(
      async () => {
        this.typed.delete(id);
      },
      { reaction: "r" + id },
    );
  }
  async removeTyping(id: string) {
    this.typed.delete(id);
  }
  async sendFile(_chat: string, _data: Buffer, name: string) {
    this.files.push(name);
    return "file";
  }
  async download() {
    return { data: Buffer.from("example"), mimeType: "image/png" };
  }
  async history() {
    return { lines: ["群内历史"], media: [], newest: "last" };
  }
  async message() {
    return { line: "引用内容", media: [] };
  }
  async mentioned() {
    return [{ id: "peer", name: "同事" }];
  }
}
let count = 0;
export function message(content: string, extra: Partial<NormalizedMessage> = {}): NormalizedMessage {
  return {
    messageId: "incoming" + ++count,
    chatId: "chat",
    chatType: "p2p",
    senderId: "owner",
    content,
    rawContentType: "text",
    resources: [],
    mentions: [],
    mentionAll: false,
    mentionedBot: false,
    createTime: Date.now(),
    ...extra,
  };
}
export function event(
  op: string,
  rev = 0,
  form?: object,
  extra: Partial<CardActionEvent> = {},
): CardActionEvent {
  return {
    messageId: "card0",
    chatId: "chat",
    operator: { openId: "owner" },
    action: { tag: "button", value: { op, rev } },
    raw: { action: { form_value: form } },
    ...extra,
  };
}
export function mockHub(t: TestContext, team: Team = makeTeam(2)) {
  const { home, db } = fixture(t, team);
  init(home, team);
  const rpc = new FakeRpc();
  const apps = new Map<string, Bound>(),
    bots = new Map<string, FakeBot>();
  for (const app of team.apps) {
    const bot = new FakeBot();
    bot.appId = app.id;
    apps.set(app.id, { app, bot, owner: "owner" });
    bots.set(app.id, bot);
  }
  const hub = new Hub(home, team, db, rpc, apps, undefined, 2);
  t.after(() => hub.stop());
  const app = team.apps[0].id;
  const bot = bots.get(app)!;
  const send = (text: string, extra?: Partial<NormalizedMessage>) => hub.receive(app, message(text, extra));
  const act = (op: string, rev = 0, form?: object, extra?: Partial<CardActionEvent>) =>
    hub.card(app, event(op, rev, form, extra));
  const card = (id = "card0") => JSON.stringify(bot.cards.get(id)?.card);
  return { hub, home, db, apps, bots, team, app, bot, rpc, send, act, card };
}
