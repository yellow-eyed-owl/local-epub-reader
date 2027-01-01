#!/bin/zsh
cd "$(dirname "$0")" || exit 1
if [ -x "reader/.venv/bin/python" ]; then
  exec reader/.venv/bin/python reader/server.py
else
  exec /usr/bin/python3 reader/server.py
fi
