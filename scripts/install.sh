#!/bin/sh
set -eu
umask 077
cd "$(dirname "$0")/.."
npm ci --no-audit --no-fund
npm run check
if [ ! -f "${FEISHU_BOT_HOME:-$HOME/.feishu-codex-bot}/team.json" ]; then
  npm run bot -- init "${1:-personal}"
fi
echo '填写本机 credentials.env 后，运行 npm run bot -- doctor 和 npm start。'
