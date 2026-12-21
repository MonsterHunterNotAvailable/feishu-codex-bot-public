#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
# 源码由使用者在此之前替换，保留独立配置和运行数据。
npm ci --no-audit --no-fund
npm run check
echo '检查已通过，重启当前中转进程以加载新版本。'
