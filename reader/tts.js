/*
 * Dual-engine read-aloud controller for the EPUB reader:
 *   1. "edge" (default) — Microsoft Edge neural voices via local server proxy
 *      (native Chinese+English code-switching, high naturalness, multiple voices).
 *   2. "mili" — Local mili-tts (WASM + GGUF) running 100% offline in a Web Worker
 *      (zero network, instant startup, automatic fallback when offline).
 */
window.MiliReaderTTS = (() => {
  "use strict";

  const TTS_PREFS_KEY = "epub_shelf_tts_prefs_v2";
  const MILI_VOICE_LABELS = {
    suqing: "苏晴（女声）",
    luchuan: "陆川（男声）",
    linxi: "林溪（女声）",
  };
  const MESM_VOICES = [
    { id: "hadley", label: "Hadley（女 · 沉稳清晰）" },
    { id: "miles", label: "Miles（男 · 浑厚有力）" },
    { id: "heart", label: "Heart v5.9（女 · 极速轻量）" },
  ];
  const DEFAULT_EDGE_VOICES = [
    { id: "zh-CN-XiaoxiaoNeural", label: "晓晓（女 · 温暖自然）" },
    { id: "zh-CN-YunxiNeural", label: "云希（男 · 阳光讲述）" },
    { id: "zh-CN-YunjianNeural", label: "云健（男 · 沉稳播讲）" },
    { id: "zh-CN-XiaoyiNeural", label: "晓伊（女 · 清晰轻快）" },
    { id: "zh-CN-YunyangNeural", label: "云扬（男 · 新闻专业）" },
  ];

  const DEFAULT_TTS_PREFS = {
    engine: "edge",                   // "edge" | "mili" | "mesm"
    edgeVoice: "zh-CN-XiaoxiaoNeural",
    miliVoice: 0,                     // index into mili voices
    mesmVoice: "hadley",              // "hadley" | "miles" | "heart"
    speed: 1.0,
    pitch: 0,
    autoNext: true,
  };

  function loadPrefs() {
    try {
      const saved = JSON.parse(localStorage.getItem(TTS_PREFS_KEY) || "{}");
      return { ...DEFAULT_TTS_PREFS, ...saved };
    } catch {
      return { ...DEFAULT_TTS_PREFS };
    }
  }
  function savePrefs(p) {
    localStorage.setItem(TTS_PREFS_KEY, JSON.stringify(p));
  }

  function cleanTextForSpeech(el) {
    const clone = el.cloneNode(true);
    clone.querySelectorAll("sup.cite, script, style, .hidden, [hidden]").forEach((n) => n.remove());
    let text = (clone.textContent || "").replace(/\s+/g, " ").trim();
    // Skip raw URLs so TTS doesn't read out "h t t p s colon slash slash..."
    text = text.replace(/https?:\/\/\S+/gi, "");
    text = text.replace(/\[\d+(?:\s*,\s*\d+)*\]/g, "");
    text = text.replace(/\s+/g, " ").trim();
    return text;
  }

  function isReadableElement(el) {
    if (el.querySelector("p, h1, h2, h3, h4, h5, li, dt, dd, blockquote, figure, table")) return false;
    if (el.closest("nav#landmarks")) return false;
    const style = el.ownerDocument.defaultView?.getComputedStyle(el);
    if (style && (style.display === "none" || style.visibility === "hidden")) return false;
    return true;
  }

  function hasSpeakableContent(text) {
    return /[\u4e00-\u9fffA-Za-z0-9]/.test(text);
  }

  function extractBlocks(doc) {
    if (!doc || !doc.body) return [];
    const candidates = doc.body.querySelectorAll(
      "h1, h2, h3, h4, p, li, dt, dd, figcaption, td, th, div.qa-title, div.action-title, div.brief-title, div.tendency-label"
    );
    const out = [];
    const seen = new Set();
    for (const el of candidates) {
      if (seen.has(el)) continue;
      if (!isReadableElement(el)) continue;
      const text = cleanTextForSpeech(el);
      if (!text || !hasSpeakableContent(text)) continue;
      if (/^[＊*·•\-—]+$/.test(text)) continue;
      seen.add(el);
      out.push({ el, text });
    }
    return out;
  }

  class ReaderTTS {
    constructor(hooks) {
      this.hooks = hooks; // { getFrameDoc, getFrameWin, onChapterEnd }
      this.prefs = loadPrefs();

      // mili-tts WASM worker state
      this.worker = null;
      this.workerReady = false;
      this.workerLoading = false;
      this.miliVoices = ["suqing", "linxi", "luchuan"];
      this.miliSampleRate = 24000;
      this.readyResolvers = [];

      // mesm-tts English WASM worker state (Heart v5.9 / Hadley / Miles)
      this.mesmWorker = null;
      this.mesmReady = false;
      this.mesmLoading = false;
      this.mesmSampleRate = 24000;
      this.mesmResolvers = [];

      // edge-tts state
      this.edgeAvailable = true;
      this.edgeVoices = DEFAULT_EDGE_VOICES;
      this.edgeVoicesLoaded = false;
      this.edgeAbort = null;
      this.edgeFailStreak = 0;

      // Audio scheduling state (shared by both engines!)
      this.audioCtx = null;
      this.activeSources = new Set();
      this.scheduledEnd = 0;
      this.lastQueuedBlock = -1;
      this.blockSourceCounts = new Map();

      // Playback state
      this.panelOpen = false;
      this.playing = false;
      this.paused = false;
      this.blocks = [];
      this.blockIndex = -1;
      this.currentPlayingBlock = -1;
      this.reqId = 0;
      this.synthIndex = -1;
      this.synthBusy = false;
      this.prefetchTimer = null;
      this.chapterDoc = null;
      this.boundClickHandler = null;
      // Audio-clock-locked highlight timeline: [{ blockIdx, startAt, endAt }]
      this.blockTimeline = [];
      this.syncTimer = null;
    }

    initDOM() {
      this.bar = document.getElementById("tts-bar");
      this.btnToggle = document.getElementById("btn-tts");
      this.btnPlay = document.getElementById("tts-play");
      this.btnPrev = document.getElementById("tts-prev");
      this.btnNext = document.getElementById("tts-next");
      this.btnStop = document.getElementById("tts-stop");
      this.btnClose = document.getElementById("tts-close");
      this.btnAutoNext = document.getElementById("tts-autonext");
      this.selVoice = document.getElementById("tts-voice");
      this.rangeSpeed = document.getElementById("tts-speed");
      this.valSpeed = document.getElementById("tts-speed-val");
      this.statusEl = document.getElementById("tts-status");
      this.dotEl = document.getElementById("tts-dot");
      this.engineButtons = Array.from(document.querySelectorAll("[data-tts-engine]"));

      this.syncEngineButtons();
      this.populateVoices();
      this.rangeSpeed.value = this.prefs.speed;
      this.valSpeed.textContent = Number(this.prefs.speed).toFixed(1) + "×";
      this.btnAutoNext.classList.toggle("active", !!this.prefs.autoNext);

      this.engineButtons.forEach((btn) => {
        btn.addEventListener("click", () => {
          const next = btn.dataset.ttsEngine;
          if (next === this.prefs.engine) return;
          this.switchEngine(next, true);
        });
      });

      this.btnToggle?.addEventListener("click", () => {
        if (!this.panelOpen) this.openAndPlay();
        else if (this.playing && !this.paused) this.pause();
        else if (this.paused) this.resume();
        else this.startFromCurrent();
      });

      this.btnPlay.addEventListener("click", () => {
        if (this.playing && !this.paused) this.pause();
        else if (this.paused) this.resume();
        else this.startFromCurrent();
      });

      this.btnPrev.addEventListener("click", () => this.stepBlock(-1));
      this.btnNext.addEventListener("click", () => this.stepBlock(1));
      this.btnStop.addEventListener("click", () => this.stop());
      this.btnClose.addEventListener("click", () => this.close());

      this.btnAutoNext.addEventListener("click", () => {
        this.prefs.autoNext = !this.prefs.autoNext;
        savePrefs(this.prefs);
        this.btnAutoNext.classList.toggle("active", this.prefs.autoNext);
      });

      this.selVoice.addEventListener("change", () => {
        if (this.prefs.engine === "edge") {
          this.prefs.edgeVoice = this.selVoice.value;
        } else if (this.prefs.engine === "mesm") {
          this.prefs.mesmVoice = this.selVoice.value;
        } else {
          this.prefs.miliVoice = Number(this.selVoice.value);
        }
        savePrefs(this.prefs);
        if (this.playing || this.paused) {
          const idx = Math.max(0, this.currentPlayingBlock >= 0 ? this.currentPlayingBlock : this.blockIndex);
          this.playFrom(idx);
        }
      });

      this.rangeSpeed.addEventListener("input", () => {
        this.prefs.speed = Number(this.rangeSpeed.value);
        this.valSpeed.textContent = this.prefs.speed.toFixed(1) + "×";
        savePrefs(this.prefs);
      });
      this.rangeSpeed.addEventListener("change", () => {
        if (this.playing && !this.paused) {
          const idx = Math.max(0, this.currentPlayingBlock >= 0 ? this.currentPlayingBlock : this.blockIndex);
          this.playFrom(idx);
        }
      });
    }

    syncEngineButtons() {
      this.engineButtons.forEach((b) => {
        b.classList.toggle("active", b.dataset.ttsEngine === this.prefs.engine);
      });
    }

    async loadEdgeVoices() {
      if (this.edgeVoicesLoaded) return;
      this.edgeVoicesLoaded = true;
      try {
        const res = await fetch("/api/tts/edge/voices", { cache: "no-store" });
        if (!res.ok) return;
        const data = await res.json();
        this.edgeAvailable = !!data.available;
        if (Array.isArray(data.voices) && data.voices.length) {
          this.edgeVoices = data.voices;
          if (!this.edgeVoices.some((v) => v.id === this.prefs.edgeVoice)) {
            this.prefs.edgeVoice = this.edgeVoices[0].id;
            savePrefs(this.prefs);
          }
          if (this.prefs.engine === "edge") this.populateVoices();
        }
        if (!this.edgeAvailable && this.prefs.engine === "edge") {
          this.switchEngine("mili", false, "服务端未安装 edge-tts，已切至本地 mili");
        }
      } catch {
        // Keep defaults; actual synthesis call will fallback cleanly if offline
      }
    }

    populateVoices() {
      this.selVoice.innerHTML = "";
      if (this.prefs.engine === "edge") {
        const groups = new Map();
        for (const v of this.edgeVoices) {
          const g = v.group || "";
          if (!groups.has(g)) groups.set(g, []);
          groups.get(g).push(v);
        }
        for (const [gName, items] of groups.entries()) {
          const parent = gName ? document.createElement("optgroup") : this.selVoice;
          if (gName) parent.label = gName;
          for (const v of items) {
            const opt = document.createElement("option");
            opt.value = v.id;
            opt.textContent = v.label;
            parent.appendChild(opt);
          }
          if (gName) this.selVoice.appendChild(parent);
        }
        if (this.edgeVoices.some((v) => v.id === this.prefs.edgeVoice)) {
          this.selVoice.value = this.prefs.edgeVoice;
        }
      } else if (this.prefs.engine === "mesm") {
        for (const v of MESM_VOICES) {
          const opt = document.createElement("option");
          opt.value = v.id;
          opt.textContent = v.label;
          this.selVoice.appendChild(opt);
        }
        this.selVoice.value = MESM_VOICES.some((v) => v.id === this.prefs.mesmVoice)
          ? this.prefs.mesmVoice
          : "hadley";
      } else {
        this.miliVoices.forEach((v, i) => {
          const opt = document.createElement("option");
          opt.value = String(i);
          opt.textContent = MILI_VOICE_LABELS[v] || v;
          this.selVoice.appendChild(opt);
        });
        this.selVoice.value = String(Math.min(this.prefs.miliVoice, this.miliVoices.length - 1));
      }
    }

    switchEngine(nextEngine, restartIfPlaying, noticeMsg = "") {
      this.prefs.engine = nextEngine;
      this.edgeFailStreak = 0;
      savePrefs(this.prefs);
      this.syncEngineButtons();
      this.populateVoices();
      const wasActive = this.playing || this.paused;
      const resumeIdx = Math.max(0, this.currentPlayingBlock >= 0 ? this.currentPlayingBlock : this.blockIndex);
      this.stopAudioOnly();
      if (restartIfPlaying && wasActive) {
        this.playFrom(resumeIdx);
      } else if (noticeMsg) {
        this.setStatus(noticeMsg, "idle");
      } else if (this.panelOpen) {
        const msg = nextEngine === "edge"
          ? "Edge 在线（中英混读）"
          : nextEngine === "mesm"
          ? "mesm 本地（纯离线英语）"
          : "mili 本地（纯离线中英双语）";
        this.setStatus(msg, "idle");
      }
    }

    setStatus(text, mode = "idle") {
      this.statusEl.textContent = text;
      this.dotEl.className = "tts-dot " + mode;
      const playIcon = this.btnPlay.querySelector(".tts-play-icon");
      const pauseIcon = this.btnPlay.querySelector(".tts-pause-icon");
      const showPause = this.playing && !this.paused;
      if (playIcon && pauseIcon) {
        playIcon.classList.toggle("hidden", showPause);
        pauseIcon.classList.toggle("hidden", !showPause);
      }
      this.btnToggle?.classList.toggle("active", this.panelOpen);
    }

    ensureAudioCtx() {
      if (!this.audioCtx) {
        const AC = window.AudioContext || window.webkitAudioContext;
        this.audioCtx = new AC();
      }
      if (this.audioCtx.state === "suspended" && !this.paused) {
        this.audioCtx.resume().catch(() => {});
      }
      return this.audioCtx;
    }

    engineTag() {
      return this.prefs.engine === "edge" ? "Edge" : this.prefs.engine === "mesm" ? "mesm" : "mili";
    }

    // ================= mesm-tts English Worker =================
    ensureMesmWorker() {
      if (this.mesmReady) return Promise.resolve();
      if (this.mesmLoading) {
        return new Promise((resolve, reject) => this.mesmResolvers.push({ resolve, reject }));
      }
      this.mesmLoading = true;
      this.setStatus("正在加载本地 mesm 英语引擎…", "loading");
      return new Promise((resolve, reject) => {
        this.mesmResolvers.push({ resolve, reject });
        this.mesmWorker = new Worker("/mesm/worker.js", { type: "module" });
        this.mesmWorker.onmessage = ({ data }) => this.handleMesmMessage(data);
        this.mesmWorker.onerror = (err) => {
          this.mesmLoading = false;
          this.setStatus("mesm 英语引擎加载失败", "error");
          const msg = err?.message || "mesm Worker error";
          while (this.mesmResolvers.length) this.mesmResolvers.shift().reject(new Error(msg));
        };
      });
    }

    handleMesmMessage(data) {
      if (data.type === "progress") {
        const pct = Math.min(100, Math.floor(data.done * 100));
        this.setStatus(`加载英语前端 ${pct}%`, "loading");
        return;
      }
      if (data.type === "ready") {
        this.mesmReady = true;
        this.mesmLoading = false;
        this.mesmSampleRate = data.sampleRate || 24000;
        while (this.mesmResolvers.length) this.mesmResolvers.shift().resolve();
        return;
      }
      if (data.type === "fetch") {
        if (data.id !== this.reqId || this.prefs.engine !== "mesm") return;
        const pct = Math.min(100, Math.floor(data.done * 100));
        this.setStatus(`加载音色 ${data.voice || ""} ${pct}%`, "loading");
        return;
      }
      if (data.type === "error") {
        if (data.id && data.id !== this.reqId) return;
        this.mesmLoading = false;
        this.synthBusy = false;
        this.setStatus(`合成出错：${data.message}`, "error");
        while (this.mesmResolvers.length) this.mesmResolvers.shift().reject(new Error(data.message));
        return;
      }
      if (data.id !== this.reqId || this.prefs.engine !== "mesm") return;

      if (data.type === "audio") {
        if (!this.playing) return;
        const ctx = this.ensureAudioCtx();
        const buf = ctx.createBuffer(1, data.audio.length, this.mesmSampleRate);
        buf.getChannelData(0).set(data.audio);
        this.scheduleAudioBuffer(this.synthIndex, buf);
        return;
      }
      if (data.type === "done") {
        this.synthBusy = false;
        if (!this.playing) return;
        const nextIdx = this.synthIndex + 1;
        if (nextIdx < this.blocks.length) this.scheduleNextBlockSoon(nextIdx);
        else this.checkChapterDrain();
      }
    }

    // ================= mili-tts Worker =================
    ensureMiliWorker() {
      if (this.workerReady) return Promise.resolve();
      if (this.workerLoading) {
        return new Promise((resolve, reject) => this.readyResolvers.push({ resolve, reject }));
      }
      this.workerLoading = true;
      this.setStatus("正在加载本地 mili 引擎…", "loading");
      return new Promise((resolve, reject) => {
        this.readyResolvers.push({ resolve, reject });
        this.worker = new Worker("/tts/worker.js", { type: "module" });
        this.worker.onmessage = ({ data }) => this.handleWorkerMessage(data);
        this.worker.onerror = (err) => {
          this.workerLoading = false;
          this.setStatus("本地引擎加载失败", "error");
          const msg = err?.message || "Worker error";
          while (this.readyResolvers.length) this.readyResolvers.shift().reject(new Error(msg));
        };
      });
    }

    handleWorkerMessage(data) {
      if (data.type === "progress") {
        const pct = Math.min(100, Math.floor(data.done * 100));
        this.setStatus(pct < 100 ? `加载本地模型 ${pct}%` : "初始化本地引擎…", "loading");
        return;
      }
      if (data.type === "ready") {
        this.workerReady = true;
        this.workerLoading = false;
        this.miliSampleRate = data.sampleRate || 24000;
        if (Array.isArray(data.voices) && data.voices.length) {
          this.miliVoices = data.voices;
          if (this.prefs.engine === "mili") this.populateVoices();
        }
        while (this.readyResolvers.length) this.readyResolvers.shift().resolve();
        return;
      }
      if (data.type === "fetch") {
        if (data.id !== this.reqId || this.prefs.engine !== "mili") return;
        const pct = Math.min(100, Math.floor(data.done * 100));
        this.setStatus(`加载音色 ${pct}%`, "loading");
        return;
      }
      if (data.type === "error") {
        if (data.id && data.id !== this.reqId) return;
        this.workerLoading = false;
        this.synthBusy = false;
        this.setStatus(`合成出错：${data.message}`, "error");
        while (this.readyResolvers.length) this.readyResolvers.shift().reject(new Error(data.message));
        return;
      }
      if (data.id !== this.reqId || this.prefs.engine !== "mili") return;

      if (data.type === "audio") {
        if (!this.playing) return;
        const ctx = this.ensureAudioCtx();
        const buf = ctx.createBuffer(1, data.audio.length, this.miliSampleRate);
        buf.getChannelData(0).set(data.audio);
        this.scheduleAudioBuffer(this.synthIndex, buf);
        return;
      }
      if (data.type === "done") {
        this.synthBusy = false;
        if (!this.playing) return;
        const nextIdx = this.synthIndex + 1;
        if (nextIdx < this.blocks.length) this.scheduleNextBlockSoon(nextIdx);
        else this.checkChapterDrain();
      }
    }

    // ================= Edge TTS Proxy =================
    async synthesizeEdgeBlock(idx, rid) {
      this.synthIndex = idx;
      this.synthBusy = true;
      const text = this.blocks[idx].text;
      const ctrl = new AbortController();
      this.edgeAbort = ctrl;

      try {
        const res = await fetch("/api/tts/edge", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            text,
            voice: this.prefs.edgeVoice,
            speed: this.prefs.speed,
          }),
          signal: ctrl.signal,
        });
        if (ctrl.signal.aborted || rid !== this.reqId || !this.playing || this.prefs.engine !== "edge") return;
        if (!res.ok) {
          let errMsg = `HTTP ${res.status}`;
          try {
            const j = await res.json();
            if (j.error) errMsg = j.error;
          } catch {}
          throw new Error(errMsg);
        }
        const arrBuf = await res.arrayBuffer();
        if (ctrl.signal.aborted || rid !== this.reqId || !this.playing) return;

        const ctx = this.ensureAudioCtx();
        const audioBuf = await ctx.decodeAudioData(arrBuf);
        if (rid !== this.reqId || !this.playing || this.prefs.engine !== "edge") return;

        this.edgeFailStreak = 0;
        this.synthBusy = false;
        this.scheduleAudioBuffer(idx, audioBuf);

        const nextIdx = idx + 1;
        if (nextIdx < this.blocks.length) this.scheduleNextBlockSoon(nextIdx);
        else this.checkChapterDrain();
      } catch (err) {
        if (err && err.name === "AbortError") return;
        if (rid !== this.reqId || !this.playing) return;
        this.synthBusy = false;
        this.edgeFailStreak += 1;
        console.warn("Edge TTS error:", err);
        if (this.edgeFailStreak >= 1) {
          // Gracefully fall back to offline mili-tts so listening isn't interrupted
          this.setStatus("Edge 在线不可用，自动切至本地 mili…", "loading");
          this.prefs.engine = "mili";
          savePrefs(this.prefs);
          this.syncEngineButtons();
          this.populateVoices();
          this.playFrom(idx);
        }
      } finally {
        if (this.edgeAbort === ctrl) this.edgeAbort = null;
      }
    }

    // ================= 共享音频排程与预取 =================
    startSyncLoop() {
      if (this.syncTimer) return;
      this.syncTimer = setInterval(() => this.syncHighlight(), 80);
    }

    stopSyncLoop() {
      if (this.syncTimer) {
        clearInterval(this.syncTimer);
        this.syncTimer = null;
      }
    }

    syncHighlight() {
      if (!this.playing || this.paused || !this.audioCtx) return;
      const t = this.audioCtx.currentTime;
      if (!this.blockTimeline.length) return;

      // Pick the block whose scheduled audio window contains `t`.
      // During the short silence gap between paragraphs, stay on the previous block.
      let activeIdx = -1;
      for (const entry of this.blockTimeline) {
        if (t >= entry.startAt && t < entry.endAt) {
          activeIdx = entry.blockIdx;
          break;
        }
        if (t >= entry.endAt) {
          activeIdx = entry.blockIdx;
        }
      }

      // Prune entries finished well in the past
      while (this.blockTimeline.length > 1 && this.blockTimeline[0].endAt < t - 0.5) {
        this.blockTimeline.shift();
      }

      if (activeIdx >= 0 && activeIdx !== this.currentPlayingBlock) {
        this.highlightBlock(activeIdx);
        const engTag = this.engineTag();
        this.setStatus(`${engTag} · 第 ${activeIdx + 1}/${this.blocks.length} 段`, "playing");
      }
    }

    scheduleNextBlockSoon(nextIdx) {
      const ctx = this.audioCtx;
      const ahead = ctx ? this.scheduledEnd - ctx.currentTime : 0;
      if (ahead > 8 || this.paused) {
        clearTimeout(this.prefetchTimer);
        this.prefetchTimer = setTimeout(() => {
          if (this.playing && !this.paused && this.synthIndex + 1 === nextIdx && !this.synthBusy) {
            this.synthesizeBlock(nextIdx);
          }
        }, 400);
        return;
      }
      this.synthesizeBlock(nextIdx);
    }

    scheduleAudioBuffer(blockIdx, audioBuf) {
      const ctx = this.ensureAudioCtx();
      const src = ctx.createBufferSource();
      src.buffer = audioBuf;
      src.connect(ctx.destination);

      const now = ctx.currentTime;
      const gap = this.scheduledEnd <= now + 0.02
        ? 0.03
        : (this.lastQueuedBlock !== blockIdx ? 0.34 : 0.14);
      const startAt = Math.max(now + 0.02, this.scheduledEnd + (this.scheduledEnd > now ? gap : 0));
      const endAt = startAt + audioBuf.duration;
      this.scheduledEnd = endAt;
      this.lastQueuedBlock = blockIdx;

      // Record exact audio-clock interval for this block
      const lastEntry = this.blockTimeline[this.blockTimeline.length - 1];
      if (lastEntry && lastEntry.blockIdx === blockIdx) {
        lastEntry.endAt = endAt;
      } else {
        this.blockTimeline.push({ blockIdx, startAt, endAt });
      }

      const prevCount = this.blockSourceCounts.get(blockIdx) || 0;
      this.blockSourceCounts.set(blockIdx, prevCount + 1);
      this.activeSources.add(src);

      const rid = this.reqId;
      src.onended = () => {
        this.activeSources.delete(src);
        const rem = (this.blockSourceCounts.get(blockIdx) || 1) - 1;
        if (rem <= 0) this.blockSourceCounts.delete(blockIdx);
        else this.blockSourceCounts.set(blockIdx, rem);

        if (this.playing && this.reqId === rid && !this.synthBusy && this.activeSources.size === 0) {
          this.checkChapterDrain();
        }
      };

      src.start(startAt);
      this.startSyncLoop();
    }

    synthesizeBlock(idx) {
      if (!this.playing || idx < 0 || idx >= this.blocks.length) return;
      if (this.prefs.engine === "edge") {
        this.synthesizeEdgeBlock(idx, this.reqId);
      } else if (this.prefs.engine === "mesm") {
        this.synthIndex = idx;
        this.synthBusy = true;
        this.mesmWorker.postMessage({
          type: "speak",
          id: this.reqId,
          text: this.blocks[idx].text,
          voice: this.prefs.mesmVoice || "hadley",
          speed: this.prefs.speed,
        });
      } else {
        this.synthIndex = idx;
        this.synthBusy = true;
        this.worker.postMessage({
          type: "speak",
          id: this.reqId,
          text: this.blocks[idx].text,
          voice: Math.min(this.prefs.miliVoice, this.miliVoices.length - 1),
          speed: this.prefs.speed,
          pitch: this.prefs.pitch,
        });
      }
    }

    checkChapterDrain() {
      if (!this.playing || this.synthBusy) return;
      if (this.activeSources.size > 0) return;
      if (this.synthIndex >= this.blocks.length - 1) {
        this.clearHighlight();
        this.playing = false;
        this.paused = false;
        if (this.prefs.autoNext && typeof this.hooks.onChapterEnd === "function") {
          this.setStatus("本节已读完，切换下一章…", "loading");
          this.hooks.onChapterEnd();
        } else {
          this.setStatus("本节已读完", "idle");
        }
      }
    }

    // ================= 章节与交互 =================
    refreshChapter(autoStart = false) {
      const doc = this.hooks.getFrameDoc();
      this.detachDocClick();
      this.clearHighlight();
      this.chapterDoc = doc;
      this.blocks = extractBlocks(doc);
      this.blockIndex = 0;
      this.currentPlayingBlock = -1;

      if (doc && this.panelOpen) {
        doc.body.classList.add("tts-panel-open");
        this.attachDocClick(doc);
      }

      if (autoStart && this.panelOpen) {
        if (this.blocks.length) {
          this.playFrom(0);
        } else if (this.prefs.autoNext && typeof this.hooks.onChapterEnd === "function") {
          this.setStatus("当前页无文字，跳过…", "loading");
          setTimeout(() => {
            if (this.panelOpen) this.hooks.onChapterEnd();
          }, 300);
        } else {
          this.setStatus("当前页无可朗读文字", "idle");
        }
      } else if (this.panelOpen) {
        this.setStatus(this.blocks.length ? `就绪 · 共 ${this.blocks.length} 段（点击任意段起读）` : "当前页无可朗读文字", "idle");
      }
    }

    attachDocClick(doc) {
      if (!doc) return;
      this.boundClickHandler = (e) => {
        if (!this.panelOpen) return;
        if (e.target.closest("a")) return;
        const sel = doc.getSelection?.();
        if (sel && String(sel).trim().length > 0) return;
        let cur = e.target;
        while (cur && cur !== doc.body) {
          const idx = this.blocks.findIndex((b) => b.el === cur);
          if (idx !== -1) {
            this.playFrom(idx);
            return;
          }
          cur = cur.parentElement;
        }
      };
      doc.addEventListener("click", this.boundClickHandler);
    }

    detachDocClick() {
      if (this.chapterDoc && this.boundClickHandler) {
        try {
          this.chapterDoc.removeEventListener("click", this.boundClickHandler);
          this.chapterDoc.body?.classList.remove("tts-panel-open");
        } catch {}
      }
      this.boundClickHandler = null;
    }

    highlightBlock(idx) {
      this.clearHighlight();
      const b = this.blocks[idx];
      if (!b || !b.el) return;
      this.currentPlayingBlock = idx;
      this.blockIndex = idx;
      b.el.classList.add("tts-active");
      try {
        const rect = b.el.getBoundingClientRect();
        const win = this.hooks.getFrameWin();
        if (win && (rect.top < 70 || rect.bottom > win.innerHeight - 110)) {
          b.el.scrollIntoView({ behavior: "smooth", block: "center" });
        }
      } catch {}
    }

    clearHighlight() {
      if (this.chapterDoc) {
        try {
          this.chapterDoc.querySelectorAll(".tts-active").forEach((el) => el.classList.remove("tts-active"));
        } catch {}
      }
    }

    findFirstVisibleBlock() {
      const win = this.hooks.getFrameWin();
      if (!win || !this.blocks.length) return 0;
      for (let i = 0; i < this.blocks.length; i++) {
        const r = this.blocks[i].el.getBoundingClientRect();
        if (r.bottom > 40) return i;
      }
      return 0;
    }

    async openAndPlay() {
      this.panelOpen = true;
      this.bar.classList.remove("hidden");
      document.body.classList.add("tts-open");
      this.refreshChapter(false);
      await this.loadEdgeVoices();
      await this.startFromCurrent();
    }

    async startFromCurrent() {
      const idx = this.currentPlayingBlock >= 0 ? this.currentPlayingBlock : this.findFirstVisibleBlock();
      await this.playFrom(idx);
    }

    async playFrom(idx) {
      if (!this.blocks.length) {
        this.refreshChapter(false);
        if (!this.blocks.length) {
          this.setStatus("当前页无可朗读文字", "idle");
          return;
        }
      }
      idx = Math.max(0, Math.min(idx, this.blocks.length - 1));
      this.stopAudioOnly();
      this.blockIndex = idx;
      this.currentPlayingBlock = idx;
      this.paused = false;
      this.playing = true;
      this.reqId += 1;
      this.lastQueuedBlock = -1;
      this.highlightBlock(idx);

      if (this.prefs.engine === "mili") {
        try {
          await this.ensureMiliWorker();
        } catch {
          this.playing = false;
          return;
        }
      } else if (this.prefs.engine === "mesm") {
        try {
          await this.ensureMesmWorker();
        } catch {
          this.playing = false;
          return;
        }
      }
      if (!this.playing) return;
      this.ensureAudioCtx();
      const engTag = this.engineTag();
      this.setStatus(`${engTag} 合成第 ${idx + 1}/${this.blocks.length} 段…`, "loading");
      this.synthesizeBlock(idx);
    }

    pause() {
      if (!this.playing || this.paused) return;
      this.paused = true;
      clearTimeout(this.prefetchTimer);
      this.stopSyncLoop();
      this.audioCtx?.suspend().catch(() => {});
      this.setStatus(`已暂停 · 第 ${Math.max(1, this.currentPlayingBlock + 1)}/${this.blocks.length} 段`, "paused");
    }

    resume() {
      if (!this.playing || !this.paused) return;
      this.paused = false;
      this.audioCtx?.resume().catch(() => {});
      this.startSyncLoop();
      const engTag = this.engineTag();
      this.setStatus(`${engTag} · 第 ${Math.max(1, this.currentPlayingBlock + 1)}/${this.blocks.length} 段`, "playing");
      if (!this.synthBusy && this.synthIndex + 1 < this.blocks.length) {
        this.scheduleNextBlockSoon(this.synthIndex + 1);
      }
    }

    stepBlock(delta) {
      if (!this.blocks.length) return;
      const base = this.currentPlayingBlock >= 0 ? this.currentPlayingBlock : this.blockIndex;
      const target = Math.max(0, Math.min(this.blocks.length - 1, base + delta));
      this.playFrom(target);
    }

    stopAudioOnly() {
      clearTimeout(this.prefetchTimer);
      this.stopSyncLoop();
      this.blockTimeline = [];
      if (this.edgeAbort) {
        try { this.edgeAbort.abort(); } catch {}
        this.edgeAbort = null;
      }
      if (this.worker && this.workerReady) {
        this.worker.postMessage({ type: "stop" });
      }
      if (this.mesmWorker && this.mesmReady) {
        this.mesmWorker.postMessage({ type: "stop" });
      }
      for (const src of this.activeSources) {
        try { src.onended = null; src.stop(); } catch {}
      }
      this.activeSources.clear();
      this.blockSourceCounts.clear();
      this.synthBusy = false;
      if (this.audioCtx) {
        this.scheduledEnd = this.audioCtx.currentTime;
        if (this.audioCtx.state === "suspended") {
          this.audioCtx.resume().catch(() => {});
        }
      }
    }

    stop() {
      this.reqId += 1;
      this.playing = false;
      this.paused = false;
      this.stopAudioOnly();
      this.clearHighlight();
      this.setStatus(this.blocks.length ? `已停止 · 共 ${this.blocks.length} 段` : "已停止", "idle");
    }

    close() {
      this.stop();
      this.detachDocClick();
      this.panelOpen = false;
      this.bar.classList.add("hidden");
      document.body.classList.remove("tts-open");
      this.btnToggle?.classList.remove("active");
    }

    isActive() {
      return this.panelOpen && (this.playing || this.paused);
    }
  }

  return ReaderTTS;
})();
