import { randomUUID } from "node:crypto";
import type { Notification } from "../codex/rpc.ts";
import { renderCard, type Port, type CardView } from "./bot.ts";
import { cardMarkdown, answerText } from "./markdown.ts";

const fitsCard = (text: string) => Buffer.byteLength(JSON.stringify(text)) <= 23000;
function cardError(stage: string, error: unknown) {
  const e = error as { code?: unknown; response?: { data?: { code?: unknown; msg?: string } } };
  const code = e?.response?.data?.code ?? e?.code;
  const detail = /ErrCode:\s*(\d+)/.exec(e?.response?.data?.msg ?? "")?.[1];
  console.warn("卡片" + stage + "失败", typeof code === "number" ? code : "unknown", detail ?? "");
}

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

function duration(seconds: number) {
  if (seconds < 60) return seconds + " 秒";
  const rest = seconds % 60;
  return Math.floor(seconds / 60) + " 分" + (rest ? " " + rest + " 秒" : "钟");
}

// Only fixed labels go on the card. Never echo the command, paths, output or reasoning.
function commandStep(item: { command?: string; commandActions?: { type: string }[] }) {
  const cmd = item.command ?? "";
  if (/\b(?:logs\.sh|journalctl|(?:docker|kubectl) logs)\b/i.test(cmd)) return "正在查日志";
  if (/\bmetrics\.sh\b/i.test(cmd)) return "正在查运行指标";
  if (/\b(?:go test|cargo test|pytest|unittest|node --test|(?:npm|pnpm) (?:run )?test)\b/.test(cmd))
    return "正在跑测试";
  if (/\bboard (?:show|ls|ping)\b/.test(cmd)) return "正在查任务进度";
  if (/\bgit (?:diff|status|show|log)\b/.test(cmd)) return "正在核对代码改动";
  if (
    item.commandActions?.some((a) => ["read", "search", "listFiles"].includes(a.type)) ||
    /\b(?:rg|grep|cat|sed|head|tail|ls|find)\b/.test(cmd)
  )
    return "正在核对文件";
  return steps.commandExecution;
}

export class Output {
  readonly id = randomUUID();
  private start = Date.now();
  private lastEvent = this.start;
  private timer?: NodeJS.Timeout;
  private active = false;
  private chain = Promise.resolve();
  private reactions: Promise<(() => Promise<void>) | undefined>[] = [];
  private state: CardView["state"] = "running";
  private lastError = "";
  private step = "正在处理";
  private messages = new Map<string, string>();
  private commentaryIds = new Set<string>();
  private progress = "";
  private done = false;
  private lastFlush = 0;
  private stopped = false;
  private preview: "markdown" | "plain" | "off" = "markdown";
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
  private get action() {
    const quiet = Math.floor((Date.now() - this.lastEvent) / 1000);
    if (this.stopped) return "正在停止";
    return quiet >= 90 ? `已有 ${duration(quiet)}没有新进展。上次状态为${this.step}` : this.step;
  }
  private get elapsed() {
    return "已用 " + duration(Math.floor((Date.now() - this.start) / 1000));
  }
  get activity() {
    return this.action + " · " + this.elapsed;
  }
  get visible() {
    return this.active;
  }
  stop() {
    this.stopped = true;
    if (this.cardId) this.flush();
  }
  onEvent({ method, params: p }: Notification) {
    if (method.startsWith("item/") || method === "turn/started") this.lastEvent = Date.now();
    const item = p.item;
    let freshText = false;
    if (method === "item/started") {
      if (item.phase === "commentary") this.commentaryIds.add(item.id);
      if (item.type === "commandExecution") this.step = commandStep(item);
      else if (steps[item.type]) this.step = steps[item.type];
    }
    if (method === "item/agentMessage/delta" && !this.commentaryIds.has(p.itemId)) {
      this.messages.set(p.itemId, (this.messages.get(p.itemId) ?? "") + p.delta);
      this.step = "正在回复";
      freshText = true;
    }
    if (method === "item/completed" && item.type === "agentMessage") {
      if (item.phase === "commentary" || this.commentaryIds.has(item.id)) {
        this.messages.delete(item.id);
        const note = answerText(item.text ?? "").replace(/\s+/g, " ").trim();
        const chars = Array.from(note);
        if (note) this.progress = chars.length > 140 ? chars.slice(0, 139).join("") + "…" : note;
      } else if (item.text) {
        this.messages.set(item.id, item.text);
        this.step = "正在回复";
      }
      freshText = true;
    }
    if (
      method === "item/completed" &&
      ["commandExecution", "mcpToolCall", "dynamicToolCall", "webSearch", "fileChange"].includes(item.type)
    )
      this.step = "正在分析结果";
    if (method === "turn/completed") {
      if (p.turn.status === "failed") this.lastError = "本轮未完成，请检查模型连接或额度。";
      if (p.turn.status === "interrupted") this.stopped = true;
    }
    if (method === "error" && p.willRetry) this.step = "连接中断，正在重试";
    const now = Date.now();
    if (this.active && now - this.start >= 2000 && now - this.lastFlush >= (freshText ? 1000 : 5000))
      this.flush();
  }
  private view(text: string, plain = false) {
    // Keep the latest complete public update visible while tools and status change below it.
    const waiting = this.state === "running" && !text.trim();
    const note = !this.stopped && this.progress;
    return renderCard({
      role: this.role,
      runId: this.id,
      state: this.state,
      stopping: this.stopped,
      text: waiting ? note || this.action : text,
      plain: waiting || plain,
      step: waiting && !note ? this.elapsed : this.activity,
      footer: "",
    });
  }
  flush() {
    if (!this.active || this.done || this.preview === "off") return;
    this.lastFlush = Date.now();
    this.chain = this.chain
      .then(async () => {
        if (this.done || this.preview === "off") return;
        const plain = this.preview === "plain";
        const answer = answerText(this.text, this.literal, true);
        const text = plain ? answer : cardMarkdown(answer);
        const card = this.view(fitsCard(text) ? text : "正在整理长回复…", plain);
        if (!this.cardId) {
          this.cardId = await this.bot.sendCard(this.chat, card);
          this.saveCard?.(this.cardId);
        } else await this.bot.updateCard(this.cardId, card);
      })
      .catch((error) => {
        // 已发送的卡片可继续显示进度。创建结果不明时避免再创建一张。
        this.preview = this.cardId ? "plain" : "off";
        cardError("进度更新", error);
      });
  }
  private async finalizeCard(result: string) {
    if (!this.cardId) return false;
    const md = cardMarkdown(result);
    for (const plain of [false, true]) {
      const text = plain ? result : md;
      if (!fitsCard(text)) continue;
      try {
        await this.bot.updateCard(this.cardId, this.view(text, plain));
        return true;
      } catch (error) {
        cardError(plain ? "纯文本更新" : "正文更新", error);
      }
    }
    // 正文只能另发时，先清掉旧卡上的局部答案、进行中和停止按钮。
    await this.bot
      .updateCard(this.cardId, this.view("完整回复见下方文字。", true))
      .catch((error) => cardError("状态更新", error));
    return false;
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
      // 等在途进度请求退出，即使进度更新失败也要单独收尾。
      await this.chain;
      if (!(await this.finalizeCard(result))) {
        const chars = Array.from(result);
        for (let i = 0; i < chars.length; i += 4000)
          await this.bot.sendText(this.chat, chars.slice(i, i + 4000).join(""));
      }
      if (this.state === "done") return result;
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
