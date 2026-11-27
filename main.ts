// png-squeeze-01 entry. For every instance: decode the stored PNG, search colour-type forms x row-filter
// strategies x zlib settings, keep the smallest exact PNG. Deterministic: fixed candidate order, a candidate
// replaces the answer only when strictly smaller; elapsed time may only cut off extra work.
import { copyFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants, deflateSync } from 'node:zlib';
import { decodePng, ihdrOf, pngOf } from './png.ts';
import { filtered, formsOf } from './screen.ts';
import { deflate as deflateOpt } from './deflate.ts';

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// Determinism: the candidate set must not depend on wall-clock timing (the grader re-runs and diffs
// bytes), so every instance tries the same fixed candidates and nothing is gated on elapsed time.
const SCREEN_OPT = { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY };
const FINAL_OPTS: { level: number; memLevel: number; strategy: number }[] = [
  { level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY },
  { level: 9, memLevel: 8, strategy: constants.Z_FILTERED },
];
// Deterministic work caps (never wall-clock). The custom deflate pass only pays off when zlib-9
// left real room: on this data that's exactly when the zlib output is NOT already tiny relative
// to the raw (highly compressible inputs are where zlib's parse is near-optimal). A global byte
// budget backstops pathological sets, and the level-6 screen is likewise byte-capped.
const DEFLATE_RATIO_GATE = 35; // run deflateOpt iff raw.length < bestZ9(top0) * 35
const DEFLATE_BYTE_BUDGET = 8 << 20;
const SCREEN_BYTE_BUDGET = 150 << 20;

const chunkBytes = (plte: Uint8Array | null, trns: Uint8Array | null) =>
  (plte === null ? 0 : 12 + plte.length) + (trns === null ? 0 : 12 + trns.length);

interface Candidate {
  colourType: number;
  plte: Uint8Array | null;
  trns: Uint8Array | null;
  raw: Uint8Array;
  weight: number;
}

/** The smallest PNG we can make of this image. Falls back to the input bytes on any surprise. */
function squeeze(rgba: Uint8Array, width: number, height: number, deflateBudget: { left: number }, screenBudget: { left: number }): Uint8Array {
  const cands: Candidate[] = [];
  for (const form of formsOf(rgba)) {
    const chunks = chunkBytes(form.plte, form.trns);
    const size = height * (width * form.bpp + 1);
    let spare: Uint8Array | null = null;
    for (const choice of form.filters) {
      // The first candidate always screens (an answer is guaranteed); later ones obey the byte budget.
      if (cands.length > 0 && size > screenBudget.left) continue;
      const buf = spare !== null && spare.length === size ? spare : new Uint8Array(size);
      const raw = filtered(form.samples, width, height, form.bpp, choice, buf);
      spare = null;
      const z = deflateSync(raw, SCREEN_OPT);
      screenBudget.left -= size;
      cands.push({ colourType: form.colourType, plte: form.plte, trns: form.trns, raw, weight: z.length + chunks });
    }
  }
  cands.sort((a, b) => a.weight - b.weight);
  let best: { colourType: number; plte: Uint8Array | null; trns: Uint8Array | null; idat: Uint8Array; bytes: number } | null = null;
  const consider = (c: Candidate, idat: Uint8Array) => {
    const bytes = idat.length + chunkBytes(c.plte, c.trns);
    if (best === null || bytes < best.bytes) best = { colourType: c.colourType, plte: c.plte, trns: c.trns, idat, bytes };
  };
  const top = cands.slice(0, 2);
  let topZ9 = Infinity;
  for (const c of top) {
    for (const opt of FINAL_OPTS) {
      const idat = new Uint8Array(deflateSync(c.raw, opt));
      if (c === top[0]) topZ9 = Math.min(topZ9, idat.length);
      consider(c, idat);
    }
  }
  // Custom optimal-parse deflate: only where zlib left real room (see DEFLATE_RATIO_GATE).
  if (top[0].raw.length < topZ9 * DEFLATE_RATIO_GATE && top[0].raw.length <= deflateBudget.left) {
    deflateBudget.left -= top[0].raw.length;
    try {
      consider(top[0], deflateOpt(top[0].raw, { iterations: 2, maxChain: 512 }));
    } catch {
      // any defect in the custom encoder must not lose the zlib answer
    }
  }
  const w = best!;
  const chunks: [string, Uint8Array][] = [['IHDR', ihdrOf(width, height, w.colourType)]];
  if (w.plte !== null) chunks.push(['PLTE', w.plte]);
  if (w.trns !== null) chunks.push(['tRNS', w.trns]);
  chunks.push(['IDAT', w.idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

/** Exactness check: decode our answer back and compare every channel of every pixel. */
function pixelsEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

const deflateBudget = { left: DEFLATE_BYTE_BUDGET };
const screenBudget = { left: SCREEN_BYTE_BUDGET };
for (const id of readdirSync(I).sort()) {
  const inPath = join(I, id, 'image.png');
  const inBytes = new Uint8Array(readFileSync(inPath));
  mkdirSync(join(O, id), { recursive: true });
  const outPath = join(O, id, 'image.png');
  const img = decodePng(inBytes);
  if (!img.ok || img.rgba === undefined) {
    copyFileSync(inPath, outPath);
    continue;
  }
  let out: Uint8Array;
  try {
    out = squeeze(img.rgba, img.width!, img.height!, deflateBudget, screenBudget);
    const read = decodePng(out, { width: img.width!, height: img.height! });
    if (!read.ok || read.rgba === undefined || !pixelsEqual(read.rgba, img.rgba) || out.length >= inBytes.length) {
      out = out.length >= inBytes.length ? inBytes : out;
      if (out !== inBytes) {
        // A readable but differing answer scores 0 just like an unreadable one; only keep ours when exact.
        const re = decodePng(out);
        if (!re.ok || re.rgba === undefined || !pixelsEqual(re.rgba, img.rgba)) out = inBytes;
      }
    }
  } catch {
    out = inBytes;
  }
  writeFileSync(outPath, out);
}
