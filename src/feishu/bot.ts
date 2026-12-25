// 飞书接入：一个机器人一个应用、一条长连接；发消息、更新卡片、读群消息。
import { check } from "../config.ts";
import * as lark from "@larksuiteoapi/node-sdk";
import { noticeTicket } from "./questions.ts";

/** 消息里要交给 agent 的附件。 */
export type Attachment = { messageId: string; type: "image" | "audio" | "file"; key: string; name?: string };
type RoleOfApp = (appId: string) => string | undefined;

export function attachments(messageId: string, resources: lark.NormalizedMessage["resources"]): Attachment[] {
  return resources.flatMap((r) =>
    r.type === "image" || r.type === "audio" || r.type === "file"
      ? [{ messageId, type: r.type, key: r.fileKey, name: r.fileName }]
      : [],
  );
}

export class Bot {
  readonly channel: lark.LarkChannel;

  constructor(
    readonly appId: string,
    appSecret: string,
  ) {
    this.channel = lark.createLarkChannel({
      appId,
      appSecret,
      includeRawEvent: true, // 要用原始事件里的 sender_type 识别机器人发的消息
      logger: { error() {}, warn() {}, info() {}, debug() {}, trace() {} },
      // 交由应用路由按每个群聊策略与发送者授权判定。
      policy: { requireMention: false, respondToMentionAll: true },
    });
  }

  async owner(type: "open_id" | "union_id" = "open_id") {
    const { data } = await this.channel.rawClient.application.application.get({
      path: { app_id: this.appId },
      params: { lang: "zh_cn", user_id_type: type },
    });
    const id = data?.app?.owner?.owner_id;
    check(
      id?.startsWith(type === "open_id" ? "ou_" : "on_"),
      "无法确定应用所有者，请在 team.json 指定 owner。",
    );
    return id!;
  }
  async notify(owner: string, text: string, uuid: string) {
    const res = await this.channel.rawClient.im.v1.message.create({
      params: { receive_id_type: owner.startsWith("on_") ? "union_id" : "open_id" },
      data: { receive_id: owner, msg_type: "text", content: JSON.stringify({ text }), uuid },
    });
    const id = res.data?.message_id;
    check(res.code === 0 && id, "私聊通知未送达。");
    return id;
  }
  async pin(id: string) {
    const r = await this.channel.rawClient.im.pin.create({ data: { message_id: id } });
    check(r.code === 0 && r.data?.pin?.message_id === id, "无法固定看板，请检查 Pin 权限。");
  }
  async unpin(id: string) {
    await this.channel.rawClient.im.pin.delete({ path: { message_id: id } });
  }
  async typing(id: string) {
    const reaction = await this.channel.addReaction(id, "Typing");
    return Object.assign(() => this.channel.removeReaction(id, reaction), { reaction });
  }
  async removeTyping(id: string, reaction: string) {
    await this.channel.removeReaction(id, reaction);
  }
  /** 机器人在飞书里的名字，连接成功后才有。 */
  get botName(): string | undefined {
    return this.channel.botIdentity?.name;
  }

  async sendCard(chatId: string, card: object): Promise<string> {
    return (await this.channel.send(chatId, { card })).messageId;
  }

  async updateCard(messageId: string, card: object): Promise<void> {
    const r = await this.channel.rawClient.im.v1.message.patch({
      path: { message_id: messageId },
      data: { content: JSON.stringify(card) },
    });
    if (r.code !== 0) throw Object.assign(new Error("更新卡片失败"), { code: r.code });
  }

  async sendText(chatId: string, text: string): Promise<string> {
    return (await this.channel.send(chatId, { text })).messageId;
  }

  /** 发一个文件到会话里。 */
  async sendFile(chatId: string, data: Buffer, fileName: string): Promise<string> {
    return (await this.channel.send(chatId, { file: { source: data, fileName } })).messageId;
  }

  /** 下载消息里的图片（type image），或语音、文件（type file）。 */
  async download(
    messageId: string,
    fileKey: string,
    type: "image" | "file",
  ): Promise<{ data: Buffer; mimeType: string }> {
    const res = await this.channel.rawClient.im.v1.messageResource.get({
      params: { type },
      path: { message_id: messageId, file_key: fileKey },
    });
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const c of res.getReadableStream()) {
      size += c.length;
      check(size <= 30 * 1024 * 1024, "附件超过 30 MB，请先压缩。");
      chunks.push(c);
    }
    return { data: Buffer.concat(chunks), mimeType: String(res.headers["content-type"]) };
  }

  /** 从新到旧。 */
  private async recent(chatId: string, pageSize = 50): Promise<any[]> {
    const res = await this.channel.rawClient.im.v1.message.list({
      params: {
        container_id_type: "chat",
        container_id: chatId,
        sort_type: "ByCreateTimeDesc",
        page_size: pageSize,
        card_msg_content_type: "user_card_content",
      },
    });
    return res.data?.items ?? [];
  }

  async previousTicket(msg: lark.NormalizedMessage) {
    const items = await this.recent(msg.chatId, 8);
    const event = items.findIndex((m) => m.message_id === msg.messageId);
    const at = Number(msg.createTime);
    const previous = items.find(
      (m, i) =>
        !m.deleted &&
        m.msg_type !== "system" &&
        (event >= 0 ? i > event : Number(m.create_time) < (at < 1e11 ? at * 1000 : at)),
    );
    if (previous?.sender?.sender_type !== "app" || previous.sender.id !== this.appId) return;
    const { line } = await convert(previous, () => "本助手", this.channel.botIdentity!);
    return noticeTicket(line);
  }

  /** 群里最近 50 条消息里 @ 过的人和机器人：名字和这个应用看到的 open_id。 */
  async mentioned(chatId: string): Promise<{ id: string; name: string }[]> {
    return (await this.recent(chatId)).flatMap((m) =>
      (m.mentions ?? []).map((x: any) => ({ id: x.id, name: x.name })),
    );
  }

  /**
   * D5：after 之后到现在的群消息（不含 after；after 为空就取到头，最多看 50 条），
   * 按时间正序，每条一行 “[发送者] 内容”；newest 是现在最新的一条。
   * exclude 是这次的触发消息（已经单独发给 agent）和这次的卡片；系统消息（建群、进群）不放。
   * 这些消息里的附件也一并返回。
   */
  async history(
    chatId: string,
    after: string | undefined,
    exclude: Set<string>,
    roleOfApp: RoleOfApp,
  ): Promise<{ lines: string[]; media: Attachment[]; newest?: string }> {
    const lines: string[] = [];
    const media: Attachment[] = [];
    const items = await this.recent(chatId);
    for (const m of items) {
      if (m.message_id === after) break;
      if (!m.message_id || exclude.has(m.message_id) || m.deleted || m.msg_type === "system") continue;
      const c = await convert(m, roleOfApp, this.channel.botIdentity!);
      lines.push(c.line);
      media.unshift(...c.media);
    }
    return { lines: lines.reverse(), media, newest: items[0]?.message_id };
  }

  /** 人回复的那条消息。 */
  async message(messageId: string, roleOfApp: RoleOfApp): Promise<{ line: string; media: Attachment[] }> {
    const res = await this.channel.rawClient.im.v1.message.get({
      path: { message_id: messageId },
      params: { card_msg_content_type: "user_card_content" },
    });
    return convert(res.data!.items![0], roleOfApp, this.channel.botIdentity!);
  }
}

/**
 * 把 im.v1.message.list / get 返回的一条消息转成一行 “[发送者] 内容” 和它的附件。
 * 卡片用自己的文字收集；其他类型交给 SDK 的 normalize，占位格式和收消息时一样。
 */
async function convert(
  m: any,
  roleOfApp: RoleOfApp,
  botIdentity: lark.BotIdentity,
): Promise<{ line: string; media: Attachment[] }> {
  const fromApp = m.sender?.sender_type === "app";
  const who = fromApp ? (roleOfApp(m.sender?.id ?? "") ?? "机器人") : "人";
  if (m.msg_type === "interactive") return { line: `[${who}] ${cardText(m.body?.content ?? "")}`, media: [] };
  const n = await lark.normalize(
    {
      sender: { sender_id: { open_id: m.sender?.id } },
      message: {
        message_id: m.message_id,
        chat_id: m.chat_id,
        message_type: m.msg_type,
        content: m.body?.content ?? "",
        mentions: (m.mentions ?? []).map((x: any) => ({ key: x.key, name: x.name, id: { open_id: x.id } })),
      },
    } as any,
    { botIdentity, stripBotMentions: false },
  );
  return { line: `[${who}] ${n.content}`, media: attachments(m.message_id, n.resources) };
}

/** 卡片转成纯文本：收集其中的文字。 */
function cardText(content: string): string {
  let c: any;
  try {
    c = JSON.parse(content);
  } catch {
    return content;
  }
  const out: string[] = [];
  const collect = (v: unknown) => {
    if (Array.isArray(v)) v.forEach(collect);
    else if (v && typeof v === "object")
      for (const [k, x] of Object.entries(v)) {
        if ((k === "text" || k === "content") && typeof x === "string") out.push(x);
        else collect(x);
      }
  };
  // 2.0 卡片的标题可能排在正文前。追问按正文开头的单号关联。
  collect(c?.body?.elements ?? c);
  return out.join(" ") || "[卡片]";
}

// ---------- 卡片 ----------

export type CardView = {
  role: string;
  state: "running" | "done" | "failed" | "cancelled";
  stopping: boolean;
  text: string;
  plain?: boolean;
  step: string;
  footer: string;
  runId: string;
};

const STATE_LABEL = { running: "进行中", done: "已回复", failed: "失败", cancelled: "已停止" };
const STATE_COLOR = { running: "blue", done: "grey", failed: "red", cancelled: "grey" };
export function renderCard(v: CardView): object {
  const content = v.text || "…";
  const elements: object[] = [
    v.plain ? { tag: "div", text: { tag: "plain_text", content } } : { tag: "markdown", content },
  ];
  const live = v.state === "running";

  const note = live ? (v.stopping ? "正在停止…" : v.step) : v.footer;
  if (note) elements.push({ tag: "div", text: { tag: "plain_text", content: note, text_size: "notation" } });

  if (live && !v.stopping)
    elements.push({
      tag: "button",
      text: { tag: "plain_text", content: "停止" },
      type: "danger",
      behaviors: [{ type: "callback", value: { run: v.runId, act: "stop" } }],
    });

  return {
    schema: "2.0",
    config: { update_multi: true, enable_forward: false },
    header: {
      template: STATE_COLOR[v.state],
      title: { tag: "plain_text", content: `${v.role} · ${STATE_LABEL[v.state]}` },
    },
    body: { elements },
  };
}

export type Port = Partial<Pick<Bot, "previousTicket">> &
  Pick<
    Bot,
    | "appId"
    | "botName"
    | "sendCard"
    | "updateCard"
    | "sendText"
    | "sendFile"
    | "download"
    | "mentioned"
    | "history"
    | "message"
    | "notify"
    | "typing"
    | "removeTyping"
    | "pin"
    | "unpin"
  >;
