#!/usr/bin/env python3
"""Zero-dependency local EPUB 3 bookshelf & reader server.

Runs strictly on 127.0.0.1 using Python 3 standard library only.
Dynamically discovers all *.epub files in the parent directory,
streams chapter XHTML/CSS/images directly out of the ZIP archives
with zero redundant disk extraction, and provides fast full-text search.
"""

from __future__ import annotations

import argparse
import asyncio
from collections import OrderedDict
import hashlib
import html as html_mod
import json
import mimetypes
import posixpath
import re
import socket
import subprocess
import sys
import threading
import time
import urllib.parse
import urllib.request
import webbrowser
import zipfile
from dataclasses import dataclass, field
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Dict, List, Optional, Tuple
import xml.etree.ElementTree as ET

try:
    import edge_tts  # type: ignore
    HAS_EDGE_TTS = True
except ImportError:
    edge_tts = None
    HAS_EDGE_TTS = False

EDGE_VOICES: List[Dict[str, str]] = [
    # 中文
    {"id": "zh-CN-XiaoxiaoNeural", "label": "晓晓（女 · 温暖自然）", "group": "中文"},
    {"id": "zh-CN-YunxiNeural", "label": "云希（男 · 阳光讲述）", "group": "中文"},
    {"id": "zh-CN-YunjianNeural", "label": "云健（男 · 沉稳播讲）", "group": "中文"},
    {"id": "zh-CN-XiaoyiNeural", "label": "晓伊（女 · 清晰轻快）", "group": "中文"},
    {"id": "zh-CN-YunyangNeural", "label": "云扬（男 · 新闻专业）", "group": "中文"},
    {"id": "zh-CN-liaoning-XiaobeiNeural", "label": "晓北（女 · 东北亲切）", "group": "中文"},
    {"id": "zh-CN-shaanxi-XiaoniNeural", "label": "晓妮（女 · 陕西风味）", "group": "中文"},
    {"id": "zh-TW-HsiaoChenNeural", "label": "曉臻（女 · 台湾自然）", "group": "中文"},
    {"id": "zh-TW-YunJheNeural", "label": "雲哲（男 · 台湾稳重）", "group": "中文"},
    # 多语言（中英原生切换）
    {"id": "en-US-AvaMultilingualNeural", "label": "Ava 多语言（女 · 美式自然）", "group": "多语言"},
    {"id": "en-US-AndrewMultilingualNeural", "label": "Andrew 多语言（男 · 美式温暖）", "group": "多语言"},
    {"id": "en-US-EmmaMultilingualNeural", "label": "Emma 多语言（女 · 美式清晰）", "group": "多语言"},
    {"id": "en-US-BrianMultilingualNeural", "label": "Brian 多语言（男 · 美式沉稳）", "group": "多语言"},
    {"id": "en-AU-WilliamMultilingualNeural", "label": "William 多语言（男 · 澳式自然）", "group": "多语言"},
    # 英语
    {"id": "en-US-AvaNeural", "label": "Ava（女 · 美式自然）", "group": "英语"},
    {"id": "en-US-AndrewNeural", "label": "Andrew（男 · 美式温暖）", "group": "英语"},
    {"id": "en-US-EmmaNeural", "label": "Emma（女 · 美式清晰）", "group": "英语"},
    {"id": "en-US-BrianNeural", "label": "Brian（男 · 美式沉稳）", "group": "英语"},
    {"id": "en-US-AriaNeural", "label": "Aria（女 · 美式表达丰富）", "group": "英语"},
    {"id": "en-US-ChristopherNeural", "label": "Christopher（男 · 美式叙事）", "group": "英语"},
    {"id": "en-GB-HollieNeural", "label": "Hollie（女 · 英式自然）", "group": "英语"},
    {"id": "en-GB-OliverNeural", "label": "Oliver（男 · 英式沉稳）", "group": "英语"},
]
EDGE_VOICE_IDS = {v["id"] for v in EDGE_VOICES}

_EDGE_CACHE: "OrderedDict[Tuple[str, str, str], bytes]" = OrderedDict()
_EDGE_CACHE_LOCK = threading.Lock()
_EDGE_CACHE_MAX = 64


async def _edge_synth_async(text: str, voice: str, rate_str: str) -> bytes:
    comm = edge_tts.Communicate(text, voice, rate=rate_str)
    buf = bytearray()
    async for chunk in comm.stream():
        if chunk.get("type") == "audio":
            buf.extend(chunk["data"])
    if not buf:
        raise RuntimeError("Empty audio received from edge-tts")
    return bytes(buf)


def synthesize_edge_tts(text: str, voice: str, speed: float) -> Tuple[bytes, bool]:
    """Return (mp3_bytes, cache_hit)."""
    if not HAS_EDGE_TTS:
        raise RuntimeError("edge-tts 未安装")
    if voice not in EDGE_VOICE_IDS:
        raise ValueError(f"不支持的音色: {voice}")
    text = text.strip()
    if not text:
        raise ValueError("朗读文本为空")
    if len(text) > 3000:
        text = text[:3000]
    pct = max(-50, min(100, int(round((speed - 1.0) * 100))))
    rate_str = f"{pct:+d}%"
    key = (voice, rate_str, text)
    with _EDGE_CACHE_LOCK:
        hit = _EDGE_CACHE.get(key)
        if hit is not None:
            _EDGE_CACHE.move_to_end(key)
            return hit, True
    audio = asyncio.run(_edge_synth_async(text, voice, rate_str))
    with _EDGE_CACHE_LOCK:
        _EDGE_CACHE[key] = audio
        _EDGE_CACHE.move_to_end(key)
        while len(_EDGE_CACHE) > _EDGE_CACHE_MAX:
            _EDGE_CACHE.popitem(last=False)
    return audio, False

READER_DIR = Path(__file__).resolve().parent
BOOKS_DIR = READER_DIR.parent
DEFAULT_PORT = 8765

NS = {
    "c": "urn:oasis:names:tc:opendocument:xmlns:container",
    "opf": "http://www.idpf.org/2007/opf",
    "dc": "http://purl.org/dc/elements/1.1/",
    "xhtml": "http://www.w3.org/1999/xhtml",
    "epub": "http://www.idpf.org/2007/ops",
    "ncx": "http://www.daisy.org/z3986/2005/ncx/",
}

EXTRA_MIME = {
    ".xhtml": "text/html; charset=utf-8",  # Serve XHTML as text/html for smooth Chrome HTML5/CSS/JS behavior
    ".html": "text/html; charset=utf-8",
    ".htm": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".mjs": "application/javascript; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".woff": "font/woff",
    ".woff2": "font/woff2",
    ".ttf": "font/ttf",
    ".otf": "font/otf",
    ".ncx": "application/x-dtbncx+xml",
    ".wasm": "application/wasm",
    ".gguf": "application/octet-stream",
    ".pdn": "application/octet-stream",
    ".pdn5": "application/octet-stream",
    ".plx3": "application/octet-stream",
}


def strip_ns(tag: str) -> str:
    return tag.split("}", 1)[-1] if "}" in tag else tag


def norm_zip_path(path: str) -> str:
    path = urllib.parse.unquote(path).replace("\\", "/")
    path = posixpath.normpath(path.lstrip("/"))
    if path in ("", ".") or path.startswith("../") or "/../" in path or path == "..":
        return ""
    return path


def resolve_href(base_file: str, href: str) -> Tuple[str, str]:
    """Resolve relative href against base_file inside ZIP, returning (zip_path, fragment)."""
    if "#" in href:
        part, frag = href.split("#", 1)
    else:
        part, frag = href, ""
    if not part:
        return norm_zip_path(base_file), frag
    base_dir = posixpath.dirname(base_file)
    joined = posixpath.join(base_dir, urllib.parse.unquote(part))
    return norm_zip_path(joined), frag


def html_to_plain(raw_html: str) -> str:
    """Fast regex-based HTML -> plain text for search indexing."""
    # Drop style & script blocks
    s = re.sub(r"<(script|style)\b[^>]*>.*?</\1>", " ", raw_html, flags=re.IGNORECASE | re.DOTALL)
    # Strip tags
    s = re.sub(r"<[^>]+>", " ", s)
    s = html_mod.unescape(s)
    s = re.sub(r"\s+", " ", s).strip()
    return s


@dataclass
class BookEntry:
    slug: str
    path: Path
    mtime: float
    size: int
    title: str
    author: str
    description: str
    language: str
    layout: str  # 'reflowable' or 'pre-paginated'
    cover_zip_path: Optional[str]
    opf_path: str
    spine: List[Dict[str, str]]  # [{'id', 'href', 'title'}]
    toc: List[Dict]  # recursive [{'title', 'href', 'fragment', 'spineIndex', 'children'}]
    zip_names: set = field(default_factory=set)
    search_index: Optional[List[Tuple[int, str, str, str]]] = None  # (spine_idx, path, title, plain)
    lock: threading.Lock = field(default_factory=threading.Lock)


def parse_nav_ol(ol_el: ET.Element, nav_path: str, spine_map: Dict[str, int]) -> List[Dict]:
    items = []
    for child in ol_el:
        if strip_ns(child.tag) != "li":
            continue
        link = None
        sub_ol = None
        label_span = None
        for sub in child:
            t = strip_ns(sub.tag)
            if t == "a" and link is None:
                link = sub
            elif t == "span" and label_span is None:
                label_span = sub
            elif t == "ol" and sub_ol is None:
                sub_ol = sub
        title = ""
        href = ""
        frag = ""
        sp_idx = -1
        if link is not None:
            title = "".join(link.itertext()).strip()
            raw_href = link.attrib.get("href", "")
            if raw_href and not raw_href.startswith(("http://", "https://", "mailto:")):
                href, frag = resolve_href(nav_path, raw_href)
                sp_idx = spine_map.get(href, -1)
        elif label_span is not None:
            title = "".join(label_span.itertext()).strip()
        children = parse_nav_ol(sub_ol, nav_path, spine_map) if sub_ol is not None else []
        if title or children:
            items.append(
                {
                    "title": title or "(无标题)",
                    "href": href,
                    "fragment": frag,
                    "spineIndex": sp_idx,
                    "children": children,
                }
            )
    return items


def parse_ncx_navpoints(parent: ET.Element, ncx_path: str, spine_map: Dict[str, int]) -> List[Dict]:
    items = []
    for np in parent:
        if strip_ns(np.tag) != "navPoint":
            continue
        title = ""
        href = ""
        frag = ""
        sp_idx = -1
        for ch in np:
            t = strip_ns(ch.tag)
            if t == "navLabel":
                txt_el = next((x for x in ch if strip_ns(x.tag) == "text"), None)
                if txt_el is not None:
                    title = "".join(txt_el.itertext()).strip()
            elif t == "content":
                raw_src = ch.attrib.get("src", "")
                if raw_src:
                    href, frag = resolve_href(ncx_path, raw_src)
                    sp_idx = spine_map.get(href, -1)
        children = parse_ncx_navpoints(np, ncx_path, spine_map)
        items.append(
            {
                "title": title or "(无标题)",
                "href": href,
                "fragment": frag,
                "spineIndex": sp_idx,
                "children": children,
            }
        )
    return items


def flatten_toc_titles(toc: List[Dict], out: Dict[str, str]) -> None:
    for item in toc:
        if item["href"] and item["href"] not in out and item["title"]:
            out[item["href"]] = item["title"]
        if item["children"]:
            flatten_toc_titles(item["children"], out)


def load_epub(path: Path) -> BookEntry:
    stat = path.stat()
    slug = hashlib.sha1(path.name.encode("utf-8")).hexdigest()[:10]
    with zipfile.ZipFile(str(path), "r") as z:
        zip_names = set(z.namelist())
        container = ET.fromstring(z.read("META-INF/container.xml"))
        rf = container.find(".//c:rootfile", NS)
        if rf is None:
            raise ValueError(f"{path.name}: missing rootfile in container.xml")
        opf_path = norm_zip_path(rf.attrib["full-path"])
        opf_dir = posixpath.dirname(opf_path)
        opf_bytes = z.read(opf_path)
        opf = ET.fromstring(opf_bytes)

        title = (opf.findtext(".//dc:title", "", NS) or path.stem).strip()
        creators = [el.text.strip() for el in opf.findall(".//dc:creator", NS) if el.text and el.text.strip()]
        author = "、".join(creators) if creators else ""
        description = (opf.findtext(".//dc:description", "", NS) or "").strip()
        language = (opf.findtext(".//dc:language", "zh-CN", NS) or "zh-CN").strip()

        layout = "reflowable"
        for meta in opf.findall(".//opf:metadata/opf:meta", NS):
            if meta.attrib.get("property") == "rendition:layout" and (meta.text or "").strip() == "pre-paginated":
                layout = "pre-paginated"

        manifest: Dict[str, Dict[str, str]] = {}
        cover_zip_path: Optional[str] = None
        nav_zip_path: Optional[str] = None
        ncx_zip_path: Optional[str] = None
        cover_meta_id: Optional[str] = None

        for meta in opf.findall(".//opf:metadata/opf:meta", NS):
            if meta.attrib.get("name") == "cover":
                cover_meta_id = meta.attrib.get("content")

        for it in opf.findall(".//opf:manifest/opf:item", NS):
            iid = it.attrib.get("id", "")
            href = it.attrib.get("href", "")
            mtype = it.attrib.get("media-type", "")
            props = it.attrib.get("properties", "").split()
            full = norm_zip_path(posixpath.join(opf_dir, urllib.parse.unquote(href)))
            manifest[iid] = {"href": full, "media-type": mtype}
            if "cover-image" in props:
                cover_zip_path = full
            if "nav" in props:
                nav_zip_path = full
            if mtype == "application/x-dtbncx+xml":
                ncx_zip_path = full

        if not cover_zip_path and cover_meta_id and cover_meta_id in manifest:
            cover_zip_path = manifest[cover_meta_id]["href"]

        spine_el = opf.find(".//opf:spine", NS)
        spine_toc_id = spine_el.attrib.get("toc") if spine_el is not None else None
        if not ncx_zip_path and spine_toc_id and spine_toc_id in manifest:
            ncx_zip_path = manifest[spine_toc_id]["href"]

        spine: List[Dict[str, str]] = []
        spine_map: Dict[str, int] = {}
        if spine_el is not None:
            for idx, ir in enumerate(spine_el.findall("opf:itemref", NS)):
                idref = ir.attrib.get("idref", "")
                if idref in manifest:
                    href = manifest[idref]["href"]
                    if href in zip_names:
                        spine_map[href] = len(spine)
                        spine.append({"id": idref, "href": href, "title": ""})

        # Parse TOC (prefer EPUB 3 nav.xhtml, fallback to toc.ncx, fallback to spine)
        toc: List[Dict] = []
        if nav_zip_path and nav_zip_path in zip_names:
            try:
                nav_root = ET.fromstring(z.read(nav_zip_path))
                toc_nav = None
                for el in nav_root.iter():
                    if strip_ns(el.tag) == "nav":
                        ep_type = el.attrib.get("{http://www.idpf.org/2007/ops}type", "")
                        if "toc" in ep_type.split() or el.attrib.get("id") == "toc":
                            toc_nav = el
                            break
                if toc_nav is not None:
                    ol = next((x for x in toc_nav.iter() if strip_ns(x.tag) == "ol"), None)
                    if ol is not None:
                        toc = parse_nav_ol(ol, nav_zip_path, spine_map)
            except Exception:
                toc = []

        if not toc and ncx_zip_path and ncx_zip_path in zip_names:
            try:
                ncx_root = ET.fromstring(z.read(ncx_zip_path))
                nav_map = next((x for x in ncx_root if strip_ns(x.tag) == "navMap"), None)
                if nav_map is not None:
                    toc = parse_ncx_navpoints(nav_map, ncx_zip_path, spine_map)
            except Exception:
                toc = []

        # Backfill spine titles from TOC
        title_map: Dict[str, str] = {}
        flatten_toc_titles(toc, title_map)
        for sp in spine:
            if sp["href"] in title_map:
                sp["title"] = title_map[sp["href"]]
            else:
                sp["title"] = posixpath.basename(sp["href"])

        if not toc:
            toc = [
                {"title": sp["title"], "href": sp["href"], "fragment": "", "spineIndex": i, "children": []}
                for i, sp in enumerate(spine)
            ]

    return BookEntry(
        slug=slug,
        path=path,
        mtime=stat.st_mtime,
        size=stat.st_size,
        title=title,
        author=author,
        description=description,
        language=language,
        layout=layout,
        cover_zip_path=cover_zip_path if (cover_zip_path and cover_zip_path in zip_names) else None,
        opf_path=opf_path,
        spine=spine,
        toc=toc,
        zip_names=zip_names,
    )


class Library:
    def __init__(self, books_dir: Path) -> None:
        self.books_dir = books_dir
        self._cache: Dict[str, BookEntry] = {}
        self._lock = threading.Lock()

    def scan(self) -> List[BookEntry]:
        with self._lock:
            current_slugs = set()
            entries = []
            for p in sorted(self.books_dir.glob("*.epub")):
                slug = hashlib.sha1(p.name.encode("utf-8")).hexdigest()[:10]
                current_slugs.add(slug)
                st = p.stat()
                cached = self._cache.get(slug)
                if cached and cached.mtime == st.st_mtime and cached.size == st.st_size:
                    entries.append(cached)
                    continue
                try:
                    entry = load_epub(p)
                    self._cache[slug] = entry
                    entries.append(entry)
                except Exception as exc:
                    print(f"[WARN] 跳过无法解析的 EPUB: {p.name}: {exc}", file=sys.stderr)
            # Prune removed files
            for dead in set(self._cache.keys()) - current_slugs:
                del self._cache[dead]
            return entries

    def get(self, slug: str) -> Optional[BookEntry]:
        with self._lock:
            entry = self._cache.get(slug)
            if entry and entry.path.exists():
                st = entry.path.stat()
                if st.st_mtime == entry.mtime and st.st_size == entry.size:
                    return entry
        self.scan()
        with self._lock:
            return self._cache.get(slug)

    def ensure_search_index(self, entry: BookEntry) -> List[Tuple[int, str, str, str]]:
        with entry.lock:
            if entry.search_index is not None:
                return entry.search_index
            idx_list: List[Tuple[int, str, str, str]] = []
            with zipfile.ZipFile(str(entry.path), "r") as z:
                for i, sp in enumerate(entry.spine):
                    try:
                        raw = z.read(sp["href"]).decode("utf-8", errors="ignore")
                        plain = html_to_plain(raw)
                        if plain:
                            idx_list.append((i, sp["href"], sp["title"], plain))
                    except Exception:
                        continue
            entry.search_index = idx_list
            return idx_list


LIBRARY = Library(BOOKS_DIR)
STATE_FILE = READER_DIR / "state.json"
_STATE_LOCK = threading.Lock()


def load_state() -> Dict:
    with _STATE_LOCK:
        if not STATE_FILE.exists():
            return {"progress": {}, "bookmarks": {}}
        try:
            data = json.loads(STATE_FILE.read_text(encoding="utf-8"))
            if not isinstance(data, dict):
                return {"progress": {}, "bookmarks": {}}
            data.setdefault("progress", {})
            data.setdefault("bookmarks", {})
            return data
        except Exception:
            return {"progress": {}, "bookmarks": {}}


def _save_state_locked(data: Dict) -> None:
    tmp = STATE_FILE.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    tmp.replace(STATE_FILE)


def update_progress_state(book_id: str, prog: Dict) -> Dict:
    with _STATE_LOCK:
        try:
            data = json.loads(STATE_FILE.read_text(encoding="utf-8")) if STATE_FILE.exists() else {}
        except Exception:
            data = {}
        data.setdefault("progress", {})
        data.setdefault("bookmarks", {})
        cur = data["progress"].get(book_id)
        new_ts = int(prog.get("updatedAt") or 0)
        cur_ts = int(cur.get("updatedAt") or 0) if isinstance(cur, dict) else -1
        if new_ts >= cur_ts:
            data["progress"][book_id] = {
                "spineIndex": int(prog.get("spineIndex") or 0),
                "href": str(prog.get("href") or ""),
                "chapterTitle": str(prog.get("chapterTitle") or ""),
                "scrollRatio": float(prog.get("scrollRatio") or 0.0),
                "updatedAt": new_ts or int(time.time() * 1000),
            }
            _save_state_locked(data)
        return data["progress"].get(book_id, {})


def update_bookmarks_state(book_id: str, items: List) -> List:
    with _STATE_LOCK:
        try:
            data = json.loads(STATE_FILE.read_text(encoding="utf-8")) if STATE_FILE.exists() else {}
        except Exception:
            data = {}
        data.setdefault("progress", {})
        data.setdefault("bookmarks", {})
        cleaned = []
        for bm in items[:200]:
            if isinstance(bm, dict):
                cleaned.append(
                    {
                        "id": str(bm.get("id") or ""),
                        "spineIndex": int(bm.get("spineIndex") or 0),
                        "title": str(bm.get("title") or ""),
                        "scrollRatio": float(bm.get("scrollRatio") or 0.0),
                        "createdAt": int(bm.get("createdAt") or int(time.time() * 1000)),
                    }
                )
        data["bookmarks"][book_id] = cleaned
        _save_state_locked(data)
        return cleaned


def detect_lan_ips() -> List[str]:
    ips: List[str] = []
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.connect(("8.8.8.8", 80))
            ip = s.getsockname()[0]
            if ip and not ip.startswith("127."):
                ips.append(ip)
    except Exception:
        pass
    if not ips:
        try:
            for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
                ip = info[4][0]
                if ip and not ip.startswith("127.") and ip not in ips:
                    ips.append(ip)
        except Exception:
            pass
    return ips


def guess_mime(zip_path: str) -> str:
    ext = posixpath.splitext(zip_path)[1].lower()
    if ext in EXTRA_MIME:
        return EXTRA_MIME[ext]
    mt, _ = mimetypes.guess_type(zip_path)
    return mt or "application/octet-stream"


class ShelfHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, format: str, *args) -> None:
        # Quiet normal asset requests for clean terminal window
        return

    def _send_bytes(self, body: bytes, content_type: str, status: int = 200, cache: str = "no-cache") -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", cache)
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def _send_json(self, obj, status: int = 200) -> None:
        raw = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self._send_bytes(raw, "application/json; charset=utf-8", status=status)

    def do_HEAD(self) -> None:
        self.do_GET()

    def do_PUT(self) -> None:
        parsed = urllib.parse.urlparse(self.path)
        route = urllib.parse.unquote(parsed.path)
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if length <= 0 or length > 262144:
                self._send_json({"error": "请求体大小无效"}, 400)
                return
            payload = json.loads(self.rfile.read(length).decode("utf-8"))
        except Exception as exc:
            self._send_json({"error": f"无效 JSON: {exc}"}, 400)
            return

        m = re.match(r"^/api/state/progress/([a-f0-9]{10})$", route)
        if m and isinstance(payload, dict):
            saved = update_progress_state(m.group(1), payload)
            self._send_json({"ok": True, "progress": saved})
            return

        m = re.match(r"^/api/state/bookmarks/([a-f0-9]{10})$", route)
        if m and isinstance(payload, list):
            saved = update_bookmarks_state(m.group(1), payload)
            self._send_json({"ok": True, "bookmarks": saved})
            return

        self._send_bytes(b"Not Found", "text/plain; charset=utf-8", 404)

    def do_POST(self) -> None:
        parsed = urllib.parse.urlparse(self.path)
        route = urllib.parse.unquote(parsed.path)
        if route == "/api/tts/edge":
            try:
                length = int(self.headers.get("Content-Length", "0"))
                if length <= 0 or length > 65536:
                    self._send_json({"error": "请求体大小无效"}, 400)
                    return
                payload = json.loads(self.rfile.read(length).decode("utf-8"))
                text = str(payload.get("text", ""))
                voice = str(payload.get("voice", EDGE_VOICES[0]["id"]))
                speed = float(payload.get("speed", 1.0))
                self._handle_edge_tts(text, voice, speed)
            except ValueError as exc:
                self._send_json({"error": str(exc)}, 400)
            except Exception as exc:
                self._send_json({"error": f"Edge TTS 合成失败: {exc}"}, 502)
            return
        self._send_bytes(b"Not Found", "text/plain; charset=utf-8", 404)

    def _handle_edge_tts(self, text: str, voice: str, speed: float) -> None:
        if not HAS_EDGE_TTS:
            self._send_json({"error": "当前 Python 环境未安装 edge-tts"}, 503)
            return
        try:
            mp3, cached = synthesize_edge_tts(text, voice, speed)
        except ValueError as exc:
            self._send_json({"error": str(exc)}, 400)
            return
        except Exception as exc:
            self._send_json({"error": f"Edge TTS 请求失败: {exc}"}, 502)
            return
        self.send_response(200)
        self.send_header("Content-Type", "audio/mpeg")
        self.send_header("Content-Length", str(len(mp3)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-TTS-Cache", "HIT" if cached else "MISS")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(mp3)

    def do_GET(self) -> None:
        parsed = urllib.parse.urlparse(self.path)
        route = urllib.parse.unquote(parsed.path)
        qs = urllib.parse.parse_qs(parsed.query)

        # 1. Health check (used by launcher to avoid duplicate servers)
        if route == "/api/health":
            self._send_json({"status": "epub-shelf-ok", "booksDir": str(BOOKS_DIR), "edgeTts": HAS_EDGE_TTS})
            return

        # 1a. Cross-device reading progress & bookmarks state
        if route == "/api/state":
            self._send_json(load_state())
            return

        # 1b. Edge TTS voices & status
        if route == "/api/tts/edge/voices":
            self._send_json({"available": HAS_EDGE_TTS, "voices": EDGE_VOICES})
            return

        # 1c. Edge TTS synthesis (GET convenience endpoint)
        if route == "/api/tts/edge":
            text = qs.get("text", [""])[0]
            voice = qs.get("voice", [EDGE_VOICES[0]["id"]])[0]
            try:
                speed = float(qs.get("speed", ["1.0"])[0])
            except ValueError:
                speed = 1.0
            self._handle_edge_tts(text, voice, speed)
            return

        # 2. List all books
        if route == "/api/books":
            entries = LIBRARY.scan()
            out = []
            for e in entries:
                out.append(
                    {
                        "id": e.slug,
                        "filename": e.path.name,
                        "title": e.title,
                        "author": e.author,
                        "description": e.description,
                        "language": e.language,
                        "layout": e.layout,
                        "size": e.size,
                        "chapterCount": len(e.spine),
                        "coverUrl": f"/epub/{e.slug}/{e.cover_zip_path}" if e.cover_zip_path else None,
                    }
                )
            self._send_json({"books": out, "booksDir": str(BOOKS_DIR)})
            return

        # 3. Single book metadata + TOC + spine
        m = re.match(r"^/api/book/([a-f0-9]{10})/meta$", route)
        if m:
            entry = LIBRARY.get(m.group(1))
            if not entry:
                self._send_json({"error": "Book not found"}, 404)
                return
            self._send_json(
                {
                    "id": entry.slug,
                    "filename": entry.path.name,
                    "title": entry.title,
                    "author": entry.author,
                    "description": entry.description,
                    "layout": entry.layout,
                    "spine": entry.spine,
                    "toc": entry.toc,
                    "coverUrl": f"/epub/{entry.slug}/{entry.cover_zip_path}" if entry.cover_zip_path else None,
                }
            )
            return

        # 4. Full-text search inside a book
        m = re.match(r"^/api/book/([a-f0-9]{10})/search$", route)
        if m:
            entry = LIBRARY.get(m.group(1))
            if not entry:
                self._send_json({"error": "Book not found"}, 404)
                return
            query = (qs.get("q", [""])[0] or "").strip()
            if not query:
                self._send_json({"query": "", "results": []})
                return
            q_low = query.lower()
            idx = LIBRARY.ensure_search_index(entry)
            results = []
            max_results = 80
            for sp_idx, href, title, plain in idx:
                p_low = plain.lower()
                pos = 0
                hits_in_ch = 0
                while hits_in_ch < 3 and len(results) < max_results:
                    found = p_low.find(q_low, pos)
                    if found == -1:
                        break
                    s0 = max(0, found - 32)
                    s1 = min(len(plain), found + len(query) + 48)
                    snippet = ("…" if s0 > 0 else "") + plain[s0:s1] + ("…" if s1 < len(plain) else "")
                    results.append(
                        {
                            "spineIndex": sp_idx,
                            "href": href,
                            "title": title,
                            "snippet": snippet,
                            "matchStart": found - s0 + (1 if s0 > 0 else 0),
                            "matchLen": len(query),
                        }
                    )
                    pos = found + max(1, len(query))
                    hits_in_ch += 1
                if len(results) >= max_results:
                    break
            self._send_json({"query": query, "results": results, "truncated": len(results) >= max_results})
            return

        # 5. Stream any file directly from inside an EPUB ZIP archive
        m = re.match(r"^/epub/([a-f0-9]{10})/(.+)$", route)
        if m:
            slug, rel = m.group(1), m.group(2)
            entry = LIBRARY.get(slug)
            if not entry:
                self._send_bytes(b"Book not found", "text/plain; charset=utf-8", 404)
                return
            zip_path = norm_zip_path(rel)
            if not zip_path or zip_path not in entry.zip_names:
                self._send_bytes(b"File not found inside EPUB", "text/plain; charset=utf-8", 404)
                return
            try:
                with zipfile.ZipFile(str(entry.path), "r") as z:
                    data = z.read(zip_path)
            except Exception as exc:
                self._send_bytes(f"Read error: {exc}".encode("utf-8"), "text/plain; charset=utf-8", 500)
                return
            ctype = guess_mime(zip_path)
            # If serving HTML/XHTML, inject a tiny base-safe helper so external links open in new tab & XML decl doesn't break quirks
            if ctype.startswith("text/html"):
                text = data.decode("utf-8", errors="replace")
                # Strip XML prolog for cleaner HTML5 rendering in Chrome
                text = re.sub(r"^\s*<\?xml[^>]*\?>\s*", "", text)
                data = text.encode("utf-8")
            self._send_bytes(data, ctype, 200, cache="public, max-age=300" if not ctype.startswith("text/html") else "no-cache")
            return

        # 6. Static TTS assets (mili-tts WASM runtime & local GGUF voice models)
        if route.startswith("/tts/"):
            rel = norm_zip_path(route[len("/tts/"):])
            tts_root = (READER_DIR / "tts").resolve()
            if rel:
                fpath = (tts_root / rel).resolve()
                if str(fpath).startswith(str(tts_root) + "/") and fpath.is_file():
                    ctype = guess_mime(rel)
                    self._send_bytes(
                        fpath.read_bytes(),
                        ctype,
                        200,
                        cache="public, max-age=86400" if rel.startswith("bin/") else "no-cache",
                    )
                    return
            self._send_bytes(b"TTS asset not found", "text/plain; charset=utf-8", 404)
            return

        # 6b. Static local fonts (e.g. LXGW WenKai Lite)
        if route.startswith("/fonts/"):
            rel = norm_zip_path(route[len("/fonts/"):])
            fonts_root = (READER_DIR / "fonts").resolve()
            if rel:
                fpath = (fonts_root / rel).resolve()
                if str(fpath).startswith(str(fonts_root) + "/") and fpath.is_file():
                    ctype = guess_mime(rel)
                    self._send_bytes(fpath.read_bytes(), ctype, 200, cache="public, max-age=604800")
                    return
            self._send_bytes(b"Font not found", "text/plain; charset=utf-8", 404)
            return

        # 6c. Static mesm-tts English WASM runtime & voice models
        if route.startswith("/mesm/"):
            rel = norm_zip_path(route[len("/mesm/"):])
            mesm_root = (READER_DIR / "mesm").resolve()
            if rel:
                fpath = (mesm_root / rel).resolve()
                if str(fpath).startswith(str(mesm_root) + "/") and fpath.is_file():
                    ctype = guess_mime(rel)
                    long_cache = rel.endswith((".wasm", ".pdn", ".pdn5", ".plx3"))
                    self._send_bytes(
                        fpath.read_bytes(),
                        ctype,
                        200,
                        cache="public, max-age=604800" if long_cache else "no-cache",
                    )
                    return
            self._send_bytes(b"mesm asset not found", "text/plain; charset=utf-8", 404)
            return

        # 7. Static reader UI assets
        static_map = {
            "/": "index.html",
            "/index.html": "index.html",
            "/app.css": "app.css",
            "/app.js": "app.js",
            "/tts.js": "tts.js",
            "/favicon.svg": "favicon.svg",
        }
        if route in static_map:
            fpath = READER_DIR / static_map[route]
            if fpath.exists():
                ext = fpath.suffix.lower()
                ctype = EXTRA_MIME.get(ext, "application/octet-stream")
                self._send_bytes(fpath.read_bytes(), ctype, 200, cache="no-cache")
                return

        self._send_bytes(b"Not Found", "text/plain; charset=utf-8", 404)


def is_our_server_running(port: int) -> bool:
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/api/health", timeout=0.6) as resp:
            data = json.loads(resp.read().decode("utf-8"))
            return data.get("status") == "epub-shelf-ok" and data.get("booksDir") == str(BOOKS_DIR)
    except Exception:
        return False


def pick_port(host: str, preferred: int) -> int:
    bind_host = host or "127.0.0.1"
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        try:
            s.bind((bind_host, preferred))
            return preferred
        except OSError:
            pass
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind((bind_host, 0))
        return s.getsockname()[1]


def open_in_chrome(url: str) -> None:
    if sys.platform == "darwin":
        try:
            res = subprocess.run(["open", "-a", "Google Chrome", url], check=False, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            if res.returncode == 0:
                return
        except Exception:
            pass
    webbrowser.open(url)


def main() -> None:
    parser = argparse.ArgumentParser(description="Local EPUB 3 Bookshelf Server")
    parser.add_argument("--host", default="127.0.0.1", help="Bind address (use 0.0.0.0 for LAN access)")
    parser.add_argument("--port", type=int, default=DEFAULT_PORT)
    parser.add_argument("--no-open", action="store_true", help="Do not open browser automatically")
    args = parser.parse_args()

    is_lan = args.host in ("0.0.0.0", "::")

    # Reuse existing running server cleanly!
    if is_our_server_running(args.port):
        url = f"http://127.0.0.1:{args.port}/"
        print(f"书架服务已在运行：{url}")
        if is_lan:
            for ip in detect_lan_ips():
                print(f"局域网地址：http://{ip}:{args.port}/")
        if not args.no_open:
            open_in_chrome(url)
        return

    port = pick_port(args.host, args.port)
    books = LIBRARY.scan()
    server = ThreadingHTTPServer((args.host, port), ShelfHandler)
    local_url = f"http://127.0.0.1:{port}/"

    print("──────────────────────────────────────────")
    print(f"  EPUB 书架服务已启动（共 {len(books)} 本书）")
    print(f"  本机访问：{local_url}")
    if is_lan:
        lan_ips = detect_lan_ips()
        for ip in lan_ips:
            print(f"  局域网访问：http://{ip}:{port}/")
        if not lan_ips:
            print(f"  局域网访问：http://<本机IP>:{port}/")
    print(f"  Edge TTS：{'已启用' if HAS_EDGE_TTS else '未安装（可使用本地 mili / mesm）'}")
    print(f"  书库目录：{BOOKS_DIR}")
    print("  提示：按 Ctrl+C 或直接关闭此窗口即可停止服务")
    print("──────────────────────────────────────────")
    sys.stdout.flush()

    if not args.no_open:
        threading.Timer(0.25, lambda: open_in_chrome(local_url)).start()

    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\n已停止服务。")
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
