import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { basename, join } from "node:path";
import { configPath, friendly, loadTeam, root } from "../src/config.ts";
import { inspect, record } from "../src/maintenance.ts";

process.umask(0o077);
const argv = process.argv.slice(2);
try {
  const project = fileURLToPath(new URL("../", import.meta.url));
  const sibling = "../" + basename(project) + ".local";
  const local = join(project, sibling);
  const manual = !process.env.FEISHU_BOT_HOME && existsSync(join(local, "MAINTENANCE.md"));
  if (!argv.includes("--json") && manual)
    console.log("本机有独立的运行交接说明，请先查阅 " + sibling + "/MAINTENANCE.md。");
  if (manual && existsSync(join(local, "check.py")) && !existsSync(configPath(root))) {
    // A neighbouring project is never executed implicitly. Its task board can be external.
    const checker = "'" + (sibling + "/check.py").replaceAll("'", "'\\''") + "'";
    const command = "python3 -B " + checker + (argv.includes("--record") ? " --record" : "");
    console.log(
      argv.includes("--json")
        ? JSON.stringify({ embedded: true, command })
        : "当前团队使用外部任务板。请用这个只读入口检查正式实例和原任务。\n" + command,
    );
  } else if (!existsSync(configPath(root))) {
    console.log(
      argv.includes("--json") ? '{"configured":false}' : "当前目录未配置共享版运行实例，未连接任何飞书应用。",
    );
  } else {
    const days = argv.includes("--days") ? Number(argv[argv.indexOf("--days") + 1]) : 7;
    const report = inspect(root, loadTeam(root), days);
    if (argv.includes("--record")) record(root, report);
    if (argv.includes("--json")) console.log(JSON.stringify(report));
    else {
      console.log(`${report.service} · ${report.applications} 个应用 · ${report.roles} 个角色
未结 ${report.open}　等待确认 ${report.waiting}　定时等待 ${report.sleeping}　待投递 ${report.undelivered}
最近 ${days} 天结单 ${report.completed}　需核对 ${report.issues.length} 项`);
      for (const item of report.issues) console.log(item.id ? "T-" + item.id : "服务", item.detail);
    }
  }
} catch (e) {
  console.error(friendly(e));
  process.exitCode = 1;
}
