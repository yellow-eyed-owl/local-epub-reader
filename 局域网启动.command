#!/bin/zsh
cd "$(dirname "$0")" || exit 1
if [ -x "reader/.venv/bin/python" ]; then
  exec reader/.venv/bin/python reader/server.py --host 0.0.0.0 --port 8765
else
  exec /usr/bin/python3 reader/server.py --host 0.0.0.0 --port 8765
fi
