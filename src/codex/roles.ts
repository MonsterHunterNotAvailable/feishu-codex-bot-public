import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { check, withProposal, type Team, type Proposal } from "../config.ts";
import type { Rpc } from "./rpc.ts";
import { runJob, objectSchema, stringField, parseAnswer } from "./turn.ts";

const schema = objectSchema({
  roles: {
    type: "array",
    items: objectSchema({
      id: stringField,
      name: stringField,
      instructions: stringField,
      delegates: { type: "array", items: stringField },
    }),
  },
});
export async function propose(rpc: Rpc, home: string, team: Team, app: string, prompt: string) {
  check(prompt.trim(), "请描述希望新增的角色和职责。");
  const cwd = join(home, "planner");
  mkdirSync(cwd, { recursive: true, mode: 0o700 });
  const existing = team.roles.map((r) => r.id + " " + r.name).join("、") || "无，这是一个全新团队";
  const result = await runJob(rpc, {
    cwd,
    ephemeral: true,
    withoutEnvironment: true,
    schema,
    role: {
      id: "planner",
      name: "角色设计",
      app,
      sandbox: "read-only",
      instructions: "只设计角色。不要调用工具、读文件、创建账号或执行任何操作。输出指定的 JSON。",
    },
    text: `请根据用户的需求生成一个或多个新增角色。现有角色 ${existing}。请勿重复创建已有角色。
每个角色提供唯一英文小写 id（字母开头，可用数字连字符，最长 40 位）、简短中文名、独立的中文职责说明、可分派给的角色 id 数组 delegates。
职责说明应含输入、产出、协作边界、何时请用户决定。不要写本机路径、密钥、权限、脚本。只引用已存在或本次创建的 id。
用户需求如下\n${prompt}`,
  });
  const draft: Proposal[] = parseAnswer(result)?.roles;
  withProposal(team, app, draft);
  return draft;
}
export function describe(roles: Proposal[]) {
  return roles
    .map(
      (r) =>
        `${r.name}  /role ${r.id}\n${r.instructions}${r.delegates?.length ? "\n可派给 " + r.delegates.join("、") : ""}`,
    )
    .join("\n\n");
}
