#!/usr/bin/env bash
# 守护脚本（Linux / macOS / WSL / Git Bash）：启动服务，崩溃时自动重启
# 停止: Ctrl+C
set -u

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR/.." || exit 1

RESTART_DELAY=2
FAST_WINDOW=10

trap 'echo "[daemon] 已停止"; exit 0' INT TERM

while true; do
  echo "[daemon] 启动服务: node server.js"
  node server.js &
  NODE_PID=$!
  wait "$NODE_PID"
  code=$?

  # 0 = 正常退出 / Ctrl+C（130 = SIGINT），停止守护
  if [ "$code" -eq 0 ] || [ "$code" -eq 130 ]; then
    echo "[daemon] 服务正常退出，停止守护"
    exit 0
  fi

  echo "[daemon] 服务异常退出 (code=$code)，${RESTART_DELAY}s 后自动重启…"
  sleep "$RESTART_DELAY"
done
