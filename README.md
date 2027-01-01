# Local EPUB 3 Bookshelf Reader

一个零依赖（核心服务仅用 Python 3 标准库）、开箱即用的本地 **EPUB 3 书架与浏览器阅读器**，支持局域网多设备共享、跨设备进度/书签同步、离线霞鹜文楷字体以及**三引擎 TTS 朗读**（Edge 在线 / `mili-tts v0.3.1` 离线中英双语 / `mesm-tts` 离线高质量英语）。

> 仓库中**不包含任何电子书文件**（`.epub` / `.pdf` 已在 `.gitignore` 中排除），克隆后将自己的 `.epub` 放入仓库根目录即可阅读。

## 主要功能

- **直读不解包**：直接从 `.epub` ZIP 流式读取章节、样式与图片，不产生冗余副本；支持动态发现新放入目录的 `.epub` 文件。
- **书架与排版**：封面画廊、白纸 / 暖纸 / 柔雾 / 夜读 4 套主题、原书 / 宋体（`Songti SC`）/ 黑体（`PingFang SC`）/ **文楷（内置霞鹜文楷轻便版 `v1.530`）**、字号 / 行高 / 版心调节、全屏阅读。
- **导航与搜索**：多级可折叠目录树（EPUB 3 `nav.xhtml` / NCX）、服务端毫秒级全文搜索、书签管理、快捷键（`←`/`→` 换章、`T` 目录、`F` 搜索、`B` 书签、`R` 朗读、`Space` 暂停/继续）。
- **三引擎语音朗读（TTS）**：
  - **Edge**（在线，需安装 `edge-tts`）：22 个精选音色（中文 9 / 多语言 5 / 英语 8），原生中英混读，带 64 条内存 LRU 缓存，断网自动回退至 `mili`。
  - **mili**（纯离线 WASM，`reader/tts/`）：`mili-tts v0.3.1` 中英双语共享主干 + 3 个 FiLM 音色（苏晴 / 林溪 / 陆川）。
  - **mesm**（纯离线 WASM，`reader/mesm/`）：`mesm-tts` 英语引擎（Hadley / Miles / Heart v5.9）。
  - 段落高亮严格绑定 `AudioContext.currentTime` 硬件音频时钟，支持点击任意段起读、语速调节与自动连播下一章。
- **局域网与同步**：支持 `--host 0.0.0.0` 局域网访问；阅读进度与书签同步写入 `reader/state.json`（按 `updatedAt` 防旧设备覆盖）。

## 快速开始

### macOS 一键启动
- **仅本机阅读**：双击 `打开书架.command`（默认 `http://127.0.0.1:8765/`）。
- **局域网共享**：双击 `局域网启动.command`（自动绑定 `0.0.0.0:8765` 并打印局域网地址）。

如需启用 `Edge` 在线语音（`mili` / `mesm` 无需此步）：
```bash
uv venv reader/.venv
uv pip install --python reader/.venv/bin/python edge-tts
```

### Linux / 树莓派 Ubuntu 部署（`systemd` 开机自启）
```bash
sudo apt update && sudo apt install -y python3-venv
bash reader/deploy/install-pi.sh
```
常用管理命令：
- 查看状态：`sudo systemctl status epub-shelf`
- 查看日志：`sudo journalctl -u epub-shelf -f`
- 停止服务：`sudo systemctl stop epub-shelf`

> 安全提示：服务无登录鉴权，仅限可信局域网使用，切勿将 `8765` 端口暴露至公网。

## 目录结构

```text
├── 打开书架.command           # macOS 本机一键启动
├── 局域网启动.command         # macOS 局域网一键启动
└── reader/
    ├── server.py              # Python 3 标准库服务端 + Edge TTS 代理 + 状态同步
    ├── index.html / app.css / app.js / tts.js / favicon.svg
    ├── fonts/                 # 霞鹜文楷轻便版 v1.530 (Regular / Medium)
    ├── tts/                   # mili-tts v0.3.1 离线中英双语 WASM & 模型
    ├── mesm/                  # mesm-tts 离线英语 WASM & 模型 (Hadley / Miles / Heart v5.9)
    └── deploy/                # Linux / 树莓派 systemd 部署脚本
```

## 致谢与许可

本项目内置的第三方开源组件保留各自原许可：
- [mili-tts](https://github.com/kevinzhow/mili-tts)（Apache-2.0）
- [mesm-tts](https://huggingface.co/mesmertech/mesm-tts)（基于 Kokoro-82M 与 Gradium Phonon-31M-EN 蒸馏）
- [霞鹜文楷轻便版 (LXGW WenKai Lite)](https://github.com/lxgw/LxgwWenKai-Lite)（SIL OFL 1.1）
- [edge-tts](https://github.com/rany2/edge-tts)（运行时按需安装，未随仓库打包）
