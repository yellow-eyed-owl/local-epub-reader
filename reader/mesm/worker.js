// Unified local Web Worker for mesm-tts English voices:
//   - "heart"  (Heart v5.9 HQ, pdn v5 engine, 1.01 MB)
//   - "hadley" (Hadley, Calm US Female, pv pdn engine, 5.49 MB)
//   - "miles"  (Miles, Resonant US Male, pv pdn engine, 5.49 MB)
// Shares the compact zero-eSpeak PLX3 US-English phonemizer (~450 KB) across all 3 voices.

import { createV5Engine, relaxedSimdSupported } from "./v5/engine/pdn_v5.mjs";
import { createEngine as createPvEngine } from "./pv/engine/pdn.mjs";
import { normJoin, joinParts } from "./pv/flow.mjs";
import { parsePlx3 } from "./v5/frontend/plx3.mjs";
import { loadTokenizer, tokenize } from "./v5/frontend/tokenizer.mjs";
import { setEspeak } from "./v5/frontend/espeak_chain.mjs";
import { useFullLexicon, g2p } from "./v5/frontend/misaki_lite.mjs";

const SAMPLE_RATE = 24000;
const EMPTY_LEX = { get: () => undefined, has: () => false, raw: () => undefined };
const ABBREV = /(?:^|[\s"“(])(?:Mr|Mrs|Ms|Dr|St|Jr|Sr|Prof|Rev|Gen|Gov|Sen|Rep|Capt|Lt|Col|Sgt|Adm|Mt|Ft|No|Nos|vs|etc|Inc|Ltd|Co|Corp|Bros|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec|[A-Z]|(?:[A-Za-z]\.)+[A-Za-z])\.$/;

const VOICE_SPECS = {
  heart: {
    id: "heart",
    kind: "v5",
    model: "./v5/models/v59_hq.pdn5",
    gainDb: 2.4,
    join: null,
  },
  hadley: {
    id: "hadley",
    kind: "pv",
    model: "./voices/hadley.pdn",
    gainDb: 2.2,
    join: normJoin({ gap_scale: 0.496, lead_keep_s: 0.02 }),
    maxIds: 512,
  },
  miles: {
    id: "miles",
    kind: "pv",
    model: "./voices/miles.pdn",
    gainDb: 2.8,
    join: normJoin({ gap_scale: 0.597, lead_keep_s: 0.02 }),
    maxIds: 512,
  },
};

function applyLevelRule(wave, gainDb) {
  if (!gainDb) return wave;
  const g = Math.pow(10, gainDb / 20);
  const out = new Float32Array(wave.length);
  for (let i = 0; i < wave.length; i++) {
    const y = wave[i] * g;
    const a = Math.abs(y);
    if (a > 0.9) {
      const s = 0.9 + 0.1 * Math.tanh((a - 0.9) / 0.1);
      out[i] = y < 0 ? -s : s;
    } else {
      out[i] = y;
    }
  }
  return out;
}

function splitSentences(text) {
  const out = [];
  for (const p of text.replace(/\s+/g, " ").trim().split(/(?<=[.!?…]["”’')\]]*)\s+(?=[A-Z"“(\d])/)) {
    if (out.length && ABBREV.test(out[out.length - 1])) out[out.length - 1] += " " + p;
    else out.push(p);
  }
  return out.map((s) => s.trim()).filter(Boolean);
}

function splitPhonemes(ps, max) {
  const out = [];
  let s = ps;
  while ([...s].length > max) {
    const head = [...s].slice(0, max).join("");
    let k = Math.max(...[", ", "; ", ": ", "— ", "… "].map((p) => head.lastIndexOf(p)));
    k = k > max / 3 ? k + 1 : head.lastIndexOf(" ");
    if (k <= 0) k = head.length;
    out.push(s.slice(0, k).trim());
    s = s.slice(k).trim();
  }
  if (s) out.push(s);
  return out;
}

async function fetchBytes(rel) {
  const url = new URL(rel, import.meta.url).href;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${rel}: HTTP ${res.status}`);
  return new Uint8Array(await res.arrayBuffer());
}

async function fetchText(rel) {
  return new TextDecoder().decode(await fetchBytes(rel));
}

let frontendReady = null;
const engines = new Map(); // voiceId -> Promise<engineObj>
let currentId = 0;

async function ensureFrontend() {
  if (!frontendReady) {
    frontendReady = (async () => {
      postMessage({ type: "progress", done: 0.15 });
      setEspeak(async () => ({ phonemize: async (t) => t }));
      const [lexBytes, g2pWasmBytes, tokText] = await Promise.all([
        fetchBytes("./v5/frontend/us_neon.plx3"),
        fetchBytes("./v5/frontend/plx3_nn.wasm"),
        fetchText("./v5/frontend/tokenizer.json"),
      ]);
      postMessage({ type: "progress", done: 0.65 });
      const g2pWasm = await WebAssembly.compile(g2pWasmBytes).catch(() => null);
      loadTokenizer(JSON.parse(tokText));
      useFullLexicon(parsePlx3(lexBytes, { wasmBytes: g2pWasm }), EMPTY_LEX);
      postMessage({ type: "progress", done: 1.0 });
    })();
  }
  return frontendReady;
}

async function getVoiceEngine(voiceId) {
  const spec = VOICE_SPECS[voiceId] || VOICE_SPECS.heart;
  if (!engines.has(spec.id)) {
    const promise = (async () => {
      await ensureFrontend();
      postMessage({ type: "fetch", id: currentId, voice: spec.id, done: 0.2 });
      const relaxed = relaxedSimdSupported();
      const modelBytes = await fetchBytes(spec.model);
      postMessage({ type: "fetch", id: currentId, voice: spec.id, done: 0.7 });
      if (spec.kind === "v5") {
        const wasmUrl = new URL(relaxed ? "./v5/engine/pdn_v5_r.wasm" : "./v5/engine/pdn_v5.wasm", import.meta.url).href;
        const eng = await createV5Engine(modelBytes, { int8: true, relaxed, wasm: wasmUrl });
        eng.synth([0, 50, 60, 0]);
        return { spec, engine: eng };
      } else {
        const wasmUrl = new URL(relaxed ? "./pv/engine/pdn_r.wasm" : "./pv/engine/pdn.wasm", import.meta.url).href;
        const eng = await createPvEngine(modelBytes, { int8: false, relaxed, warmup: true, wasm: wasmUrl });
        return { spec, engine: eng };
      }
    })().catch((err) => {
      engines.delete(spec.id);
      throw err;
    });
    engines.set(spec.id, promise);
  }
  return engines.get(spec.id);
}

async function init() {
  await ensureFrontend();
  postMessage({ type: "ready", voices: Object.keys(VOICE_SPECS), sampleRate: SAMPLE_RATE });
}

async function speak({ id, text, voice, speed = 1.0 }) {
  currentId = id;
  const { spec, engine } = await getVoiceEngine(voice);
  if (currentId !== id) return;

  const sentences = splitSentences(text);
  if (!sentences.length) {
    postMessage({ type: "done", id });
    return;
  }

  const maxPhonemes = spec.kind === "v5" ? (engine.maxIds - 12) : (spec.maxIds - 12);
  const partsAudio = [];

  for (let i = 0; i < sentences.length; i++) {
    if (currentId !== id) return;
    const ps = await g2p(sentences[i]);
    if (currentId !== id) return;
    const chunks = splitPhonemes(ps, maxPhonemes);
    for (const ph of chunks) {
      if (currentId !== id) return;
      const ids = tokenize(ph);
      if (!ids || ids.length < 3) continue;
      let wave;
      if (spec.kind === "v5") {
        wave = engine.synth(ids, speed, 1);
      } else {
        wave = engine.synth(ids, speed);
      }
      if (spec.join) {
        partsAudio.push(wave);
      } else {
        const leveled = applyLevelRule(wave, spec.gainDb);
        postMessage({ type: "audio", id, audio: leveled }, [leveled.buffer]);
      }
      await new Promise((r) => setTimeout(r));
    }
  }

  if (currentId !== id) return;
  if (spec.join && partsAudio.length) {
    const joined = partsAudio.length === 1 ? partsAudio[0] : joinParts(partsAudio, spec.join);
    const leveled = applyLevelRule(joined, spec.gainDb);
    postMessage({ type: "audio", id, audio: leveled }, [leveled.buffer]);
  }
  postMessage({ type: "done", id });
}

const failed = (id) => (err) => postMessage({ type: "error", id, message: err?.message ?? String(err) });
onmessage = ({ data }) => {
  if (data.type === "speak") speak(data).catch(failed(data.id));
  if (data.type === "stop") currentId = 0;
};
init().catch(failed(0));
