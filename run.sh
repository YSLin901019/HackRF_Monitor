#!/usr/bin/env bash
# HackRF Monitor 啟動腳本：必要時建立 venv、編譯 C 工具，然後啟動伺服器。
set -e
cd "$(dirname "$0")"
PORT="${PORT:-8088}"

if [ ! -x .venv/bin/python ]; then
  python3 -m venv .venv
  .venv/bin/pip install -q -r requirements.txt
fi
make -s -C native

exec .venv/bin/python backend/server.py --port "$PORT" "$@"
