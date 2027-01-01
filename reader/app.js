(() => {
  "use strict";

  const PREFS_KEY = "epub_shelf_prefs_v1";
  const PROGRESS_PREFIX = "epub_shelf_prog_";
  const BM_PREFIX = "epub_shelf_bm_";

  const THEMES = {
    light: { bg: "#ffffff", text: "#1e2022", muted: "#5c6169", border: "#e2e4e8", soft: "#f6f7f9", accent: "#6b1d2a", link: "#1a56a8", isDark: false },
    sepia: { bg: "#f8f3e8", text: "#342c22", muted: "#756856", border: "#dfd5c0", soft: "#efe7d6", accent: "#7a2d1d", link: "#7a3b1d", isDark: false },
    slate: { bg: "#ebeeef", text: "#22282d", muted: "#58626b", border: "#cbd2d7", soft: "#dfe4e7", accent: "#1d4b7a", link: "#1d4b7a", isDark: false },
    dark:  { bg: "#1b1e23", text: "#d4d8de", muted: "#8c95a3", border: "#303640", soft: "#242830", accent: "#e0848b", link: "#7ab0f5", isDark: true },
  };

  const FONT_STACKS = {
    book:  null,
    serif: '"Songti SC", "Noto Serif CJK SC", "Source Han Serif SC", "STSong", Georgia, serif',
    sans:  '-apple-system, BlinkMacSystemFont, "PingFang SC", "Noto Sans CJK SC", "Hiragino Sans GB", sans-serif',
    kaiti: '"LXGW WenKai Lite", "Kaiti SC", "STKaiti", "KaiTi", serif',
  };

  const DEFAULT_PREFS = {
    theme: "sepia",
    font: "book",
    fontSize: 18,
    lineHeight: 1.8,
    maxWidth: 760,
  };

  const state = {
    prefs: loadPrefs(),
    books: [],
    currentBook: null,
    spineIndex: 0,
    pendingScrollRatio: null,
    pendingFragment: "",
    sidebarOpen: false,
    saveTimer: null,
    toastTimer: null,
    searchHighlight: "",
    ttsAutoAdvance: false,
  };

  let tts = null;

  const $ = (id) => document.getElementById(id);
  const shelfView = $("shelf-view");
  const readerView = $("reader-view");
  const bookGrid = $("book-grid");
  const frame = $("chapter-frame");
  const tocTree = $("toc-tree");
  const bookmarkList = $("bookmark-list");
  const searchResults = $("search-results");
  const searchStatus = $("search-status");
  const progressBar = $("reading-progress-bar");
  const footerStatus = $("footer-status");
  const settingsPopover = $("settings-popover");

  // ================= 存储工具 =================
  function loadPrefs() {
    try {
      return { ...DEFAULT_PREFS, ...JSON.parse(localStorage.getItem(PREFS_KEY) || "{}") };
    } catch {
      return { ...DEFAULT_PREFS };
    }
  }
  function savePrefs() {
    localStorage.setItem(PREFS_KEY, JSON.stringify(state.prefs));
  }
  function getProgress(bookId) {
    try {
      return JSON.parse(localStorage.getItem(PROGRESS_PREFIX + bookId) || "null");
    } catch {
      return null;
    }
  }
  function setProgress(bookId, data) {
    localStorage.setItem(PROGRESS_PREFIX + bookId, JSON.stringify(data));
    // Sync to server for cross-device reading (fire-and-forget)
    fetch(`/api/state/progress/${bookId}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(data),
    }).catch(() => {});
  }
  function getBookmarks(bookId) {
    try {
      return JSON.parse(localStorage.getItem(BM_PREFIX + bookId) || "[]");
    } catch {
      return [];
    }
  }
  function setBookmarks(bookId, list) {
    localStorage.setItem(BM_PREFIX + bookId, JSON.stringify(list));
    fetch(`/api/state/bookmarks/${bookId}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(list),
    }).catch(() => {});
  }
  async function syncStateFromServer() {
    try {
      const res = await fetch("/api/state", { cache: "no-store" });
      if (!res.ok) return;
      const remote = await res.json();
      if (remote && remote.progress && typeof remote.progress === "object") {
        for (const [bookId, rProg] of Object.entries(remote.progress)) {
          const lProg = getProgress(bookId);
          if (!lProg || (rProg.updatedAt || 0) > (lProg.updatedAt || 0)) {
            localStorage.setItem(PROGRESS_PREFIX + bookId, JSON.stringify(rProg));
          }
        }
      }
      if (remote && remote.bookmarks && typeof remote.bookmarks === "object") {
        for (const [bookId, rList] of Object.entries(remote.bookmarks)) {
          if (Array.isArray(rList) && rList.length) {
            localStorage.setItem(BM_PREFIX + bookId, JSON.stringify(rList));
          }
        }
      }
    } catch {
      // Offline / older server: continue with localStorage silently
    }
  }

  function showToast(msg) {
    const t = $("toast");
    t.textContent = msg;
    t.classList.remove("hidden");
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => t.classList.add("hidden"), 2000);
  }

  function fmtSize(bytes) {
    if (bytes >= 1024 * 1024) return (bytes / 1024 / 1024).toFixed(1) + " MB";
    return Math.max(1, Math.round(bytes / 1024)) + " KB";
  }

  function applyShellTheme() {
    document.documentElement.setAttribute("data-theme", state.prefs.theme);
    document.querySelectorAll(".sp-theme-btn").forEach((b) => {
      b.classList.toggle("active", b.dataset.themeSet === state.prefs.theme);
    });
    document.querySelectorAll("[data-font-set]").forEach((b) => {
      b.classList.toggle("active", b.dataset.fontSet === state.prefs.font);
    });
    document.querySelectorAll("[data-width-set]").forEach((b) => {
      b.classList.toggle("active", Number(b.dataset.widthSet) === Number(state.prefs.maxWidth));
    });
    $("val-fontsize").textContent = state.prefs.fontSize + "px";
    $("range-fontsize").value = state.prefs.fontSize;
    $("val-lineheight").textContent = Number(state.prefs.lineHeight).toFixed(2).replace(/\.?0+$/, "");
    $("range-lineheight").value = state.prefs.lineHeight;
    injectIframeStyle();
  }

  // ================= 书架 =================
  async function loadShelf() {
    try {
      const [res] = await Promise.all([
        fetch("/api/books", { cache: "no-store" }),
        syncStateFromServer(),
      ]);
      const data = await res.json();
      state.books = data.books || [];
      $("shelf-subtitle").textContent = `共 ${state.books.length} 本可阅读电子书 · 本地零复制直读`;
      renderShelf();
    } catch (err) {
      $("shelf-subtitle").textContent = "无法连接本地服务，请重新双击「打开书架.command」";
      console.error(err);
    }
  }

  function renderShelf() {
    bookGrid.innerHTML = "";
    if (!state.books.length) {
      bookGrid.innerHTML = '<p class="empty-hint">当前目录中没有找到 .epub 文件。</p>';
      return;
    }
    for (const book of state.books) {
      const prog = getProgress(book.id);
      const pct = prog ? Math.max(1, Math.min(100, Math.round((((prog.spineIndex || 0) + (prog.scrollRatio || 0)) / Math.max(1, book.chapterCount)) * 100))) : 0;

      const btn = document.createElement("button");
      btn.className = "book-card";
      btn.type = "button";
      btn.addEventListener("click", () => openBook(book.id));

      const coverHtml = book.coverUrl
        ? `<img src="${escapeAttr(book.coverUrl)}" alt="${escapeAttr(book.title)}" loading="lazy" />`
        : `<div class="cover-placeholder">${escapeHtml(book.title)}</div>`;

      const badgeText = prog ? `已读 ${pct}%` : "未读";

      btn.innerHTML = `
        <div class="cover-frame">
          ${coverHtml}
          <span class="card-badge">${badgeText}</span>
        </div>
        <div class="book-meta">
          <h2 class="book-title">${escapeHtml(book.title)}</h2>
          <p class="book-author">${escapeHtml(book.author || "未知作者")}</p>
          <p class="book-stats">${book.chapterCount} 章 · ${fmtSize(book.size)}</p>
          ${prog ? `<div class="card-progress"><div class="card-progress-fill" style="width:${pct}%"></div></div>` : ""}
        </div>
      `;
      bookGrid.appendChild(btn);
    }
  }

  function showShelf() {
    if (tts) tts.close();
    saveCurrentProgressNow();
    state.currentBook = null;
    document.body.classList.remove("sidebar-open");
    state.sidebarOpen = false;
    settingsPopover.classList.add("hidden");
    readerView.classList.remove("active");
    shelfView.classList.add("active");
    document.title = "本地书架 · EPUB 阅读器";
    if (location.hash) history.replaceState(null, "", location.pathname);
    loadShelf();
  }

  // ================= 阅读器 =================
  async function openBook(bookId, opts = {}) {
    try {
      const res = await fetch(`/api/book/${bookId}/meta`, { cache: "no-store" });
      if (!res.ok) throw new Error("Book load failed");
      const meta = await res.json();
      state.currentBook = meta;
      state.searchHighlight = "";

      shelfView.classList.remove("active");
      readerView.classList.add("active");
      $("reader-book-title").textContent = meta.title;
      document.title = `${meta.title} · 本地书架`;
      searchResults.innerHTML = "";
      searchStatus.textContent = "";
      $("search-input").value = "";

      renderToc(meta.toc);
      renderBookmarks();

      // Determine starting chapter & scroll position
      let startIdx = 0;
      let startScroll = 0;
      let startFrag = "";

      if (typeof opts.spineIndex === "number") {
        startIdx = clamp(opts.spineIndex, 0, meta.spine.length - 1);
        startScroll = opts.scrollRatio || 0;
        startFrag = opts.fragment || "";
      } else {
        const prog = getProgress(bookId);
        if (prog && typeof prog.spineIndex === "number" && prog.spineIndex < meta.spine.length) {
          startIdx = prog.spineIndex;
          startScroll = prog.scrollRatio || 0;
        }
      }

      loadChapter(startIdx, { scrollRatio: startScroll, fragment: startFrag });
    } catch (err) {
      showToast("打开书籍失败");
      console.error(err);
    }
  }

  function loadChapter(index, opts = {}) {
    const book = state.currentBook;
    if (!book || !book.spine.length) return;
    index = clamp(index, 0, book.spine.length - 1);
    state.spineIndex = index;
    state.pendingScrollRatio = typeof opts.scrollRatio === "number" ? opts.scrollRatio : 0;
    state.pendingFragment = opts.fragment || "";

    const sp = book.spine[index];
    $("reader-chapter-title").textContent = sp.title || "";
    $("btn-prev").disabled = index <= 0;
    $("btn-next").disabled = index >= book.spine.length - 1;

    updateTocHighlight(index);
    updateBookmarkIcon();
    updateFooterProgress(state.pendingScrollRatio || 0);

    // Update URL hash so browser reload stays on the same chapter
    const hash = `#book=${book.id}&ch=${index}`;
    if (location.hash !== hash) {
      history.replaceState(null, "", hash);
    }

    const encodedPath = sp.href.split("/").map(encodeURIComponent).join("/");
    frame.src = `/epub/${book.id}/${encodedPath}`;
  }

  // ================= Iframe 渲染增强与样式注入 =================
  function buildOverrideCSS(isCover) {
    const th = THEMES[state.prefs.theme] || THEMES.sepia;
    const fontFamily = FONT_STACKS[state.prefs.font];
    const fs = state.prefs.fontSize;
    const lh = state.prefs.lineHeight;
    const mw = state.prefs.maxWidth;

    if (isCover) {
      return `
        html, body {
          margin: 0 !important;
          padding: 16px !important;
          min-height: 100vh !important;
          background: ${th.bg} !important;
          display: flex !important;
          align-items: center !important;
          justify-content: center !important;
          box-sizing: border-box !important;
        }
        body > div, .cover-wrap {
          margin: 0 !important;
          padding: 0 !important;
          max-width: 100% !important;
          text-align: center !important;
          height: auto !important;
        }
        img {
          max-height: calc(100vh - 48px) !important;
          max-width: 100% !important;
          width: auto !important;
          height: auto !important;
          display: block !important;
          margin: 0 auto !important;
          box-shadow: 0 10px 30px rgba(0,0,0,${th.isDark ? 0.55 : 0.18}) !important;
          border-radius: 6px !important;
        }
      `;
    }

    const fontRule = fontFamily ? `font-family: ${fontFamily} !important;` : "";
    const wenkaiFace = state.prefs.font === "kaiti"
      ? `
        @font-face {
          font-family: "LXGW WenKai Lite";
          src: url("/fonts/LXGWWenKaiLite-Regular.ttf") format("truetype");
          font-weight: 400;
          font-style: normal;
          font-display: swap;
        }
        @font-face {
          font-family: "LXGW WenKai Lite";
          src: url("/fonts/LXGWWenKaiLite-Medium.ttf") format("truetype");
          font-weight: 500 800;
          font-style: normal;
          font-display: swap;
        }
      `
      : "";
    const darkRules = th.isDark
      ? `
        h1, h2, h3, h4, h5, h6 {
          color: #eef1f5 !important;
        }
        header.chapter-head h1, header.part-head h1, header.rule-head h1,
        section.tendency-head h2, .tendency-label, .qa-title, .part-kicker,
        .rule-num, .rule-tag, h2.info-head, h2.sub-head, .action-title,
        .brief-tag, .toc-num, p.lead-blue {
          color: ${th.accent} !important;
        }
        blockquote, aside.rule-box, aside.action-box, aside.brief-card,
        div.qa-box, .fig-title, table.payoff thead th, table.payoff tbody th,
        td.cell-light, div.boss-1 {
          background-color: ${th.soft} !important;
          color: ${th.text} !important;
          border-color: ${th.accent} !important;
        }
        blockquote p, aside p, p.qa-question, dl.glossary dt, dl.glossary dd,
        table.payoff td, table.data-table th, table.data-table td,
        table.timeline td, table.week-tasks td, table.matrix th, .fig-label {
          color: ${th.text} !important;
        }
        table.payoff td.eq {
          background-color: #3d2428 !important;
          color: #f3a1a8 !important;
        }
        td.cell-navy, div.boss-2, section.summary-panel {
          background-color: #20325d !important;
          color: #eef2ff !important;
        }
        td.cell-dark, div.boss-3 {
          background-color: #101216 !important;
          color: #e4e7ec !important;
        }
        table th, table td, hr, header.chapter-head, header.part-head, header.rule-head {
          border-color: ${th.border} !important;
        }
        p.muted, .chapter-sub, .tendency-sub, figcaption, .fig-note, footer {
          color: ${th.muted} !important;
        }
        img {
          filter: brightness(0.88) contrast(1.04);
          border-radius: 6px;
        }
        a { color: ${th.link} !important; }
      `
      : `
        a { color: ${th.link}; }
        a:hover { opacity: 0.82; }
      `;

    return `
      ${wenkaiFace}
      html {
        background: ${th.bg} !important;
        scroll-behavior: auto;
      }
      body {
        background: ${th.bg} !important;
        color: ${th.text} !important;
        ${fontRule}
        font-size: ${fs}px !important;
        line-height: ${lh} !important;
        max-width: ${mw}px !important;
        margin: 0 auto !important;
        padding: 40px 32px 84px !important;
        box-sizing: border-box !important;
        overflow-wrap: break-word !important;
      }
      p, li, dd, dt, blockquote {
        ${fontRule}
        line-height: ${lh} !important;
      }
      img, svg {
        max-width: 100% !important;
        height: auto !important;
      }
      figure {
        max-width: 100% !important;
      }
      table {
        max-width: 100% !important;
      }
      mark.shelf-hit {
        background: #f5d66b !important;
        color: #1a1a1a !important;
        padding: 0 2px;
        border-radius: 3px;
      }
      .tts-active {
        background: ${th.isDark ? "rgba(224, 132, 139, 0.16)" : "rgba(122, 45, 29, 0.09)"} !important;
        box-shadow: -3px 0 0 ${th.accent};
        border-radius: 4px;
        transition: background 0.18s ease;
      }
      body.tts-panel-open p, body.tts-panel-open li, body.tts-panel-open h1,
      body.tts-panel-open h2, body.tts-panel-open h3, body.tts-panel-open dd {
        cursor: pointer;
      }
      body.tts-panel-open p:hover:not(.tts-active),
      body.tts-panel-open li:hover:not(.tts-active) {
        background: ${th.isDark ? "rgba(255,255,255,0.035)" : "rgba(0,0,0,0.025)"};
        border-radius: 3px;
      }
      ${darkRules}
      @media (max-width: 640px) {
        body {
          padding: 24px 18px 64px !important;
        }
      }
    `;
  }

  function detectCoverPage(doc) {
    if (!doc || !doc.body) return false;
    if (doc.body.classList.contains("cover-page")) return true;
    const textLen = (doc.body.innerText || "").trim().length;
    const imgs = doc.body.querySelectorAll("img, svg");
    return textLen < 20 && imgs.length === 1;
  }

  function injectIframeStyle() {
    let doc;
    try {
      doc = frame.contentDocument;
    } catch {
      return;
    }
    if (!doc || !doc.head) return;
    let styleEl = doc.getElementById("__epub_shelf_style__");
    if (!styleEl) {
      styleEl = doc.createElement("style");
      styleEl.id = "__epub_shelf_style__";
      doc.head.appendChild(styleEl);
    }
    styleEl.textContent = buildOverrideCSS(detectCoverPage(doc));
  }

  function highlightQueryInDoc(doc, query) {
    if (!query || !doc || !doc.body) return;
    const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        const p = node.parentElement;
        if (!p || ["SCRIPT", "STYLE", "MARK"].includes(p.tagName)) return NodeFilter.FILTER_REJECT;
        return node.nodeValue.toLowerCase().includes(query.toLowerCase())
          ? NodeFilter.FILTER_ACCEPT
          : NodeFilter.FILTER_REJECT;
      },
    });
    const nodes = [];
    while (walker.nextNode()) nodes.push(walker.currentNode);
    const qLow = query.toLowerCase();
    let firstMark = null;
    for (const node of nodes.slice(0, 60)) {
      const txt = node.nodeValue;
      const frag = doc.createDocumentFragment();
      let pos = 0;
      let idx;
      while ((idx = txt.toLowerCase().indexOf(qLow, pos)) !== -1) {
        if (idx > pos) frag.appendChild(doc.createTextNode(txt.slice(pos, idx)));
        const mk = doc.createElement("mark");
        mk.className = "shelf-hit";
        mk.textContent = txt.slice(idx, idx + query.length);
        if (!firstMark) firstMark = mk;
        frag.appendChild(mk);
        pos = idx + query.length;
      }
      if (pos < txt.length) frag.appendChild(doc.createTextNode(txt.slice(pos)));
      node.parentNode.replaceChild(frag, node);
    }
    if (firstMark) {
      firstMark.scrollIntoView({ behavior: "smooth", block: "center" });
    }
  }

  frame.addEventListener("load", () => {
    let doc, win;
    try {
      doc = frame.contentDocument;
      win = frame.contentWindow;
    } catch {
      return;
    }
    if (!doc || !win || !state.currentBook) return;

    injectIframeStyle();

    // Update internal anchor & external link behavior
    doc.addEventListener("click", (e) => {
      // Close popover if user taps inside reading area
      settingsPopover.classList.add("hidden");

      const a = e.target.closest("a");
      if (!a) return;
      const rawHref = a.getAttribute("href");
      if (!rawHref) return;

      if (/^https?:\/\//i.test(rawHref) || rawHref.startsWith("mailto:")) {
        e.preventDefault();
        window.open(rawHref, "_blank", "noopener,noreferrer");
        return;
      }

      // Resolve internal EPUB link against current chapter path
      const resolved = new URL(rawHref, win.location.href);
      const match = decodeURIComponent(resolved.pathname).match(/^\/epub\/[a-f0-9]{10}\/(.+)$/);
      if (match) {
        const targetPath = match[1];
        const frag = resolved.hash ? decodeURIComponent(resolved.hash.slice(1)) : "";
        const targetIdx = state.currentBook.spine.findIndex((s) => s.href === targetPath);
        if (targetIdx !== -1 && targetIdx !== state.spineIndex) {
          e.preventDefault();
          loadChapter(targetIdx, { fragment: frag });
        } else if (targetIdx === state.spineIndex && frag) {
          e.preventDefault();
          const el = doc.getElementById(frag);
          if (el) el.scrollIntoView({ behavior: "smooth", block: "start" });
        }
      }
    });

    // Forward keyboard shortcuts from inside iframe
    doc.addEventListener("keydown", (e) => handleKeydown(e));

    // Track scroll progress smoothly
    const onScroll = () => {
      const ratio = getIframeScrollRatio();
      updateFooterProgress(ratio);
      scheduleSaveProgress(ratio);
    };
    win.addEventListener("scroll", onScroll, { passive: true });

    // Restore fragment / search highlight / saved scroll position
    if (state.searchHighlight) {
      const q = state.searchHighlight;
      state.searchHighlight = "";
      highlightQueryInDoc(doc, q);
    } else if (state.pendingFragment) {
      const frag = state.pendingFragment;
      state.pendingFragment = "";
      requestAnimationFrame(() => {
        const el = doc.getElementById(frag) || doc.getElementsByName(frag)[0];
        if (el) el.scrollIntoView({ behavior: "auto", block: "start" });
      });
    } else if (state.pendingScrollRatio && state.pendingScrollRatio > 0.01) {
      const r = state.pendingScrollRatio;
      state.pendingScrollRatio = 0;
      setTimeout(() => {
        const maxScroll = Math.max(0, doc.documentElement.scrollHeight - win.innerHeight);
        win.scrollTo(0, Math.round(maxScroll * r));
        updateFooterProgress(r);
      }, 60);
    } else {
      updateFooterProgress(0);
    }

    scheduleSaveProgress(getIframeScrollRatio());

    // Notify TTS controller about the newly loaded chapter
    if (tts) {
      const autoStart = state.ttsAutoAdvance;
      state.ttsAutoAdvance = false;
      tts.refreshChapter(autoStart);
    }
  });

  function getIframeScrollRatio() {
    try {
      const doc = frame.contentDocument;
      const win = frame.contentWindow;
      const maxScroll = doc.documentElement.scrollHeight - win.innerHeight;
      if (maxScroll <= 10) return 0;
      return clamp(win.scrollY / maxScroll, 0, 1);
    } catch {
      return 0;
    }
  }

  function updateFooterProgress(scrollRatio) {
    const book = state.currentBook;
    if (!book) return;
    const total = Math.max(1, book.spine.length);
    const overallPct = Math.min(100, Math.round(((state.spineIndex + scrollRatio) / total) * 100));
    progressBar.style.width = overallPct + "%";
    footerStatus.textContent = `第 ${state.spineIndex + 1} / ${total} 节 · ${overallPct}%`;
  }

  function scheduleSaveProgress(ratio) {
    clearTimeout(state.saveTimer);
    state.saveTimer = setTimeout(() => {
      if (!state.currentBook) return;
      const sp = state.currentBook.spine[state.spineIndex];
      setProgress(state.currentBook.id, {
        spineIndex: state.spineIndex,
        href: sp ? sp.href : "",
        chapterTitle: sp ? sp.title : "",
        scrollRatio: Number(ratio.toFixed(4)),
        updatedAt: Date.now(),
      });
    }, 250);
  }

  function saveCurrentProgressNow() {
    clearTimeout(state.saveTimer);
    if (!state.currentBook) return;
    const sp = state.currentBook.spine[state.spineIndex];
    setProgress(state.currentBook.id, {
      spineIndex: state.spineIndex,
      href: sp ? sp.href : "",
      chapterTitle: sp ? sp.title : "",
      scrollRatio: Number(getIframeScrollRatio().toFixed(4)),
      updatedAt: Date.now(),
    });
  }

  window.addEventListener("beforeunload", saveCurrentProgressNow);

  // ================= 目录树 =================
  function renderToc(items) {
    tocTree.innerHTML = "";
    buildTocNodes(items, tocTree, 0);
  }

  function buildTocNodes(items, container, depth) {
    for (const item of items) {
      const li = document.createElement("li");
      const hasChildren = item.children && item.children.length > 0;

      const row = document.createElement("div");
      row.className = "toc-row";

      const toggle = document.createElement("button");
      toggle.type = "button";
      toggle.className = hasChildren ? "toc-toggle" : "toc-toggle leaf";
      toggle.textContent = "▼";

      const link = document.createElement("button");
      link.type = "button";
      link.className = "toc-link" + (hasChildren ? " parent-item" : "");
      link.textContent = item.title;
      link.dataset.spineIndex = item.spineIndex;
      link.dataset.href = item.href || "";
      link.dataset.fragment = item.fragment || "";

      link.addEventListener("click", () => {
        if (item.spineIndex >= 0) {
          loadChapter(item.spineIndex, { fragment: item.fragment || "" });
          if (window.innerWidth <= 860) setSidebarOpen(false);
        } else if (hasChildren) {
          toggle.click();
        }
      });

      row.appendChild(toggle);
      row.appendChild(link);
      li.appendChild(row);

      if (hasChildren) {
        const subUl = document.createElement("ul");
        subUl.className = "toc-children";
        // For huge multi-volume books (like 李笑来作品集), collapse nested volumes by default
        const shouldCollapse = state.currentBook && state.currentBook.spine.length > 40 && depth === 0;
        if (shouldCollapse) {
          subUl.classList.add("collapsed");
          toggle.textContent = "▶";
        }
        toggle.addEventListener("click", () => {
          const collapsed = subUl.classList.toggle("collapsed");
          toggle.textContent = collapsed ? "▶" : "▼";
        });
        buildTocNodes(item.children, subUl, depth + 1);
        li.appendChild(subUl);
      }

      container.appendChild(li);
    }
  }

  function updateTocHighlight(spineIndex) {
    let activeEl = null;
    tocTree.querySelectorAll(".toc-link").forEach((el) => {
      const match = Number(el.dataset.spineIndex) === spineIndex && !el.dataset.fragment;
      el.classList.toggle("active", match);
      if (match && !activeEl) activeEl = el;
    });
    if (!activeEl) {
      tocTree.querySelectorAll(".toc-link").forEach((el) => {
        if (!activeEl && Number(el.dataset.spineIndex) === spineIndex) {
          el.classList.add("active");
          activeEl = el;
        }
      });
    }
    if (activeEl) {
      // Expand any collapsed ancestor lists
      let p = activeEl.closest("ul.toc-children");
      while (p) {
        p.classList.remove("collapsed");
        const prevToggle = p.parentElement?.querySelector(":scope > .toc-row > .toc-toggle");
        if (prevToggle) prevToggle.textContent = "▼";
        p = p.parentElement?.closest("ul.toc-children");
      }
      if (state.sidebarOpen) {
        activeEl.scrollIntoView({ block: "nearest" });
      }
    }
  }

  // ================= 书签 =================
  function isCurrentBookmarked() {
    if (!state.currentBook) return false;
    return getBookmarks(state.currentBook.id).some((b) => b.spineIndex === state.spineIndex);
  }

  function updateBookmarkIcon() {
    $("btn-bookmark").classList.toggle("active", isCurrentBookmarked());
  }

  function toggleBookmark() {
    if (!state.currentBook) return;
    const list = getBookmarks(state.currentBook.id);
    const ratio = Number(getIframeScrollRatio().toFixed(4));
    const existing = list.findIndex((b) => b.spineIndex === state.spineIndex);
    if (existing !== -1 && Math.abs(list[existing].scrollRatio - ratio) < 0.08) {
      list.splice(existing, 1);
      setBookmarks(state.currentBook.id, list);
      showToast("已移除书签");
    } else {
      const sp = state.currentBook.spine[state.spineIndex];
      list.unshift({
        id: Date.now().toString(36),
        spineIndex: state.spineIndex,
        title: sp ? sp.title : `第 ${state.spineIndex + 1} 节`,
        scrollRatio: ratio,
        createdAt: Date.now(),
      });
      setBookmarks(state.currentBook.id, list);
      showToast("已添加书签");
    }
    updateBookmarkIcon();
    renderBookmarks();
  }

  function renderBookmarks() {
    bookmarkList.innerHTML = "";
    if (!state.currentBook) return;
    const list = getBookmarks(state.currentBook.id);
    if (!list.length) {
      bookmarkList.innerHTML = '<li class="empty-hint">暂无书签，按 B 或点击上方按钮记录位置。</li>';
      return;
    }
    for (const bm of list) {
      const li = document.createElement("li");
      li.className = "bm-item";
      const pct = Math.round((bm.scrollRatio || 0) * 100);
      li.innerHTML = `
        <div class="bm-title">${escapeHtml(bm.title)}</div>
        <div class="bm-sub">本节 ${pct}% · ${new Date(bm.createdAt).toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })}</div>
        <button class="bm-del" type="button" title="删除">×</button>
      `;
      li.addEventListener("click", (e) => {
        if (e.target.classList.contains("bm-del")) return;
        loadChapter(bm.spineIndex, { scrollRatio: bm.scrollRatio || 0 });
        if (window.innerWidth <= 860) setSidebarOpen(false);
      });
      li.querySelector(".bm-del").addEventListener("click", () => {
        const next = getBookmarks(state.currentBook.id).filter((x) => x.id !== bm.id);
        setBookmarks(state.currentBook.id, next);
        renderBookmarks();
        updateBookmarkIcon();
      });
      bookmarkList.appendChild(li);
    }
  }

  // ================= 全文搜索 =================
  async function runSearch(query) {
    if (!state.currentBook) return;
    query = query.trim();
    searchResults.innerHTML = "";
    if (!query) {
      searchStatus.textContent = "请输入关键词";
      return;
    }
    searchStatus.textContent = "正在搜索全书…";
    try {
      const res = await fetch(`/api/book/${state.currentBook.id}/search?q=${encodeURIComponent(query)}`);
      const data = await res.json();
      const hits = data.results || [];
      if (!hits.length) {
        searchStatus.textContent = `未找到“${query}”`;
        return;
      }
      searchStatus.textContent = `找到 ${hits.length}${data.truncated ? "+" : ""} 处匹配`;
      for (const h of hits) {
        const li = document.createElement("li");
        li.className = "sr-item";
        const s = h.snippet;
        const m0 = h.matchStart;
        const m1 = m0 + h.matchLen;
        const snipHtml =
          escapeHtml(s.slice(0, m0)) +
          `<mark>${escapeHtml(s.slice(m0, m1))}</mark>` +
          escapeHtml(s.slice(m1));
        li.innerHTML = `
          <div class="sr-title">${escapeHtml(h.title)}</div>
          <div class="sr-snippet">${snipHtml}</div>
        `;
        li.addEventListener("click", () => {
          state.searchHighlight = query;
          loadChapter(h.spineIndex, { scrollRatio: 0 });
          if (window.innerWidth <= 860) setSidebarOpen(false);
        });
        searchResults.appendChild(li);
      }
    } catch (err) {
      searchStatus.textContent = "搜索失败";
      console.error(err);
    }
  }

  // ================= 侧边栏与事件 =================
  function setSidebarOpen(open, tabName) {
    state.sidebarOpen = open;
    document.body.classList.toggle("sidebar-open", open);
    $("btn-toc").classList.toggle("active", open && (!tabName || tabName === "toc"));
    if (tabName) switchSidebarTab(tabName);
    if (open && (!tabName || tabName === "toc")) {
      const active = tocTree.querySelector(".toc-link.active");
      if (active) active.scrollIntoView({ block: "nearest" });
    }
  }

  function switchSidebarTab(name) {
    document.querySelectorAll(".sb-tab").forEach((b) => b.classList.toggle("active", b.dataset.tab === name));
    document.querySelectorAll(".sb-pane").forEach((p) => p.classList.toggle("active", p.id === "tab-" + name));
    if (name === "search") {
      setTimeout(() => $("search-input").focus(), 50);
    }
  }

  function handleKeydown(e) {
    if (!state.currentBook) return;
    const tag = (e.target && e.target.tagName) || "";
    if (["INPUT", "TEXTAREA", "SELECT"].includes(tag)) {
      if (e.key === "Escape") {
        e.target.blur();
        setSidebarOpen(false);
      }
      return;
    }
    if (e.metaKey || e.ctrlKey || e.altKey) return;

    if (e.key === "ArrowLeft") {
      e.preventDefault();
      if (state.spineIndex > 0) loadChapter(state.spineIndex - 1);
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      if (state.spineIndex < state.currentBook.spine.length - 1) loadChapter(state.spineIndex + 1);
    } else if (e.key === "t" || e.key === "T") {
      e.preventDefault();
      setSidebarOpen(!state.sidebarOpen, "toc");
    } else if (e.key === "f" || e.key === "F" || e.key === "/") {
      e.preventDefault();
      setSidebarOpen(true, "search");
    } else if (e.key === "b" || e.key === "B") {
      e.preventDefault();
      toggleBookmark();
    } else if (e.key === "r" || e.key === "R") {
      e.preventDefault();
      if (tts) {
        if (!tts.panelOpen) tts.openAndPlay();
        else if (tts.playing && !tts.paused) tts.pause();
        else if (tts.paused) tts.resume();
        else tts.startFromCurrent();
      }
    } else if (e.key === " " && tts && tts.isActive()) {
      e.preventDefault();
      if (tts.paused) tts.resume();
      else tts.pause();
    } else if (e.key === "Escape") {
      if (!settingsPopover.classList.contains("hidden")) {
        settingsPopover.classList.add("hidden");
      } else if (state.sidebarOpen) {
        setSidebarOpen(false);
      } else if (document.fullscreenElement) {
        document.exitFullscreen();
      }
    }
  }

  // Bind UI controls
  document.addEventListener("keydown", handleKeydown);
  $("btn-refresh").addEventListener("click", () => {
    loadShelf();
    showToast("书架已刷新");
  });
  $("btn-back").addEventListener("click", showShelf);
  $("btn-toc").addEventListener("click", () => setSidebarOpen(!state.sidebarOpen, "toc"));
  $("btn-close-sidebar").addEventListener("click", () => setSidebarOpen(false));
  $("sidebar-backdrop").addEventListener("click", () => setSidebarOpen(false));
  $("btn-search").addEventListener("click", () => setSidebarOpen(true, "search"));
  $("btn-bookmark").addEventListener("click", toggleBookmark);
  $("btn-add-bm-panel").addEventListener("click", toggleBookmark);
  $("btn-prev").addEventListener("click", () => {
    if (state.currentBook && state.spineIndex > 0) loadChapter(state.spineIndex - 1);
  });
  $("btn-next").addEventListener("click", () => {
    if (state.currentBook && state.spineIndex < state.currentBook.spine.length - 1) loadChapter(state.spineIndex + 1);
  });
  $("btn-fullscreen").addEventListener("click", () => {
    if (!document.fullscreenElement) {
      document.documentElement.requestFullscreen?.();
    } else {
      document.exitFullscreen?.();
    }
  });
  $("btn-settings").addEventListener("click", (e) => {
    e.stopPropagation();
    settingsPopover.classList.toggle("hidden");
  });
  document.addEventListener("click", (e) => {
    if (!settingsPopover.contains(e.target) && !e.target.closest("#btn-settings")) {
      settingsPopover.classList.add("hidden");
    }
  });

  document.querySelectorAll(".sb-tab").forEach((b) => {
    b.addEventListener("click", () => switchSidebarTab(b.dataset.tab));
  });

  $("search-form").addEventListener("submit", (e) => {
    e.preventDefault();
    runSearch($("search-input").value);
  });

  // Prefs controls
  document.querySelectorAll("[data-theme-set]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.prefs.theme = btn.dataset.themeSet;
      savePrefs();
      applyShellTheme();
    });
  });
  document.querySelectorAll("[data-font-set]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.prefs.font = btn.dataset.fontSet;
      savePrefs();
      applyShellTheme();
    });
  });
  document.querySelectorAll("[data-width-set]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.prefs.maxWidth = Number(btn.dataset.widthSet);
      savePrefs();
      applyShellTheme();
    });
  });
  $("range-fontsize").addEventListener("input", (e) => {
    state.prefs.fontSize = Number(e.target.value);
    savePrefs();
    applyShellTheme();
  });
  $("btn-font-dec").addEventListener("click", () => {
    state.prefs.fontSize = clamp(state.prefs.fontSize - 1, 14, 28);
    savePrefs();
    applyShellTheme();
  });
  $("btn-font-inc").addEventListener("click", () => {
    state.prefs.fontSize = clamp(state.prefs.fontSize + 1, 14, 28);
    savePrefs();
    applyShellTheme();
  });
  $("range-lineheight").addEventListener("input", (e) => {
    state.prefs.lineHeight = Number(e.target.value);
    savePrefs();
    applyShellTheme();
  });

  // Helpers
  function clamp(v, lo, hi) {
    return Math.max(lo, Math.min(hi, v));
  }
  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }
  function escapeAttr(s) {
    return escapeHtml(s);
  }

  // Init TTS controller
  if (window.MiliReaderTTS) {
    tts = new window.MiliReaderTTS({
      getFrameDoc: () => {
        try { return frame.contentDocument; } catch { return null; }
      },
      getFrameWin: () => {
        try { return frame.contentWindow; } catch { return null; }
      },
      onChapterEnd: () => {
        if (state.currentBook && state.spineIndex < state.currentBook.spine.length - 1) {
          state.ttsAutoAdvance = true;
          loadChapter(state.spineIndex + 1, { scrollRatio: 0 });
        }
      },
    });
    tts.initDOM();
  }

  // Boot
  applyShellTheme();
  loadShelf().then(() => {
    const m = location.hash.match(/book=([a-f0-9]{10})(?:&ch=(\d+))?/);
    if (m) {
      openBook(m[1], m[2] !== undefined ? { spineIndex: Number(m[2]) } : {});
    }
  });
})();
