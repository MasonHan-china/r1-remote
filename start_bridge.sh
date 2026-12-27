#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")" && pwd)"
cd "$ROOT"

if [ ! -f "$ROOT/web/dist/index.html" ]; then
  echo "正在首次构建前端产物..."
  (cd "$ROOT/web" && npm run build)
fi

exec "$ROOT/.venv/bin/python" -m bridge.server "$@"
