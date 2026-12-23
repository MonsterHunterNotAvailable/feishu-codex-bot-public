import { effective, type Catalog, type Snapshot } from "../codex/settings.ts";
import type { Role, Proposal } from "../config.ts";
import { sessionText } from "../codex/sessions.ts";
import { localTime } from "../scheduler/timers.ts";
import { stageText, stateText, type Store, type Task } from "../tasks/store.ts";

export const plain = (content: string) => ({ tag: "plain_text", content });
export const md = (content: string) => ({ tag: "markdown", content });
export const card = (title: string, elements: object[], template = "blue") => ({
  schema: "2.0",
  config: { update_multi: true, enable_forward: false },
  header: { template, title: plain(title) },
  body: { elements },
});
const action = (op: string, rev: number) => [{ type: "callback", value: { op, rev } }];
const button = (label: string, op: string, rev: number, kind = "default", confirm?: string) => ({
  tag: "button",
  text: plain(label),
  type: kind,
  width: "fill",
  behaviors: action(op, rev),
  ...(confirm ? { confirm: { title: plain(label + "？"), text: plain(confirm) } } : {}),
});
const cols = (...elements: object[]) => ({
  tag: "column_set",
  flex_mode: "none",
  horizontal_spacing: "8px",
  columns: elements.map((e) => ({ tag: "column", width: "weighted", weight: 1, elements: [e] })),
});
const option = (value: string, label = value) => ({ value, text: plain(label) });
const select = (name: string, options: object[]) => ({
  tag: "select_static",
  name,
  width: "fill",
  initial_index: 1,
  required: false,
  options: [option("keep", "保持各自设置"), option("inherit", "跟随 Codex 默认值"), ...options],
});
const speed = (id: string) =>
  (({ priority: "快速", default: "标准", ultrafast: "极速" }) as Record<string, string>)[id] ?? id;
const intensity = (id: string) =>
  (
    ({
      minimal: "最低",
      low: "低",
      medium: "中",
      high: "高",
      xhigh: "极高",
      max: "最大",
      ultra: "超高",
      persistent: "持续",
    }) as Record<string, string>
  )[id] ?? id;
const home = (rev: number) => button("返回面板", "home", rev);
const hr = { tag: "hr" };
export function resultCard(title: string, body: string, rev: number, error = false) {
  return card(title, [md(body.slice(0, 5000)), home(rev)], error ? "orange" : "green");
}
export function settingsSummary(c: Catalog, s: Snapshot, id: string) {
  const current = effective(c, s.byRole[id]);
  return `${current.model} · ${current.effort ?? "默认"} · ${speed(current.speed)}`;
}
function paging(n: number, page: number, size: number, op: string, rev: number) {
  const pages = Math.ceil(n / size);
  if (pages <= 1) return [];
  const nav = [];
  if (page > 0) nav.push(button("上一页", op + ":" + (page - 1), rev));
  nav.push(md(`${page + 1} / ${pages}`));
  if (page + 1 < pages) nav.push(button("下一页", op + ":" + (page + 1), rev));
  return [cols(...nav)];
}
export function settingsCard(
  roles: Role[],
  role: Role,
  c: Catalog,
  s: Snapshot,
  state: string,
  rev = 0,
  page = 0,
) {
  const models = c.models;
  const efforts = [
    ...new Set(models.flatMap((m) => m.supportedReasoningEfforts.map((e) => e.reasoningEffort))),
  ];
  const speeds = [...new Set(["default", ...models.flatMap((m) => m.serviceTiers.map((t) => t.id))])];
  const slice = roles.slice(page * 24, page * 24 + 24);
  return card("Codex · " + role.name, [
    md(`**${settingsSummary(c, s, role.id)}**\n${state}`),
    cols(
      button("切换角色", "roles", rev, "primary"),
      button("任务看板", "tasks", rev),
      button("待确认", "pending", rev),
    ),
    cols(
      button("会话状态", "status", rev),
      button("上下文", "context", rev),
      button("订阅额度", "usage", rev),
    ),
    cols(
      button("压缩", "compact", rev),
      button("停止", "stop", rev, "default", "仅停止当前角色在本聊天的生成，已执行的操作不会撤销。"),
      button("清空", "clear", rev, "danger", "下一条消息开始新上下文，历史、文件和其他角色不变。"),
    ),
    hr,
    md("**批量设置**　选择一个或多个角色"),
    ...paging(roles.length, page, 24, "settings", rev),
    {
      tag: "form",
      name: "codex_settings",
      elements: [
        {
          tag: "multi_select_static",
          name: "targets",
          width: "fill",
          required: true,
          selected_values: slice.some((r) => r.id === role.id) ? [role.id] : [],
          placeholder: plain("选择角色"),
          behaviors: action("targets", rev),
          options: [
            option("all", `全部 ${roles.length} 个角色`),
            ...slice.map((r) => option(r.id, `${r.name} · ${r.id}`)),
          ],
        },
        md("**模型**"),
        select(
          "model",
          models.map((m) => option(m.model)),
        ),
        md("**推理强度**"),
        select(
          "effort",
          efforts.map((e) => option(e, intensity(e) + " · " + e)),
        ),
        md("**速度**"),
        select(
          "speed",
          speeds.map((v) => option(v, speed(v))),
        ),
        md("下轮生效。加速可能消耗更多额度。翻页会清除未提交的选择。"),
        { ...button("应用设置", "apply", rev, "primary"), name: "apply_" + rev, form_action_type: "submit" },
      ],
    },
    cols(
      button("设置总览", "overview", rev),
      button("循环任务", "timers", rev),
      button("命令帮助", "help", rev),
    ),
  ]);
}
const short = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + "…" : s);
export function roleCard(roles: Role[], role: Role, rev = 0, page = 0) {
  const local = roles.filter((r) => r.app === role.app);
  return card("团队 · " + roles.length + " 个角色", [
    md(`当前为 **${role.name}**。切换角色后各自独立对话。`),
    ...local
      .slice(page * 6, page * 6 + 6)
      .flatMap((r) => [
        hr,
        cols(
          md(`**${r.name}**\n${r.id}`),
          button(
            r.id === role.id ? "当前角色" : "切换",
            "switch:" + r.id,
            rev,
            r.id === role.id ? "primary" : "default",
          ),
        ),
        md(short(r.instructions, 140) + "\n" + sessionText(r)),
      ]),
    ...paging(local.length, page, 6, "roles", rev),
    ...(local.length !== roles.length ? [md("其他应用的角色可通过 /task 派单。")] : []),
    hr,
    md("**AI 设计角色**　说明需要新增的分工，先看草案再启用。"),
    {
      tag: "form",
      name: "design_roles",
      elements: [
        {
          tag: "input",
          name: "prompt",
          placeholder: plain("例如，增加一名编辑和一名资料员"),
          required: true,
          width: "fill",
        },
        {
          ...button("生成草案", "design", rev, "primary"),
          name: "design_" + rev,
          form_action_type: "submit",
        },
      ],
    },
    home(rev),
  ]);
}
export function proposalCard(draft: Proposal[], rev = 0, page = 0) {
  return card(
    `角色草案 · 新增 ${draft.length} 个`,
    [
      md("启用后绑定当前应用，各自使用独立目录，默认只读。"),
      ...draft
        .slice(page * 4, page * 4 + 4)
        .flatMap((r) => [
          hr,
          md(
            `**${r.name} · ${r.id}**\n${sessionText(r)}\n${short(r.instructions, 900)}\n可派给　${r.delegates?.join("、") || "无"}`,
          ),
        ]),
      ...paging(draft.length, page, 4, "draft", rev),
      cols(button("确认启用", "enable", rev, "primary"), button("放弃", "discard", rev)),
    ],
    "orange",
  );
}
function row(task: Task, rev: number, tz?: string) {
  const due = task.due && task.state === "sleeping" ? localTime(task.due, tz) + " 自动接续" : task.note;
  return {
    tag: "column_set",
    flex_mode: "none",
    columns: [
      {
        tag: "column",
        width: "weighted",
        weight: 4,
        elements: [
          md(
            `**${stateText[task.state]}**　${task.role} · ${stageText[task.stage]}\n${short(task.title, 94)}\n${short(due, 100)}`,
          ),
        ],
      },
      {
        tag: "column",
        width: "weighted",
        weight: 1,
        vertical_align: "center",
        elements: [button("T-" + task.id, "task:" + task.id, rev)],
      },
    ],
  };
}
export function taskCard(db: Store, rev = 0, tab = "tasks", page = 0, id?: number, tz?: string) {
  const open = db.list(),
    waiting = open.filter((t) => t.state === "waiting"),
    paused = open.filter((t) => t.state === "paused");
  if (id) {
    const t = db.get(id);
    const body = [
      md(`**${stateText[t.state]} · ${t.role} · ${stageText[t.stage]}**\n${short(t.title, 1000)}`),
      ...(t.bundledInto ? [button("合包主单 T-" + t.bundledInto, "task:" + t.bundledInto, rev)] : []),
      ...(t.parent ? [button("原单 T-" + t.parent, "task:" + t.parent, rev)] : []),
      ...(t.candidate ? [md("版本 `" + t.candidate.slice(0, 12) + "`")] : []),
      ...(t.prompt
        ? [
            md(
              `${t.prompt.receipt ? "已送达，去 " + t.prompt.role + " 私聊回复。" : "尚未送达，暂不需要你决定。"}\n${short(t.prompt.summary, 1200)}`,
            ),
          ]
        : []),
      ...(t.due && t.state === "sleeping" ? [md(localTime(t.due, tz) + " 自动接续")] : []),
      hr,
      ...db.history(id, 5).map((e) => md(localTime(e.at, tz) + "\n" + short(e.body, 320))),
      cols(button("当前任务", "tasks", rev), button("刷新", "task:" + id, rev)),
      ...(["queued", "sleeping", "running", "paused"].includes(t.state)
        ? [
            button(
              "取消此单",
              "cancel:" + id + ":" + t.version,
              rev,
              "danger",
              "停止后续步骤，已执行的操作无法撤回。",
            ),
          ]
        : []),
    ];
    return card("任务 T-" + id, body);
  }
  const list = tab === "closed" ? db.list("closed") : tab === "pending" ? waiting : open;
  const asleep = tab === "tasks" && open.every((t) => t.state === "sleeping");
  const recent = asleep && open.length < 6 ? db.list("closed").slice(0, Math.min(3, 6 - open.length)) : [];
  const current = Math.max(0, Math.min(page, Math.ceil(list.length / 6) - 1));
  return card("任务看板", [
    cols(
      md(`**${waiting.length}**\n等你决定`),
      md(`**${open.length - waiting.length - paused.length}**\n机器人跟进`),
      md(`**${paused.length}**\n已暂停`),
    ),
    cols(
      ...[
        ["当前任务", "tasks"],
        ["待确认", "pending"],
        ["结单记录", "closed"],
      ].map(([name, op]) => button(name, op, rev, tab === op ? "primary" : "default")),
    ),
    ...(asleep
      ? [
          md(
            open.length
              ? "只剩定时等待，到点自动继续，不影响接新任务。"
              : recent.length
                ? "当前没有未结任务。"
                : "当前没有任务。",
          ),
        ]
      : []),
    ...(!list.length && !asleep
      ? [md(tab === "pending" ? "没有需要你决定的任务。" : "这一页没有任务。")]
      : []),
    ...list.slice(current * 6, current * 6 + 6).flatMap((t) => [hr, row(t, rev, tz)]),
    ...(recent.length ? [hr, md("**最近结单**"), ...recent.map((t) => row(t, rev, tz))] : []),
    ...paging(list.length, current, 6, tab, rev),
    hr,
    cols(home(rev), button("刷新", tab + ":" + current, rev)),
  ]);
}
