import type { Role, Team } from "../config.ts";
import { check } from "../config.ts";
import { objectSchema, stringField, parseAnswer } from "../codex/turn.ts";
import type { Task, Approval } from "../tasks/store.ts";
export type Finding = {
  key: string;
  severity: "P0" | "P1" | "P2" | "P3";
  evidence: string;
  description: string;
};
export type Result = {
  outcome: "done" | "problem" | "wait" | "question" | "plan" | "handoff";
  to?: string;
  summary: string;
  issue?: string;
  wake?: string;
  artifact?: string;
  findings?: Finding[];
};
const enumeration = (...values: string[]) => ({ type: "string", enum: values });
export const resultSchema = objectSchema({
  outcome: enumeration("done", "problem", "wait", "question", "plan", "handoff"),
  summary: stringField,
  to: stringField,
  issue: stringField,
  wake: stringField,
  artifact: stringField,
  findings: {
    type: "array",
    items: objectSchema({
      key: stringField,
      severity: enumeration("P0", "P1", "P2", "P3"),
      evidence: stringField,
      description: stringField,
    }),
  },
});
export function resultOf(text: string): Result {
  const result = parseAnswer(text);
  check(
    ["done", "problem", "wait", "question", "plan", "handoff"].includes(result?.outcome) &&
      typeof result.summary === "string" &&
      result.summary.trim(),
    "任务缺少明确结论。",
  );
  return result;
}
export function roleOf(team: Team, id: string) {
  const r = team.roles.find((x) => x.id === id);
  check(r, "找不到角色，发送 /roles 查看列表。");
  return r;
}
export function policyFor(team: Team, t: Task) {
  const r = roleOf(team, t.role);
  const role: Role =
    t.stage === "review" || (r.operations && t.stage !== "operate") ? { ...r, sandbox: "read-only" } : r;
  const prior = t.reviewed ?? t.base;
  const instructions = [
    `任务 T-${t.id}。${t.title}`,
    t.feedback && "追加要求与上轮反馈\n" + t.feedback,
    t.note && "当前进展\n" + t.note,
    t.attempt && t.issues && "复用同一问题的 key。已有问题 " + Object.keys(t.issues).join("、"),
    "仅处理明确需求与已证实的问题。完成时 outcome=done，summary 写结论和验证。空字段用空字符串或空数组。每次只做当前阶段。",
    "未解决的同一问题用 problem 和稳定的 issue 标识，说明尝试和建议。需要补充信息用 question。需要等待用 wait，wake 填带时区的 ISO 时间。不要自行等待或创建计划。",
    t.stage === "work" &&
      "用户需要具体文稿、答案或报告时，在 artifact 中给出完整可直接使用的正文。交接和最终结单都会把 summary 与 artifact 交给接收者。不要只写已完成或已校对。",
    t.stage === "work" &&
      !r.operations &&
      r.delegates?.length &&
      "当明确要求协作、当前阶段已完成、还有指定的下一位时，返回 outcome=handoff，to 填下一角色 ID，summary 写清已完成的工作、产出和下一步具体要求。可选对象 " +
        r.delegates.map((id) => id + " " + roleOf(team, id).name).join("、") +
        "。无需转交就完成本单。",
    t.stage === "develop" &&
      "只在当前任务工作树开发并测试，报告测试依据。不要自行合并、推送、出包、部署或切换分支。验证完成后调度器会提交。",
    t.stage === "review" &&
      `只读审查。${t.reviewed ? "仅复审上次候选之后的修改和直接影响" : "首次全审本单改动"}。执行 git diff ${prior}..${t.candidate} 。审查完成 outcome=done。findings 仅列有直接证据的问题（稳定的 key、severity、evidence、description）。P0/P1 严重问题阻塞，P2/P3 独立跟进。忽略纯假设。`,
    t.stage === "package" &&
      `用户已确认出包，按项目规则仅构建并核验版本 ${t.candidate}，artifact 给出产物位置、版本与校验值。不得上线。`,
    r.operations &&
      t.stage !== "operate" &&
      "仅可读检查。需要变更时返回 plan，summary 必须写明对象、操作、影响、验收与回退。不要执行变更。",
    t.stage === "operate" &&
      `仅执行已获本单确认的操作。${t.actionPlan}\n核验结果，发生异常或实际版本不一致就停止，禁止重放。`,
    t.quiet && "安静巡检无需打扰时 summary 仅写 NO_ALERT。",
  ].filter(Boolean);
  return { role, text: instructions.join("\n") };
}
export function decision(text: string) {
  const v = text
    .normalize("NFKC")
    .toLowerCase()
    .trim()
    .replace(/[。.!！,，~～\s]+$/u, "")
    .replace(/\s+/gu, "");
  if (/^(取消|算了|不要|不行|否|不同意|拒绝|no)$/.test(v)) return "no";
  if (
    /^(ok|okay|yes|y|确认|确定|好|好的|好滴|嗯|嗯嗯|对|对的|可以|同意|行|没问题|批准|是|是的|开始|执行|继续|👍)(啊|吧|啦|呀|了|的|嘛)?$/u.test(
      v,
    )
  )
    return "yes";
}
export const replyHint = "有新要求，直接回复这条消息就行。";
export const acceptsRunningNote = (t: Task) => ["work", "develop", "review"].includes(t.stage);
export function promptText(t: Task, p: Approval) {
  const subject = {
    retry: "同一问题已尝试三轮，继续处理吗？",
    operate: "请核对运维方案",
    package: "是否出包？",
    question: "请补充任务信息",
  }[p.kind];
  return `T-${t.id} · ${subject}\n${p.summary}\n${p.kind === "question" ? "直接回复这条消息补充信息" : "在本私聊回复「确认」或 OK 继续"}，回复「取消」结束。`;
}
