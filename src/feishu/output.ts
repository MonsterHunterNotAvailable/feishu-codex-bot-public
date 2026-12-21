import { randomUUID } from "node:crypto";
import type { Notification } from "../codex/rpc.ts";
import { renderCard, type Port, type CardView } from "./bot.ts";
import { cardMarkdown, answerText } from "./markdown.ts";

export const steps: Record<string, string> = {
  reasoning: "正在分析",
  commandExecution: "正在运行命令",
  fileChange: "正在修改文件",
  mcpToolCall: "正在使用工具",
  dynamicToolCall: "正在使用工具",
  webSearch: "正在查找资料",
  contextCompaction: "正在压缩上下文",
  imageView: "正在查看图片",
  sleep: "等待执行结果",
  collabAgentToolCall: "正在协作",
};
export class Output {
  readonly id = randomUUID();
  private start = Date.now();
  private timer?: NodeJS.Timeout;
  private active = false;
  private chain = Promise.resolve();
  private reactions: Promise<(() => Promise<void>) | undefined>[] = [];
  private state: CardView["state"] = "running";
  private lastError = "";
  private step = "正在处理";
  private messages = new Map<string, string>();
  private progress = new Set<string>();
  private done = false;
  private lastFlush = 0;
  private stopped = false;
  private fallback = false;
  private literal = false;
  constructor(
    private bot: Port,
    readonly chat: string,
    private role: string,
    public cardId?: string,
    private saveCard?: (id: string) => void,
    private track?: (message: string, reaction?: string) => void,
  ) {}
  dispose() {
    clearInterval(this.timer);
  }
  show(message?: string, literal = false) {
    if (message)
      this.reactions.push(
        this.bot
          .typing(message)
          .then((remove) => {
            this.track?.(message, remove.reaction);
            return async () => {
              await remove();
              this.track?.(message);
            };
          })
          .catch(() => undefined),
      );
    this.literal ||= literal;
    if (this.active) return;
    this.active = true;
    this.messages.clear();
    this.timer = setInterval(() => {
      if (Date.now() - this.start >= 2000 && Date.now() - this.lastFlush >= 5000) this.flush();
    }, 1000);
    this.timer.unref();
  }
  get text() {
    return [...this.messages.values()].join("\n\n");
  }
  get activity() {
    return this.step;
  }
  get visible() {
    return this.active;
  }
  stop() {
    this.stopped = true;
    this.step = "正在停止";
    if (this.cardId) this.flush();
  }
  onEvent({ method, params: p }: Notification) {
    const item = p.item;
    if (method === "item/started") {
      if (item.phase === "commentary") this.progress.add(item.id);
      if (steps[item.type]) this.step = steps[item.type];
    }
    if (method === "item/agentMessage/delta" && !this.progress.has(p.itemId)) {
      this.messages.set(p.itemId, (this.messages.get(p.itemId) ?? "") + p.delta);
      this.step = "正在回复";
    }
    if (method === "item/completed" && item.type === "agentMessage") {
      if (item.phase === "commentary" || this.progress.has(item.id)) {
        this.messages.delete(item.id);
        this.step = item.text?.slice(0, 180) || "正在处理";
      } else if (item.text) this.messages.set(item.id, item.text);
    }
    if (method === "turn/completed") {
      if (p.turn.status === "failed") this.lastError = "本轮未完成，请检查模型连接或额度。";
      if (p.turn.status === "interrupted") this.stopped = true;
    }
    if (method === "error" && p.willRetry) this.step = "连接中断，正在重试";
    if (this.active && Date.now() - this.start >= 2000 && Date.now() - this.lastFlush >= 1000) this.flush();
  }
  private view() {
    const secs = Math.floor((Date.now() - this.start) / 1000);
    const clean = answerText(this.text, this.literal, !this.done);
    const answer = this.lastError || clean || (this.done ? (this.stopped ? "已停止。" : "已处理。") : "");
    const text = Buffer.byteLength(answer) > 23000 ? "答案较长，已分段发送。" : answer;
    return renderCard({
      role: this.role,
      runId: this.id,
      state: this.state,
      stopping: this.stopped,
      text: cardMarkdown(text),
      step: `${this.step} · ${secs} 秒`,
      footer: "",
    });
  }
  flush() {
    if (!this.active || this.fallback) return;
    this.lastFlush = Date.now();
    this.chain = this.chain
      .then(async () => {
        if (this.fallback) return;
        const card = this.view();
        if (!this.cardId) {
          if (this.done) return;
          this.cardId = await this.bot.sendCard(this.chat, card);
          this.saveCard?.(this.cardId);
        } else await this.bot.updateCard(this.cardId, card);
      })
      .catch(() => {
        if (!this.cardId || this.done) this.fallback = true;
      });
  }
  async finish(error?: string, answer?: string) {
    if (this.done) return;
    clearInterval(this.timer);
    this.done = true;
    if (error) this.lastError = error;
    if (answer) {
      this.messages.clear();
      this.messages.set("result", answer);
    }
    this.state = this.stopped ? "cancelled" : this.lastError ? "failed" : "done";
    try {
      if (!this.active) return;
      const result =
        this.lastError || answerText(this.text, this.literal) || (this.stopped ? "已停止。" : "已处理。");
      this.flush();
      await this.chain;
      if (!this.cardId || this.fallback || Buffer.byteLength(result) > 23000) {
        const chars = Array.from(result);
        for (let i = 0; i < chars.length; i += 4000)
          await this.bot.sendText(this.chat, chars.slice(i, i + 4000).join(""));
      }
    } finally {
      await Promise.all(
        this.reactions.map(async (promise) => {
          const remove = await promise;
          if (remove) await remove().catch(() => {});
        }),
      );
    }
  }
}
