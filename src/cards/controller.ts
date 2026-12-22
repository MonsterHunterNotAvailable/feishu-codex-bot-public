import type { CardActionEvent } from "@larksuiteoapi/node-sdk";
import {
  check,
  friendly,
  saveProposal,
  workdir,
  type App,
  type Role,
  type Team,
  type Proposal,
} from "../config.ts";
import type { Rpc } from "../codex/rpc.ts";
import { apply, catalog, limits, snapshot, type Catalog } from "../codex/settings.ts";
import { sessionText } from "../codex/sessions.ts";
import { propose } from "../codex/roles.ts";
import type { Chats } from "../codex/chat.ts";
import type { Port } from "../feishu/bot.ts";
import type { Scheduler } from "../scheduler/index.ts";
import { localTime } from "../scheduler/timers.ts";
import { roleOf } from "../workflows/policy.ts";
import { settingsCard, settingsSummary, taskCard, resultCard, roleCard, proposalCard } from "./index.ts";

export const help = [
  "/codex　控制面板，批量设置角色、模型、强度和速度",
  "/roles　查看或用 AI 创建角色　/role ID　切换当前聊天角色",
  "/task 角色ID 需求　派单　/tasks　全部任务　/tasks pin　固定看板",
  "补充要求，直接回复接单消息即可。也可以发 /note T-1 新要求",
  "/tasks T-1　任务详情　/pending　待确认",
  "/ops 变更要求　交运维拟定方案，私聊确认后再执行",
  "/daily 08:00 分析 {yesterday} 的数据　/every 30 巡检　/timers　查看循环",
  "/watch 30 检查异常　安静巡检，有事才通知",
  "/task 角色ID --session=ephemeral 临时任务　每轮独立",
  "/daily 08:00 --session=persistent 连续观察　跨期接续",
  "/timers stop 编号　停止后续循环　/cancel T-1　取消一张单",
  "/status　会话状态　/context　用量　/usage　订阅额度　/queue　排队",
  "/stop　停止当前生成　/compact　压缩　/clear　新对话",
  "/model、/effort、/speed 后加参数直接调整，auto 恢复默认",
].join("\n");
export type Bound = { app: App; owner: string; bot: Port };
export type Context = Bound & { chat: string; actor: string; role: Role };
export type PanelAction = (ctx: Context, op: string) => Promise<string | undefined>;
type View = {
  ctx: Context;
  id: string;
  rev: number;
  until: number;
  busy: boolean;
  actions: Set<string>;
  screen: string;
  draft?: Proposal[];
  version?: number;
  catalog?: Catalog;
  roles?: string[];
  stamp?: string;
  pin?: boolean;
};
const board = /^(tasks|task|pending|closed)(:|$)/;
function actions(card: object) {
  const ops = new Set<string>();
  JSON.stringify(card, (_k, v) => {
    if (v?.type === "callback" && v.value?.op) ops.add(v.value.op);
    return v;
  });
  return ops;
}
export class Panels {
  private views = new Map<string, View>();
  private team: Team;
  constructor(
    private home: string,
    private scheduler: Scheduler,
    private rpc: Rpc,
    private chats: Chats,
    private external?: PanelAction,
  ) {
    this.team = scheduler.flow.team;
  }
  get db() {
    return this.scheduler.db;
  }
  summaryTimers() {
    return (
      this.db
        .timers()
        .map(
          (t) =>
            `#${t.id} · ${t.role} · ${t.at ?? "每 " + t.everyMinutes + " 分钟"} · ${(t.session ?? this.team.roles.find((r) => r.id === t.role)?.sessions?.timer) === "persistent" ? "跨期接续" : "每期独立"}\n${t.prompt}\n下次 ${localTime(t.next, this.team.timezone)}`,
        )
        .join("\n\n") || "目前没有循环任务。"
    );
  }
  selected(b: Bound, chat: string) {
    const id = this.db.read("selected:" + b.app.id + ":" + chat, b.app.defaultRole);
    const local = this.team.roles.filter((r) => r.app === b.app.id);
    return local.find((r) => r.id === id) ?? local[0];
  }
  switch(ctx: Context, id: string) {
    const role = roleOf(this.team, id);
    check(role.app === ctx.app.id, "该角色绑定了其他应用。可以使用 /task 派单。");
    this.db.write("selected:" + ctx.app.id + ":" + ctx.chat, id);
    ctx.role = role;
    return "已切换到 " + role.name + "。";
  }
  async command(ctx: Context, op: string) {
    const custom = await this.external?.(ctx, op);
    if (custom !== undefined) return custom;
    const { role, chat } = ctx;
    const current = this.chats.status(role, chat);
    switch (op) {
      case "usage":
        return limits(this.rpc, this.team.timezone);
      case "timers":
        return this.summaryTimers();
      case "help":
        return help;
      case "context":
        return current.usage ?? "当前会话还没有上下文用量记录。";
      case "queue":
        return current.state;
      case "clear":
      case "stop":
        return this.chats.stop(role, chat, op === "clear");
      case "compact":
        await this.chats.compact(role, chat);
        return "已开始压缩上下文。";
      case "status":
      case "overview": {
        const c = await catalog(this.rpc, workdir(this.home, role)),
          s = snapshot(this.db);
        const line = (r: Role) => r.name + " · " + settingsSummary(c, s, r.id);
        return op === "status"
          ? line(role) + "\n" + sessionText(role) + "\n" + current.state
          : this.team.roles.map(line).join("\n");
      }
      default:
        return "未知操作，发送 /help 查看命令。";
    }
  }
  private stamp() {
    return this.db.read<number>("board-rev", 0).toString();
  }
  private async render(v: View, screen: string, form?: any) {
    const { ctx, rev } = v;
    const [op, arg, version] = screen.split(":");
    const { role, chat } = ctx;
    const page = Number(arg) || 0;
    v.screen = screen;
    if (this.external && board.test(screen)) {
      const body = await this.external(ctx, screen);
      check(body !== undefined, "请从团队任务入口查看。");
      return resultCard(role.name, body, rev);
    }
    if (board.test(screen)) {
      v.stamp = this.stamp();
      return taskCard(
        this.db,
        rev,
        op,
        op === "task" ? 0 : page,
        op === "task" ? page : undefined,
        this.team.timezone,
      );
    }
    if (op === "roles") return roleCard(this.team.roles, role, rev, page);
    if (op === "switch") return resultCard("角色已切换", this.switch(ctx, arg), rev);
    if (op === "draft" && v.draft) return proposalCard(v.draft, rev, page);
    if (op === "enable" && v.draft) {
      saveProposal(this.home, this.team, ctx.app.id, v.draft);
      v.draft = undefined;
      return roleCard(
        this.team.roles,
        role,
        rev,
        Math.floor((this.team.roles.filter((r) => r.app === role.app).length - 1) / 6),
      );
    }
    if (op === "discard") {
      v.draft = undefined;
      return resultCard("已放弃", "没有更改现有角色。", rev);
    }
    if (op === "home" || op === "settings") {
      ctx.role = this.selected(ctx, chat);
      v.catalog = await catalog(this.rpc, workdir(this.home, ctx.role));
      const s = snapshot(this.db);
      v.version = s.version;
      v.roles = this.team.roles.map((r) => r.id);
      const index = v.roles.indexOf(ctx.role.id);
      return settingsCard(
        this.team.roles,
        ctx.role,
        v.catalog,
        s,
        this.chats.status(ctx.role, chat).state,
        rev,
        op === "home" ? Math.floor(index / 24) : page,
      );
    }
    if (op === "apply" && v.catalog && v.version !== undefined && v.roles) {
      const targets = apply(this.db, v.roles, v.version, v.catalog, form);
      const s = snapshot(this.db);
      const lines = targets.slice(0, 12).map((id) => id + " · " + settingsSummary(v.catalog!, s, id));
      return resultCard(
        "已保存 " + targets.length + " 个角色的设置",
        lines.join("\n") + (targets.length > 12 ? "\n…" : "") + "\n从下一轮起生效。",
        rev,
      );
    }
    if (op === "cancel") {
      check(this.db.get(page).version === Number(version), "这张单已有新进展，请刷新。");
      this.scheduler.cancel(page);
      return resultCard("已取消", "已停止 T-" + page + " 后续步骤。", rev);
    }
    return resultCard(role.name, await this.command(ctx, op), rev);
  }
  private clean() {
    for (const [key, v] of this.views) if (!v.pin && v.until < this.db.now()) this.views.delete(key);
  }
  async show(ctx: Context, screen: string, draft?: Proposal[], pin = false) {
    this.clean();
    const v: View = {
      ctx,
      id: "",
      screen,
      rev: 0,
      until: this.db.now() + 900000,
      busy: false,
      actions: new Set(),
      draft,
      pin,
    };
    const card = await this.render(v, screen);
    v.id = await ctx.bot.sendCard(ctx.chat, card);
    v.actions = actions(card);
    this.views.set(ctx.app.id + ":" + v.id, v);
    if (pin) {
      const old = this.db.read<any>("pin:" + ctx.app.id, null);
      try {
        await ctx.bot.pin(v.id);
      } catch {
        v.pin = false;
        throw new Error("pin failed");
      }
      this.db.write("pin:" + ctx.app.id, { chat: ctx.chat, id: v.id, owner: ctx.owner, actor: ctx.actor });
      if (old && old.id !== v.id) {
        this.views.delete(ctx.app.id + ":" + old.id);
        await ctx.bot.unpin(old.id).catch(() => {});
      }
    }
  }
  async restore(b: Bound) {
    const p = this.db.read<any>("pin:" + b.app.id, null);
    if (!p || p.owner !== b.owner) return;
    const ctx = { ...b, chat: p.chat, actor: p.actor, role: this.selected(b, p.chat) };
    const v: View = {
      ctx,
      id: p.id,
      screen: "tasks",
      rev: 0,
      until: 0,
      busy: false,
      pin: true,
      actions: new Set(),
    };
    this.views.set(b.app.id + ":" + v.id, v);
    await this.update(v, "tasks");
  }
  private async update(v: View, screen: string, form?: any) {
    v.busy = true;
    const next = { ...v, rev: v.rev + 1, ctx: { ...v.ctx } };
    try {
      let card;
      try {
        if (screen === "design") {
          await v.ctx.bot.updateCard(v.id, resultCard("正在设计角色", "生成后会请你核对草案。", next.rev));
          next.draft = await propose(this.rpc, this.home, this.team, v.ctx.app.id, form?.prompt ?? "");
          screen = "draft";
        }
        card = await this.render(next, screen, form);
      } catch (e) {
        next.screen = "error";
        card = resultCard("操作提示", friendly(e), next.rev, true);
      }
      next.actions = actions(card);
      await v.ctx.bot.updateCard(v.id, card);
      Object.assign(v, next);
    } catch {
      v.actions.clear();
      await v.ctx.bot.sendText(v.ctx.chat, "卡片更新失败，请重新打开对应面板查看最新状态。").catch(() => {});
    } finally {
      v.busy = false;
    }
  }
  async handle(b: Bound, e: CardActionEvent) {
    if (e.action?.tag !== "button") return;
    this.clean();
    const v = this.views.get(b.app.id + ":" + e.messageId);
    if (
      !v ||
      v.busy ||
      e.chatId !== v.ctx.chat ||
      !e.operator.openId ||
      e.operator.openId !== v.ctx.actor ||
      v.ctx.owner !== b.owner
    )
      return;
    const value = e.action.value as any;
    const name = e.action.name;
    const formOp = ["apply", "design"].find((op) => name === op + "_" + v.rev);
    const op = formOp ?? value?.op;
    if (!v.actions.has(op) || (!formOp && value?.rev !== v.rev)) return;
    if (["stop", "clear", "compact"].includes(op) && this.selected(b, e.chatId).id !== v.ctx.role.id) {
      await b.bot.sendText(e.chatId, "当前角色已变化，请重新打开 /codex。");
      return;
    }
    if (v.pin && op === "home") {
      await this.show({ ...v.ctx, role: this.selected(b, e.chatId) }, "home");
      return;
    }
    const raw = e.raw as any;
    await this.update(v, op, raw?.action?.form_value ?? raw?.event?.action?.form_value);
  }
  refresh() {
    this.clean();
    const stamp = this.stamp();
    for (const v of this.views.values())
      if (!v.busy && board.test(v.screen) && v.stamp !== stamp && v.actions.size)
        void this.update(v, v.screen);
  }
}
