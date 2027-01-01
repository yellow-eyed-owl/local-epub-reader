// Runs the bilingual ZH-EN frontends, mili-yomi-zh, frozen trunk, and FiLM voice adapters off the main thread.

// A function with one relaxed SIMD instruction validates only where the browser has relaxed SIMD.
const relaxed = WebAssembly.validate(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 15, 1, 13, 0,
  65, 1, 253, 15, 65, 2, 253, 15, 253, 128, 2, 11]));

let mili, module, voices;
let current = 0, chosen = ""; // the request being spoken, and the voice adapter file it needs
const adapters = new Map(); // by file name: adapter handle in wasm, or the promise of it

/** Nothing in some private windows, and none over plain HTTP. */
const openCache = async () => globalThis.caches?.open("mili-tts").catch(() => null);

/** The file's bytes, from this site's cache where it is there. `received` hears the bytes as they arrive. */
async function download(name, received) {
  const cache = await openCache();
  let response = await cache?.match(name);
  if (!response) {
    response = await fetch(name);
    if (!response.ok) throw new Error(`${name}: ${response.status}`);
    cache?.put(name, response.clone()).catch(() => {});
  }
  const chunks = [];
  let length = 0;
  for (const reader = response.body.getReader(); ;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    received((length += value.length));
  }
  const bytes = new Uint8Array(length);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.length;
  }
  return bytes;
}

async function forgetOldFiles(names) {
  const cache = await openCache();
  if (!cache) return;
  const wanted = new Set(names.map((name) => new URL(name, location).href));
  for (const request of await cache.keys()) if (!wanted.has(request.url)) await cache.delete(request);
}

/** Copies bytes into reserved wasm linear memory. */
function copyIntoWasm(bytes) {
  const at = module.reserve(bytes.length);
  new Uint8Array(module.wasm_memory().buffer, at, bytes.length).set(bytes);
}

async function load() {
  const files = await (await fetch("files.json", { cache: "no-cache" })).json();
  const { glue, wasm } = files[relaxed ? "relaxed" : "simd"];
  voices = files.voices;
  const wanted = [wasm, files.yomi, files.trunk, voices[0].file];
  const total = wanted.reduce((sum, file) => sum + file.size, 0);
  const got = wanted.map(() => 0);
  const [code, yomi, trunk, firstAdapter] = await Promise.all(wanted.map((file, i) => download(file.name, (length) => {
    got[i] = length;
    postMessage({ type: "progress", done: got.reduce((a, b) => a + b, 0) / total });
  })));
  module = await import(`./${glue}`);
  await module.default({ module_or_path: code });
  mili = new module.Mili();
  mili.load_yomi(yomi);
  copyIntoWasm(trunk);
  mili.load_trunk();
  const firstHandle = addAdapter(firstAdapter, true);
  adapters.set(voices[0].file.name, firstHandle);
  postMessage({ type: "ready", voices: voices.map((v) => v.voice), sampleRate: mili.sample_rate(), hop: mili.hop() });
  forgetOldFiles([wasm, files.yomi, files.trunk, ...voices.map((v) => v.file)].map((file) => file.name)).catch(() => {});
}

/** Gives the wasm a 126 KiB .film.gguf voice adapter and returns its handle. */
function addAdapter(bytes, warmup = false) {
  copyIntoWasm(bytes);
  const handle = mili.load_adapter();
  if (warmup) mili.speak(["<bos>", "a", "<eos>"], new Uint8Array([0, 1, 0]), handle, 0.98, 0, 0).free();
  return handle;
}

/** Handle of a voice adapter in wasm; fetched once (126 KiB) the first time its voice is chosen. */
function adapter(file) {
  if (!adapters.has(file.name)) {
    const received = (length) => chosen === file.name && postMessage({ type: "fetch", id: current, done: length / file.size });
    received(0);
    adapters.set(file.name, download(file.name, received).then((bytes) => addAdapter(bytes)).catch((error) => {
      adapters.delete(file.name);
      throw error;
    }));
  }
  return adapters.get(file.name);
}

async function speak({ id, text, voice, speed, pitch }) {
  current = id;
  const { file } = voices[voice];
  chosen = file.name;
  const handle = await adapter(file);
  if (current !== id) return;
  const sentences = JSON.parse(mili.read(text));
  postMessage({ type: "read", id, sentences });
  for (const [index, { symbols, tones, default_speed: defaultSpeed = 1 }] of sentences.entries()) {
    const effectiveSpeed = Math.min(4.0, Math.max(0.25, speed * defaultSpeed));
    const start = performance.now();
    const speech = mili.speak(symbols, Uint8Array.from(tones), handle, effectiveSpeed, pitch, 0);
    const audio = speech.audio(), durations = speech.durations();
    speech.free();
    postMessage({ type: "audio", id, index, audio, durations, took: performance.now() - start, effectiveSpeed }, [audio.buffer, durations.buffer]);
    await new Promise((resolve) => setTimeout(resolve)); // lets a newer request in
    if (current !== id) return;
  }
  postMessage({ type: "done", id });
}

const failed = (id) => (error) => postMessage({ type: "error", id, message: error?.message ?? String(error) });
onmessage = ({ data }) => {
  if (data.type === "speak") speak(data).catch(failed(data.id));
  if (data.type === "stop") current = 0;
};
load().catch(failed(0));
