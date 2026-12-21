import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { mkdirSync, realpathSync } from "node:fs";
import { check, workdir, type Role, UserError } from "../config.ts";
import type { Task } from "../tasks/store.ts";

function git(cwd: string, ...args: string[]) {
  try {
    return execFileSync("git", ["-C", cwd, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 30000,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    }).trim();
  } catch {
    throw new UserError("Git 操作未通过，请检查分支、工作区和提交状态。");
  }
}
const clean = (cwd: string) =>
  check(!git(cwd, "status", "--porcelain"), "工作区还有未提交改动，已保留现场。");
export function prepare(home: string, role: Role, t: Task): Task {
  const repo = workdir(home, role);
  const ref = role.git!.base;
  const base = git(repo, "rev-parse", "--verify", "refs/heads/" + ref + "^{commit}");
  const branch = `bot/${role.id}/T-${t.id}`;
  const workspace = join(home, "trees", "T-" + t.id);
  mkdirSync(join(home, "trees"), { recursive: true, mode: 0o700 });
  git(repo, "worktree", "add", "-b", branch, workspace, base);
  return { ...t, repo, branch, workspace, base };
}
export function head(t: Task) {
  const cwd = t.workspace!;
  check(git(cwd, "branch", "--show-current") === t.branch, "任务分支已改变，请核对。");
  clean(cwd);
  const candidate = git(cwd, "rev-parse", "HEAD");
  git(cwd, "merge-base", "--is-ancestor", t.base!, candidate);
  return candidate;
}
export function capture(t: Task) {
  const cwd = t.workspace!;
  check(git(cwd, "branch", "--show-current") === t.branch, "工作分支已变化。");
  if (git(cwd, "status", "--porcelain")) {
    git(cwd, "add", "-A", "--", ".");
    git(cwd, "commit", "-m", `T-${t.id} ${t.title.split("\n")[0].slice(0, 100)}`);
  }
  const sha = head(t);
  check(sha !== t.base, "任务没有形成可合并的提交。");
  return sha;
}
export function merge(role: Role, t: Task) {
  const repo = t.repo!,
    branch = role.git!.base;
  const ref = "refs/heads/" + branch;
  check(t.candidate && head(t) === t.candidate, "候选版本变了，请重新核对。");
  if (role.git?.reviewer) check(t.reviewed === t.candidate, "候选版本尚未审查。");
  const current = git(repo, "rev-parse", "--verify", ref);
  if (current === t.candidate) return current;
  check(current === t.base, "基线分支已有新提交，需同步后再合并。");
  const entry = git(repo, "worktree", "list", "--porcelain")
    .split("\n\n")
    .find((e) => e.split("\n").includes("branch " + ref));
  if (entry) {
    const cwd = realpathSync(entry.split("\n")[0].slice("worktree ".length));
    clean(cwd);
    git(cwd, "merge", "--ff-only", t.candidate);
  } else git(repo, "update-ref", ref, t.candidate, current);
  check(git(repo, "rev-parse", ref) === t.candidate, "合并后版本不一致，请核对。");
  return t.candidate;
}

export function covers(latest: Task, prior: Task) {
  if (!latest.repo || !prior.repo || !prior.candidate || !latest.candidate) return false;
  const common = (cwd: string) =>
    realpathSync(git(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir"));
  if (common(latest.repo) !== common(prior.repo)) return false;
  try {
    git(latest.repo, "merge-base", "--is-ancestor", prior.candidate, latest.candidate);
    return true;
  } catch {
    return false;
  }
}
