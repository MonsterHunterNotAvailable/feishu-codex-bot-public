import { check, type Team } from "../config.ts";
import { Store, stageText, terminal, type Approval, type Task, type NewTask } from "../tasks/store.ts";
import { acceptsRunningNote, roleOf, type Finding, type Result } from "./policy.ts";
import * as git from "./git.ts";
export type Actor = {
  app: string;
  sender: string;
  p2p: boolean;
  at: number;
  message: string;
  replyTo?: string;
  discussionAt?: number;
};
const reset = { thread: undefined, turn: undefined, attempt: undefined };
const next = { ...reset, state: "queued" as const, prompt: undefined, retrying: undefined };
export class Flow {
  constructor(
    readonly db: Store,
    readonly team: Team,
    readonly home: string,
  ) {}
  assign(role: string, title: string, by?: string, extra: Partial<NewTask> = {}) {
    const r = roleOf(this.team, role);
    const allowed = by && roleOf(this.team, by).delegates;
    if (allowed && by !== role) check(allowed.includes(role), "该角色不在可分派范围。");
    return this.db.create({ role, title, stage: r.git ? "develop" : "work", assignedBy: by, ...extra });
  }
  prepare(t: Task) {
    const role = roleOf(this.team, t.role);
    if (t.stage === "develop" && !t.workspace)
      t = this.db.save(git.prepare(this.home, role, t), "已新建独立开发工作树和分支。");
    if (t.stage === "operate")
      check(
        role.operations && t.approval?.kind === "operate" && t.approval.summary === t.actionPlan,
        "缺少本单当前方案的运维确认。",
      );
    if (t.stage === "package")
      check(
        t.approval?.kind === "package" &&
          t.candidate &&
          t.approval.summary.includes(t.candidate) &&
          git.head(t) === t.candidate,
        "出包前版本发生变化，请核对候选。",
      );
    return t;
  }
  private ask(t: Task, kind: Approval["kind"], summary: string, role = t.role) {
    check(summary.trim() && summary.length <= 3500, "确认内容为空或过长，请在原单补充精简说明。");
    return this.db.save(
      { ...t, ...reset, approval: undefined, state: "asking", prompt: { kind, summary, role } },
      "等待向负责人送达确认请求。",
    );
  }
  private parts(t: Task) {
    return this.db.list().filter((x) => x.state === "bundled" && x.bundledInto === t.id);
  }
  private closeParts(t: Task, state: "done" | "cancelled") {
    for (const part of this.parts(t))
      this.db.save(
        { ...part, state },
        "随 T-" + t.id + " " + (state === "done" ? "完成交付。" : "结束后续步骤。"),
      );
  }
  cancel(t: Task, note: string) {
    check(t.state !== "bundled", "请在合包主单 T-" + t.bundledInto + " 操作。");
    return this.db.atomic(() => {
      this.closeParts(t, "cancelled");
      return this.db.save({ ...t, state: "cancelled", prompt: undefined }, note);
    });
  }
  private packageQuestion(t: Task, extra = "") {
    const titles = [...this.parts(t), t].map((x) => "T-" + x.id + " " + x.title.slice(0, 130)).join("\n");
    const summary = [titles, extra, "已合并版本 " + t.candidate + "。"].filter(Boolean).join("\n");
    return this.ask({ ...t, stage: "package" }, "package", summary);
  }
  private finish(t: Task, result: string) {
    this.closeParts(t, "done");
    const done = this.db.save({ ...t, ...reset, state: "done", prompt: undefined }, result);
    if (!t.quiet || result !== "NO_ALERT") {
      this.db.notify(t, "已完成\n" + result);
      const source = t.assignedBy || t.origin;
      if (roleOf(this.team, source).app !== roleOf(this.team, t.role).app)
        this.db.notify(t, "已完成\n" + result, source);
    }
    return done;
  }
  private failure(t: Task, issues: { key: string; message: string }[], patch: Partial<Task> = {}) {
    const counts = { ...t.issues };
    for (const key of new Set(issues.map((x) => x.key)))
      counts[key] = (Object.hasOwn(counts, key) ? counts[key] : 0) + 1;
    const detail = issues.map((x) => x.key + " · " + x.message).join("\n");
    const feedback = t.pendingNote ? [t.feedback, detail, t.pendingNote].filter(Boolean).join("\n") : detail;
    t = { ...t, ...patch, feedback, pendingNote: undefined, issues: counts };
    if (issues.some((x) => counts[x.key] >= 3)) return this.ask(t, "retry", detail, this.team.roles[0].id);
    // A review returning to the author is a real handoff. A retry by the
    // same worker is progress on the original claim, not a new assignment.
    return this.db.save({ ...t, ...next, retrying: !patch.role }, detail);
  }
  private reviewIssues(t: Task, findings: Finding[]) {
    const blocks: { key: string; message: string }[] = [];
    for (const f of findings) {
      if (!f.evidence?.trim() || !f.key?.trim() || !f.description?.trim()) continue;
      const message = `${f.severity} ${f.description}\n${f.evidence}`;
      if (["P0", "P1"].includes(f.severity)) blocks.push({ key: f.key, message });
      else if (!t.followup && ["P2", "P3"].includes(f.severity) && this.db.first(`follow:${t.id}:${f.key}`)) {
        const child = this.assign(t.origin, message, undefined, { parent: t.id, followup: true });
        this.db.notify(child, `从 T-${t.id} 单独跟进 ${f.severity}，不阻塞合并。`);
      }
    }
    if (blocks.length)
      return this.failure(t, blocks, { role: t.origin, reviewed: t.candidate, stage: "develop" });
  }
  private afterReview(t: Task) {
    if (!roleOf(this.team, t.origin).git?.merge)
      return this.finish(t, "开发和验证完成，候选版本 " + t.candidate);
    return this.db.save({ ...t, ...next, stage: "merge" }, "已验证候选，准备快进合并。");
  }
  merge(t: Task) {
    const role = roleOf(this.team, t.role);
    const sha = git.merge(role, t);
    if (!role.git?.package) return this.finish(t, "已合并版本 " + sha);
    return this.db.atomic(() => {
      for (const prior of this.db.list()) {
        if (
          prior.stage !== "package" ||
          prior.prompt?.kind !== "package" ||
          !["asking", "waiting"].includes(prior.state)
        )
          continue;
        const policy = roleOf(this.team, prior.origin).git;
        if (
          policy?.base !== role.git?.base ||
          policy?.operator !== role.git?.operator ||
          !git.covers(t, prior)
        )
          continue;
        if (prior.prompt.receipt)
          this.db.notify(prior, "原出包询问已经失效，最新版本随 T-" + t.id + " 一起核对。");
        for (const part of [...this.parts(prior), prior]) {
          this.db.save(
            { ...part, state: "bundled", bundledInto: t.id, prompt: undefined, approval: undefined },
            "版本已更新，旧请求失效。随 T-" + t.id + " 一起出包。",
          );
        }
      }
      return this.packageQuestion(t);
    });
  }
  result(t: Task, r: Result) {
    return this.db.atomic(() => {
      check(this.db.get(t.id).version === t.version && t.state === "running", "本次结果已过期。");
      if (t.stage === "review" && r.outcome === "done") {
        const blocked = this.reviewIssues(t, r.findings ?? []);
        if (blocked) return blocked;
      }
      if (t.pendingNote && r.outcome !== "problem") {
        const feedback = [t.feedback, r.summary, r.artifact, "用户补充\n" + t.pendingNote]
          .filter(Boolean)
          .join("\n");
        return this.db.save(
          { ...t, ...next, feedback, pendingNote: undefined },
          "本轮已完成，接着处理新要求。",
        );
      }
      if (
        t.stage === "work" &&
        (r.outcome === "done" || r.outcome === "handoff") &&
        r.artifact?.trim() &&
        !r.summary.includes(r.artifact)
      ) {
        r = { ...r, summary: r.summary + "\n\n" + r.artifact };
      }
      if (t.stage === "operate" && r.outcome !== "done") return this.pause(t, r.summary);
      if (r.outcome === "handoff") {
        const source = roleOf(this.team, t.role);
        check(
          t.stage === "work" &&
            !source.operations &&
            r.to &&
            r.to !== source.id &&
            source.delegates?.includes(r.to),
          "任务转交对象不在本角色的协作范围。",
        );
        const target = roleOf(this.team, r.to);
        const handoffs = (t.handoffs ?? 0) + 1;
        if (handoffs > 10)
          return this.ask({ ...t, handoffs: 0 }, "question", "已经连续交接十次，请指定下一步。");
        const note = source.name + " → " + target.name + " · " + r.summary;
        return this.db.save(
          {
            ...t,
            ...next,
            role: target.id,
            origin: target.id,
            assignedBy: t.assignedBy ?? t.origin,
            stage: target.git ? "develop" : "work",
            approval: undefined,
            handoffs,
            feedback: note,
          },
          note,
        );
      }
      if (r.outcome === "problem") {
        if (t.stage === "package") return this.pause(t, r.summary);
        return this.failure(t, [{ key: r.issue?.trim() || "current", message: r.summary }]);
      }
      if (r.outcome === "question") return this.ask(t, "question", r.summary);
      if (r.outcome === "wait") {
        const due = Date.parse(r.wake || "");
        check(due > this.db.now(), "等待时间无效，已保留现场。");
        return this.db.save({ ...t, ...reset, state: "sleeping", due, feedback: r.summary }, r.summary);
      }
      if (r.outcome === "plan") {
        check(roleOf(this.team, t.role).operations && t.stage === "work", "仅运维角色可以提出变更方案。");
        return this.ask({ ...t, stage: "operate", actionPlan: r.summary }, "operate", r.summary);
      }
      switch (t.stage) {
        case "develop": {
          const candidate = git.capture(t);
          const reviewer = roleOf(this.team, t.role).git!.reviewer;
          const updated = { ...t, candidate };
          if (!reviewer) return this.afterReview(updated);
          if (candidate === t.reviewed)
            return this.failure(updated, [{ key: "unchanged", message: "本轮未形成新的候选。" }]);
          return this.db.save(
            { ...updated, ...next, stage: "review", role: reviewer },
            (t.reviewed ? "增量复审" : "首次审查") + " · " + r.summary,
          );
        }
        case "review":
          return this.afterReview({ ...t, role: t.origin, reviewed: t.candidate });
        case "package": {
          check(r.artifact?.trim() && git.head(t) === t.candidate, "产物或版本核验未通过。");
          const operator = roleOf(this.team, t.origin).git?.operator;
          if (!operator) return this.finish(t, r.summary + "\n" + r.artifact);
          const plan = `部署并核验已出包的候选 ${t.candidate}\n${t.title}\n${r.artifact}\n${r.summary}`;
          return this.ask(
            {
              ...t,
              stage: "operate",
              role: operator,
              artifact: r.artifact,
              actionPlan: plan,
              workspace: undefined,
            },
            "operate",
            plan,
          );
        }
        default:
          return this.finish(t, r.summary);
      }
    });
  }
  pause(t: Task, reason: string) {
    const paused = this.db.save({ ...t, state: "paused", prompt: undefined }, reason);
    this.db.notify(t, "已暂停\n" + reason + "\n核对后，直接回复这条消息补充说明。");
    return paused;
  }
  decide(actor: Actor, answer: "yes" | "no", id?: number) {
    const matches = this.db.list().filter((t) => {
      const receipt = t.prompt?.receipt;
      return (
        t.state === "waiting" &&
        receipt &&
        actor.p2p &&
        receipt.app === actor.app &&
        receipt.owner === actor.sender &&
        actor.at >= receipt.at &&
        !(actor.discussionAt && actor.discussionAt > receipt.at) &&
        (!actor.replyTo || actor.replyTo === receipt.message) &&
        (!id || id === t.id)
      );
    });
    if (matches.length !== 1) return;
    const t = matches[0],
      p = t.prompt!;
    if (answer === "yes" && p.kind === "question") return;
    return this.db.atomic(() => {
      if (!this.db.first("confirm:" + actor.app + ":" + actor.message)) return;
      if (answer === "no") return this.cancel(t, "所有者已取消后续步骤。");
      const approval = { kind: p.kind, summary: p.summary, at: actor.at, message: actor.message };
      if (p.kind === "operate") check(t.actionPlan === p.summary, "运维方案已经变化，需重新送达。");
      return this.db.save(
        { ...t, ...next, approval, issues: p.kind === "retry" ? {} : t.issues },
        "已收到私聊确认，继续" + stageText[t.stage] + "。",
      );
    });
  }
  note(id: number, text: string) {
    const t = this.db.get(id);
    check(!terminal(t), `T-${id} 已结束，不能再补充。`);
    check(t.state !== "bundled", "请在合包主单 T-" + t.bundledInto + " 补充。");
    check(text.trim(), "请写下要补充的要求。");
    const pendingNote = [t.pendingNote, text.trim()].filter(Boolean).join("\n");
    if (t.state === "running") {
      check(acceptsRunningNote(t), `正在${stageText[t.stage]}，本次操作无法中途修改。`);
      return this.db.save({ ...t, pendingNote }, "已补充要求，本轮结束后接着做。");
    }
    const feedback = [t.feedback, pendingNote].filter(Boolean).join("\n");
    if (t.prompt?.kind === "retry")
      return this.db.save({ ...t, feedback }, "已补充要求，仍需回复原确认消息才能继续。");
    const patch = { ...next, feedback, pendingNote: undefined, approval: undefined, due: undefined };
    if (t.stage === "merge")
      return this.db.save(
        { ...t, ...patch, stage: "develop", role: t.origin },
        "已补充要求，合并前会重新核对。",
      );
    if (t.stage === "operate") {
      return this.db.save(
        { ...t, ...patch, stage: "work", actionPlan: undefined },
        "已补充要求，我会重新核对运维方案。",
      );
    }
    if (t.stage === "package") return this.packageQuestion({ ...t, ...patch }, feedback);
    return this.db.save({ ...t, ...patch }, "已补充要求，继续处理。");
  }
}
