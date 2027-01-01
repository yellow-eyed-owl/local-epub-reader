// pdn v5 WebAssembly engine loader (browser, Worker and Node): .pdn5 models, SIMD128 (pdn_v5.wasm) and relaxed-SIMD (pdn_v5_r.wasm).
// synth(ids, speed, seed) and stream(ids, speed, first, chunk, seed) give bit-identical audio for the same seed: int8 ranges are
// taken per rendering step, so both render in steps of STEP frames, and first / chunk are rounded up to whole steps.
const DT = { f32: 0, f16: 1, q8: 2, q4: 3, i32: 4, q6: 5, q2: 6 };
const DT_NAMES = ["f32", "f16", "q8", "q4", "i32", "q6", "q2"];
const STEP = 48; // 80 Hz frames: 0.6 s of audio
const isNode = typeof process !== "undefined" && process.versions?.node;

async function bytesOf(x) {
  if (x instanceof Uint8Array || x instanceof ArrayBuffer) return new Uint8Array(x);
  if (isNode && typeof x === "string" && !/^https?:/.test(x)) { const fs = await import("node:fs"); return new Uint8Array(fs.readFileSync(x)); }
  const r = await fetch(x); if (!r.ok) throw new Error(`${x}: HTTP ${r.status}`);
  return new Uint8Array(await r.arrayBuffer());
}

export function relaxedSimdSupported() {
  const b = new Uint8Array([0,97,115,109,1,0,0,0,1,6,1,96,1,125,1,125,3,2,1,0,4,5,1,112,1,1,1,5,3,1,0,1,7,14,2,6,109,101,109,111,114,121,2,0,1,102,0,0,10,22,1,20,1,1,123,32,0,253,19,34,1,32,1,32,1,253,133,2,253,31,0,11]);
  try { return WebAssembly.validate(b); } catch { return false; }
}

function unsplitBytes(src, off, count, step) {
  const out = new Uint8Array(count * step);
  for (let b = 0; b < step; b++) {
    const base = off + b * count;
    for (let i = 0; i < count; i++) out[i * step + b] = src[base + i];
  }
  return out;
}

export function parsePdn5(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const magic = String.fromCharCode(u8[0], u8[1], u8[2], u8[3]);
  if (magic !== "PDN5") throw new Error(`not a PDN5 file (${magic})`);
  const flags = dv.getUint16(6, true);
  const nIc = dv.getUint16(8, true), nFc = dv.getUint16(10, true), nT = dv.getUint16(12, true);
  let off = 16;
  const icfg = []; for (let i = 0; i < nIc; i++, off += 2) icfg.push(dv.getInt16(off, true));
  const fcfg = []; for (let i = 0; i < nFc; i++, off += 4) fcfg.push(dv.getFloat32(off, true));
  const dec = new TextDecoder();
  const entries = [];
  let totCodes = 0, totScales = 0, totF16 = 0;
  for (let i = 0; i < nT; i++) {
    const nlen = u8[off++]; const name = dec.decode(u8.subarray(off, off + nlen)); off += nlen;
    const dtf = u8[off++]; const dtId = dtf & 0x0f; const trans = (dtf >> 4) & 0x0f;
    const rows = dv.getUint16(off, true); off += 2;
    const cols = dv.getUint16(off, true); off += 2;
    const grp = dv.getUint16(off, true); off += 2;
    const dt = DT_NAMES[dtId], numel = rows * cols;
    const e = { name, dtype: dt, rows, cols, group: grp, pad: trans, numel };
    if (dt === "q8" || dt === "q4" || dt === "q2") {
      const ng = grp ? Math.ceil(cols / grp) : 1;
      e.ngroups = ng; e.bits = dt === "q8" ? 8 : dt === "q4" ? 4 : 2;
      e._cbytes = dt === "q8" ? numel : dt === "q4" ? ((numel + 1) >> 1) : ((numel + 3) >> 2);
      e._nsc = rows * ng; totCodes += e._cbytes; totScales += e._nsc;
    } else if (dt === "f16") { totF16 += numel; }
    entries.push(e);
  }
  const codesBase = off;
  const scOff = codesBase + totCodes;
  const scalesRaw = (flags & 1) ? unsplitBytes(u8, scOff, totScales, 2) : u8.subarray(scOff, scOff + totScales * 2);
  const f16Off = scOff + totScales * 2;
  const f16Raw = (flags & 1) ? unsplitBytes(u8, f16Off, totF16, 2) : u8.subarray(f16Off, f16Off + totF16 * 2);

  let blobLen = 0;
  for (const e of entries) {
    blobLen = (blobLen + 3) & ~3;
    if (e._cbytes !== undefined) { blobLen += e._cbytes; blobLen = (blobLen + 3) & ~3; blobLen += e._nsc * 2; }
    else if (e.dtype === "f16") blobLen += e.numel * 2;
  }
  const blob = new Uint8Array(blobLen);
  let wp = 0, cp = 0, sp = 0, fp16 = 0;
  const tensors = [];
  for (const e of entries) {
    wp = (wp + 3) & ~3;
    const off0 = wp;
    if (e._cbytes !== undefined) {
      blob.set(u8.subarray(codesBase + cp, codesBase + cp + e._cbytes), wp); cp += e._cbytes; wp += e._cbytes;
      wp = (wp + 3) & ~3; const soff = wp - off0;
      blob.set(scalesRaw.subarray(sp * 2, (sp + e._nsc) * 2), wp); sp += e._nsc; wp += e._nsc * 2;
      tensors.push({ name: e.name, dtype: e.dtype, rows: e.rows, cols: e.cols, off: off0, bits: e.bits, group: e.group, ngroups: e.ngroups, soff, numel: e.numel, pad: e.pad });
    } else if (e.dtype === "f16") {
      blob.set(f16Raw.subarray(fp16 * 2, (fp16 + e.numel) * 2), wp); fp16 += e.numel; wp += e.numel * 2;
      tensors.push({ name: e.name, dtype: e.dtype, rows: e.rows, cols: e.cols, off: off0, bits: 0, group: 0, ngroups: 0, soff: 0, numel: e.numel, pad: 0 });
    }
  }
  return { icfg, fcfg, tensors, blob };
}

export async function createV5Engine(pdn5Src, opts = {}) {
  const relaxed = opts.relaxed ?? relaxedSimdSupported();
  const here = new URL(relaxed ? "./pdn_v5_r.wasm" : "./pdn_v5.wasm", import.meta.url);
  const wasmSrc = opts.wasm ?? (isNode && here.protocol === "file:" ? decodeURIComponent(here.pathname) : here.href);
  const [wasmBytes, modelBytes] = await Promise.all([bytesOf(wasmSrc), bytesOf(pdn5Src)]);
  const { icfg, fcfg, tensors, blob } = parsePdn5(modelBytes);
  const { instance } = await WebAssembly.instantiate(wasmBytes, {}); // async: browsers refuse a big synchronous compile on the main thread
  const ex = instance.exports;
  const blobPtr = ex.pdn_alloc(blob.length);
  new Uint8Array(ex.memory.buffer, blobPtr, blob.length).set(blob);
  const dSize = 64; // 24 name + 10*4 i32
  const dPtr = ex.pdn_alloc(tensors.length * dSize);
  const enc = new TextEncoder();
  const dv = new DataView(ex.memory.buffer);
  const u8m = new Uint8Array(ex.memory.buffer);
  for (let i = 0; i < tensors.length; i++) {
    const t = tensors[i], base = dPtr + i * dSize;
    u8m.fill(0, base, base + 24);
    u8m.set(enc.encode(t.name).subarray(0, 23), base);
    dv.setInt32(base + 24, DT[t.dtype], true);
    dv.setInt32(base + 28, t.rows, true);
    dv.setInt32(base + 32, t.cols, true);
    dv.setInt32(base + 36, t.off, true);
    dv.setInt32(base + 40, t.bits, true);
    dv.setInt32(base + 44, t.group, true);
    dv.setInt32(base + 48, t.ngroups, true);
    dv.setInt32(base + 52, t.soff, true);
    dv.setInt32(base + 56, t.numel, true);
    dv.setInt32(base + 60, t.pad, true);
  }
  const icPtr = ex.pdn_alloc(icfg.length * 4), fcPtr = ex.pdn_alloc(fcfg.length * 4);
  new Int32Array(ex.memory.buffer, icPtr, icfg.length).set(icfg);
  new Float32Array(ex.memory.buffer, fcPtr, fcfg.length).set(fcfg);
  const idsCap = 4096;
  const idsPtr = ex.pdn_alloc(idsCap * 4);
  const miss = ex.pdn_v5_init(blobPtr, dPtr, tensors.length, icPtr, fcPtr, opts.int8 === false || opts.int8 === 0 ? 0 : 1);
  if (miss !== 0) throw new Error(`pdn_v5_init missing ${miss} tensors!`);
  if (opts.fastNoise !== undefined) ex.pdn_v5_set_fast_noise(opts.fastNoise ? 1 : 0);

  function copyIds(ids) {
    if (ids.length > idsCap) throw new Error(`ids length ${ids.length} exceeds ${idsCap}`);
    new Int32Array(ex.memory.buffer, idsPtr, ids.length).set(ids);
  }

  return {
    icfg, fcfg, relaxed, maxIds: idsCap,
    memoryBytes: () => ex.memory.buffer.byteLength,
    synth(ids, speed = 1.0, seed = 1) {
      copyIds(ids);
      ex.pdn_v5_noise_mode(0, seed);
      ex.pdn_v5_text(idsPtr, ids.length, speed);
      const S = ex.pdn_v5_decode();
      const wp = ex.pdn_v5_wave();
      return new Float32Array(ex.memory.buffer, wp, S).slice();
    },
    *stream(ids, speed = 1.0, first = STEP, chunk = STEP, seed = 1) {
      copyIds(ids);
      ex.pdn_v5_noise_mode(0, seed);
      ex.pdn_v5_text(idsPtr, ids.length, speed);
      const S = ex.pdn_v5_dec_begin_stream();
      for (let got = 0, frames = first; got < S; frames = chunk) {
        const parts = []; let n = 0;
        for (let f = 0; f < frames && got < S; f += STEP) {
          const k = ex.pdn_v5_dec_step_stream(STEP);
          if (k <= 0) throw new Error(`pdn_v5: stopped after ${got} of ${S} samples`);
          parts.push(new Float32Array(ex.memory.buffer, ex.pdn_v5_wave(), k).slice()); n += k; got += k;
        }
        if (parts.length === 1) { yield parts[0]; continue; }
        const y = new Float32Array(n); let o = 0; for (const p of parts) { y.set(p, o); o += p.length; }
        yield y;
      }
    },
    debugRun(ids, znExt = null, speed = 1.0, seed = 1) {
      copyIds(ids);
      ex.pdn_v5_noise_mode(znExt ? 1 : 0, seed);
      const F = ex.pdn_v5_text(idsPtr, ids.length, speed);
      if (znExt) {
        const zp = ex.pdn_v5_zn_ptr();
        new Float32Array(ex.memory.buffer, zp, znExt.length).set(znExt);
      }
      const S = ex.pdn_v5_decode();
      return {
        F, S,
        wave: new Float32Array(ex.memory.buffer, ex.pdn_v5_wave(), S).slice(),
        F0: new Float32Array(ex.memory.buffer, ex.pdn_v5_f0(), 2 * F).slice(),
        N: new Float32Array(ex.memory.buffer, ex.pdn_v5_n(), 2 * F).slice(),
      };
    },
  };
}
