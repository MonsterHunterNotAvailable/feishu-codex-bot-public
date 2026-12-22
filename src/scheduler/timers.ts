import { check } from "../config.ts";
import type { Store, Timer } from "../tasks/store.ts";

export function localTime(ms: number, zone?: string) {
  return new Intl.DateTimeFormat("sv-SE", {
    timeZone: zone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(ms);
}
type Pattern = Pick<Timer, "at" | "everyMinutes" | "session">;
export function nextTime(p: Pattern, now: number, timezone?: string) {
  check((p.at === undefined) !== (p.everyMinutes === undefined), "请选择每日时刻或间隔分钟。");
  if (p.everyMinutes !== undefined) {
    check(
      Number.isSafeInteger(p.everyMinutes) &&
        p.everyMinutes > 0 &&
        Number.isFinite(new Date(now + p.everyMinutes * 60000).getTime()),
      "间隔需要填写有效的正整数分钟。",
    );
    return now + p.everyMinutes * 60000;
  }
  check(/^([01]\d|2[0-3]):[0-5]\d$/.test(p.at!), "时间请用 24 小时制，例如 08:00。");
  const format = new Intl.DateTimeFormat("en-GB", {
    timeZone: timezone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  let time = Math.floor(now / 60000) * 60000;
  do {
    time += 60000;
  } while (format.format(time) !== p.at);
  return time;
}
export function addTimer(
  db: Store,
  role: string,
  prompt: string,
  p: Pattern,
  timezone?: string,
  quiet = false,
) {
  check(prompt.trim() && prompt.length < 10000, "请填写要执行的任务。");
  const existing = db
    .timers()
    .find(
      (x) =>
        x.role === role &&
        !!x.quiet === quiet &&
        x.prompt === prompt &&
        x.at === p.at &&
        x.everyMinutes === p.everyMinutes,
    );
  if (existing && p.session && existing.session !== p.session)
    return db.setTimer({ ...existing, session: p.session });
  return existing ?? db.setTimer({ role, prompt, ...p, quiet, next: nextTime(p, db.now(), timezone) });
}
export function wakeTimers(db: Store, timezone?: string) {
  for (const item of db.timers()) {
    if (item.next > db.now()) continue;
    db.atomic(() => {
      const t = db.timers().find((x) => x.id === item.id);
      if (!t || t.next > db.now()) return;
      const schedule = String(t.id);
      if (!db.list().some((x) => x.schedule === schedule)) {
        const date = localTime(db.now(), timezone).split(" ")[0];
        const yesterday = new Date(Date.parse(date + "T00:00:00Z") - 86400000).toISOString().slice(0, 10);
        const title = t.prompt.replaceAll("{today}", date).replaceAll("{yesterday}", yesterday);
        db.create({
          title,
          role: t.role,
          schedule,
          session: t.session,
          quiet: t.quiet,
          note: "定时任务已到点",
        });
      }
      db.setTimer({ ...t, next: nextTime(t, db.now(), timezone) });
    });
  }
}
