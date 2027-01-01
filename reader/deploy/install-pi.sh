#!/usr/bin/env bash
set -euo pipefail

# 一键安装并设置树莓派 Ubuntu 开机自启（systemd）
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BOOKS_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"
SERVICE_NAME="epub-shelf.service"
SERVICE_DST="/etc/systemd/system/$SERVICE_NAME"
RUN_USER="${SUDO_USER:-$USER}"

echo "书库目录：$BOOKS_DIR"
echo "运行用户：$RUN_USER"

# 1. 确保 python3-venv 可用并创建隔离环境安装 edge-tts
if ! command -v python3 >/dev/null 2>&1; then
  echo "请先安装 python3：sudo apt update && sudo apt install -y python3 python3-venv"
  exit 1
fi

if [ ! -x "$BOOKS_DIR/reader/.venv/bin/python" ]; then
  echo "正在创建虚拟环境并安装 edge-tts（约 10–30 秒）…"
  if command -v uv >/dev/null 2>&1; then
    uv venv "$BOOKS_DIR/reader/.venv"
    uv pip install --python "$BOOKS_DIR/reader/.venv/bin/python" edge-tts
  else
    python3 -m venv "$BOOKS_DIR/reader/.venv" || {
      echo "缺少 python3-venv，请运行：sudo apt update && sudo apt install -y python3-venv"
      exit 1
    }
    "$BOOKS_DIR/reader/.venv/bin/pip" install --upgrade pip edge-tts
  fi
fi

PY_BIN="$BOOKS_DIR/reader/.venv/bin/python"
if [ ! -x "$PY_BIN" ]; then
  PY_BIN="$(command -v python3)"
fi

# 2. 生成 systemd 服务文件并启用开机自启
echo "正在配置 systemd 开机自启服务（需要 sudo 密码）…"
sed \
  -e "s|__USER__|$RUN_USER|g" \
  -e "s|__BOOKS_DIR__|$BOOKS_DIR|g" \
  -e "s|__PYTHON__|$PY_BIN|g" \
  "$SCRIPT_DIR/epub-shelf.service" | sudo tee "$SERVICE_DST" >/dev/null

sudo systemctl daemon-reload
sudo systemctl enable --now "$SERVICE_NAME"

# 3. 提示防火墙端口（如果开启了 ufw）
if command -v ufw >/dev/null 2>&1 && sudo ufw status | grep -q "Status: active"; then
  echo "检测到 ufw 防火墙已开启，正在放行 8765/tcp…"
  sudo ufw allow 8765/tcp >/dev/null
fi

LAN_IP="$(hostname -I | awk '{print $1}')"
echo "──────────────────────────────────────────"
echo "  部署完成！已设置为开机自动运行。"
echo "  同局域网访问：http://${LAN_IP}:8765/"
echo "  查看状态：sudo systemctl status epub-shelf"
echo "  查看日志：sudo journalctl -u epub-shelf -f"
echo "  停止服务：sudo systemctl stop epub-shelf"
echo "──────────────────────────────────────────"
