import type { Rpc } from "./rpc.ts";
import type { Store } from "../tasks/store.ts";
import { check } from "../config.ts";
export type Model = {
  model: string;
  defaultReasoningEffort: string;
  defaultServiceTier?: string;
  supportedReasoningEfforts: { reasoningEffort: string }[];
  serviceTiers: { id: string }[];
  isDefault?: boolean;
  hidden?: boolean;
};
export type Choice = { model?: string; effort?: string; speed?: string };
export type Catalog = Choice & { models: Model[]; model: string };
export type Snapshot = { version: number; byRole: Record<string, Choice> };
export function snapshot(db: Store): Snapshot {
  return db.read("settings", { version: 0, byRole: {} });
}
export async function catalog(rpc: Rpc, cwd: string): Promise<Catalog> {
  const { config } = await rpc.request("config/read", { cwd });
  const models: Model[] = [];
  let cursor;
  do {
    const page = await rpc.request("model/list", { limit: 100, cursor });
    models.push(
      ...page.data
        .filter((m: Model) => !m.hidden)
        .map((m: Model) => ({
          ...m,
          serviceTiers: m.serviceTiers ?? [],
          supportedReasoningEfforts: m.supportedReasoningEfforts ?? [],
        })),
    );
    cursor = page.nextCursor;
  } while (cursor);
  const model = config.model ?? models.find((m) => m.isDefault)?.model ?? models[0]?.model;
  check(model, "无法读取可用模型。");
  return { models, model, effort: config.model_reasoning_effort, speed: config.service_tier };
}
export function effective(c: Catalog, p: Choice = {}) {
  const model = p.model ?? c.model;
  const m = c.models.find((v) => v.model === model);
  return {
    model,
    effort: p.effort ?? c.effort ?? m?.defaultReasoningEffort,
    speed: p.speed ?? c.speed ?? m?.defaultServiceTier ?? "default",
  };
}
export function apply(db: Store, roles: string[], version: number, c: Catalog, form: any) {
  const raw = form?.targets;
  check(
    Array.isArray(raw) && raw.length && raw.every((r) => r === "all" || roles.includes(r)),
    "请至少选择一个有效角色。",
  );
  const targets = roles.filter((r) => raw.includes("all") || raw.includes(r));
  return db.atomic(() => {
    const current = snapshot(db);
    check(current.version === version, "其他面板已更新设置，请刷新。");
    const byRole = current.byRole;
    for (const role of targets) {
      const entry = (byRole[role] ??= {});
      for (const key of ["model", "effort", "speed"] as const) {
        const v = form[key] ?? "keep";
        check(typeof v === "string", "选项格式有误。");
        if (v === "inherit" || v === "auto") delete entry[key];
        else if (v !== "keep") entry[key] = v;
      }
      const { model, effort, speed } = effective(c, entry);
      const m = c.models.find((m) => m.model === model);
      if (Object.keys(entry).length === 0) {
        delete byRole[role];
        continue;
      }
      check(m, `${role} 的模型不可用，请重新选择。`);
      check(
        !effort || m.supportedReasoningEfforts.some((e) => e.reasoningEffort === effort),
        `${model} 不支持所选强度。`,
      );
      check(speed === "default" || m.serviceTiers.some((v) => v.id === speed), `${model} 不支持所选速度。`);
    }
    db.write("settings", { version: version + 1, byRole });
    return targets;
  });
}
export async function turnSettings(rpc: Rpc, db: Store, cwd: string, role: string) {
  const c = await catalog(rpc, cwd);
  const { model, effort, speed } = effective(c, snapshot(db).byRole[role]);
  return { model, effort, serviceTier: speed === "default" ? null : speed };
}
export async function limits(rpc: Rpc, timezone?: string) {
  const { rateLimits } = await rpc.request("account/rateLimits/read", {});
  return (
    [rateLimits?.primary, rateLimits?.secondary]
      .filter(Boolean)
      .map((w) => {
        const reset = w.resetsAt
          ? new Date(w.resetsAt * 1000).toLocaleString("zh-CN", { timeZone: timezone })
          : "未知";
        return `${w.windowDurationMins ?? "—"} 分钟额度剩余 ${Math.max(0, 100 - w.usedPercent)}%　${reset} 重置`;
      })
      .join("\n") || "当前账号未返回额度数据。"
  );
}
