#!/usr/bin/env bash
set -euo pipefail

# Go to repo root (two levels up from reader/deploy/)
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BOOKS_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"
cd "$BOOKS_DIR"

PORT="${PORT:-8765}"
HOST="${HOST:-0.0.0.0}"

if [ -x "$BOOKS_DIR/reader/.venv/bin/python" ]; then
  exec "$BOOKS_DIR/reader/.venv/bin/python" "$BOOKS_DIR/reader/server.py" --host "$HOST" --port "$PORT" --no-open
else
  exec python3 "$BOOKS_DIR/reader/server.py" --host "$HOST" --port "$PORT" --no-open
fi
