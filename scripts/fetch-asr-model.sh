#!/bin/sh
# 下载语音识别模型：SenseVoice int8，只留 model.int8.onnx 和 tokens.txt，放进 "$MODEL"/。
set -e
MODEL="${FEISHU_BOT_HOME:-$HOME/.feishu-codex-bot}/asr"
umask 077
NAME=sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2025-09-09
mkdir -p "$MODEL"
curl -fsSL --retry 3 "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/$NAME.tar.bz2" |
  tar -xjf - -C "$MODEL" --strip-components=1 "$NAME/model.int8.onnx" "$NAME/tokens.txt"
ls -l "$MODEL"
