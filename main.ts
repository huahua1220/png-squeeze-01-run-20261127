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

const T0 = performance.now();
const elapsed = () => performance.now() - T0;
// Soft cutoffs: past SOFT_MS stop trying further candidates entirely (output already final).
const SOFT_MS = 45000;

const SCREEN_OPT = { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY };
const FINAL_OPTS: { level: number; memLevel: number; strategy: number }[] = [
  { level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY },
  { level: 9, memLevel: 8, strategy: constants.Z_FILTERED },
  { level: 9, memLevel: 9, strategy: constants.Z_RLE },
];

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
function squeeze(rgba: Uint8Array, width: number, height: number): Uint8Array {
  const cands: Candidate[] = [];
  for (const form of formsOf(rgba)) {
    const chunks = chunkBytes(form.plte, form.trns);
    const size = height * (width * form.bpp + 1);
    let spare: Uint8Array | null = null;
    // Cheap choices first at screen level; 'brute' only while time remains.
    for (const choice of form.filters) {
      if (choice === 'brute' && elapsed() > SOFT_MS * 0.55) continue;
      const buf = spare !== null && spare.length === size ? spare : new Uint8Array(size);
      const raw = filtered(form.samples, width, height, form.bpp, choice, buf);
      spare = null;
      const z = deflateSync(raw, SCREEN_OPT);
      cands.push({ colourType: form.colourType, plte: form.plte, trns: form.trns, raw, weight: z.length + chunks });
    }
  }
  cands.sort((a, b) => a.weight - b.weight);
  let best: { colourType: number; plte: Uint8Array | null; trns: Uint8Array | null; idat: Uint8Array; bytes: number } | null = null;
  const consider = (c: Candidate, idat: Uint8Array) => {
    const bytes = idat.length + chunkBytes(c.plte, c.trns);
    if (best === null || bytes < best.bytes) best = { colourType: c.colourType, plte: c.plte, trns: c.trns, idat, bytes };
  };
  const top = cands.slice(0, 4);
  for (const c of top) {
    for (const opt of FINAL_OPTS) {
      if (elapsed() > SOFT_MS) break;
      consider(c, new Uint8Array(deflateSync(c.raw, opt)));
    }
  }
  // Custom optimal-parse deflate: the expensive pass, on the leaders only while time remains.
  for (let j = 0; j < top.length; j++) {
    const c = top[j];
    if (elapsed() > (j === 0 ? SOFT_MS * 0.8 : SOFT_MS * 0.5)) break;
    try {
      consider(c, deflateOpt(c.raw));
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
    out = squeeze(img.rgba, img.width!, img.height!);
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
