"""Build a deterministic source ZIP from an explicit allow-list. Standard library only."""
import argparse
import hashlib
import json
from pathlib import Path
import re
import zipfile

ROOT = Path(__file__).resolve().parent.parent
FILES = """
.gitignore AGENTS.md README.md package.json package-lock.json tsconfig.json
docs/configuration.md docs/maintenance.md docs/workflows.md
examples/personal.json examples/team.json examples/engineering.json examples/gateway.toml
scripts/install.sh scripts/start.sh scripts/update.sh scripts/attach.sh scripts/fetch-asr-model.sh
scripts/create-bot.ts scripts/maintain.ts scripts/smoke.ts scripts/share.py
src/cli.ts src/hub.ts src/maintenance.ts src/config.ts
src/cards/index.ts src/cards/controller.ts
src/codex/sessions.ts src/codex/chat.ts src/codex/roles.ts src/codex/turn.ts src/codex/rpc.ts src/codex/settings.ts
src/feishu/bot.ts src/feishu/asr.ts src/feishu/sherpa-onnx-node.d.ts src/feishu/input.ts
src/feishu/markdown.ts src/feishu/output.ts src/feishu/questions.ts
src/scheduler/index.ts src/scheduler/timers.ts src/tasks/store.ts
src/workflows/policy.ts src/workflows/flow.ts src/workflows/git.ts
test/helpers.ts test/channel.ts test/integration.test.ts test/core.test.ts test/workflow.test.ts
test/compat.test.ts test/sessions.test.ts test/replies.test.ts
""".split()
RULES = {
    "本机路径": r"/(?:Users|home|private/var/folders)/[\w.-]+/|[a-zA-Z]:\\Users\\",
    "内网地址": r"\b(?:10\.\d{1,3}|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}\b",
    "飞书标识": r"\b(?:ou|on|om|oc|cli|tenant)_[a-zA-Z0-9_-]{15,}",
    "疑似令牌": r"(?:sk-(?:proj-)?[\w-]{20,}|gh[pousr]_[a-zA-Z0-9]{24,}|github_pat_[A-Za-z0-9_]{18,}|AKIA[A-Z0-9]{16})",
    "凭据赋值": r'''(?i)\b(?:[a-z_]*app_?secret|[a-z_]*api_?key|password|access_?token)\s*["']?\s*[:=]\s*["']?[a-z0-9._/-]{12,}''',
    "私钥": r"-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----",
    "URL 凭据": r"https?://[^/\s]+:[^/\s]+@",
    "邮件地址": r"(?i)\b[\w.+-]+@(?!example\.invalid\b)[\w.-]+\.[a-z]{2,}\b",
}
def scan(name, data):
    text = data.decode("utf-8")
    for reason, pattern in RULES.items():
        hit = re.search(pattern, text)
        if hit:
            line = text.count("\n", 0, hit.start()) + 1
            raise ValueError(f"{name} 第 {line} 行发现{reason}，已停止打包。")

def checked_files():
    paths = {}
    for name in sorted(FILES):
        path = ROOT / name
        if path.resolve() != path or not path.is_file():
            raise ValueError(f"{name} 缺失或为链接。")
        data = path.read_bytes()
        scan(name, data)
        paths[name] = data
    for folder in ("src", "scripts", "test", "examples", "docs"):
        for path in (ROOT / folder).rglob("*"):
            if path.is_file() and path.suffix in {".ts", ".mjs", ".py", ".md", ".sh"}:
                if path.relative_to(ROOT).as_posix() not in paths:
                    raise ValueError(f"{path.name} 不在发布清单内，请先核对。")
    return paths

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--check", action="store_true")
    args = parser.parse_args()
    paths = checked_files()
    package = json.loads(paths["package.json"])
    print(f"共享清单与内容检查通过，共 {len(paths)} 个文件。")
    if args.check:
        return
    out = ROOT / "dist"
    out.mkdir(exist_ok=True)
    name = package["name"]
    target = out / f"{name}-{package['version']}.zip"
    with zipfile.ZipFile(target, "w", compression=zipfile.ZIP_DEFLATED) as archive:
        for relative, data in paths.items():
            entry = zipfile.ZipInfo(f"{name}/{relative}", (2020, 1, 1, 0, 0, 0))
            entry.create_system = 3
            entry.compress_type = zipfile.ZIP_DEFLATED
            entry.external_attr = (0o100755 if relative.endswith(".sh") else 0o100644) << 16
            archive.writestr(entry, data)
    with zipfile.ZipFile(target) as archive:
        assert archive.testzip() is None
        assert archive.namelist() == [f"{name}/{path}" for path in paths]
        for path, data in paths.items():
            assert archive.read(f"{name}/{path}") == data
    digest = hashlib.sha256(target.read_bytes()).hexdigest()
    target.with_suffix(".zip.sha256").write_text(f"{digest}  {target.name}\n", encoding="utf-8")
    print(f"{target.name}  SHA256 {digest}")

if __name__ == "__main__":
    try:
        main()
    except (ValueError, OSError) as error:
        raise SystemExit(str(error)) from None
