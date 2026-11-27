// A zlib-format DEFLATE compressor, written from scratch. Pipeline:
//   1. hash-chain match finding -> for each position, the nearest distance reaching every match length;
//   2. shortest-path DP over the stream under a Huffman cost model, iterated (estimate -> parse ->
//      real code lengths -> re-parse);
//   3. the token stream is split into blocks at 32 KiB segment boundaries by a DP that minimizes the
//      sum of per-block entropy estimates + block header cost;
//   4. each block emitted as one dynamic-Huffman deflate block inside a single zlib stream.

const LBASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DBASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DEXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

// length (3..258) -> code index 0..28 (symbol 257+i); distance (1..32768) -> code index 0..29
const LSYM = new Uint8Array(259);
const LEXTRA_V = new Uint8Array(259);
for (let i = 0; i < 29; i++) {
  const lo = LBASE[i];
  const hi = i === 28 ? 258 : LBASE[i + 1] - 1;
  for (let l = lo; l <= hi && l <= 258; l++) {
    LSYM[l] = i;
    LEXTRA_V[l] = l - lo;
  }
}
const DSYM = new Uint8Array(32769);
const DEXTRA_V = new Uint16Array(32769);
for (let i = 0; i < 30; i++) {
  const lo = DBASE[i];
  const hi = i === 29 ? 32768 : DBASE[i + 1] - 1;
  for (let d = lo; d <= hi; d++) {
    DSYM[d] = i;
    DEXTRA_V[d] = d - lo;
  }
}

const WSIZE = 32768;
const MAX_MATCH = 258;
const MIN_MATCH = 3;
const HBITS = 16;
const HSIZE = 1 << HBITS;
const SEG_BITS = 14;
const SEG = 1 << SEG_BITS; // block-split granularity in raw bytes
const HDR_BITS = 400; // estimated dynamic-block header cost used by the split DP
const MERGE = typeof process === "undefined" || process.env?.MERGE !== "0";

function fixedLitLen(b: number): number {
  return b < 144 ? 8 : b < 256 ? 9 : b < 280 ? 7 : 8;
}

/** Bit-length-limited Huffman code lengths for `freq`: package-merge, optimal under the length cap. */
export function huffmanLengths(freq: Uint32Array, maxBits: number): Uint8Array {
  const n = freq.length;
  const lengths = new Uint8Array(n);
  const leaves: { w: number; set: number[] }[] = [];
  for (let s = 0; s < n; s++) if (freq[s] > 0) leaves.push({ w: freq[s], set: [s] });
  if (leaves.length === 0) return lengths;
  if (leaves.length === 1) {
    lengths[leaves[0].set[0]] = 1;
    return lengths;
  }
  leaves.sort((a, b) => a.w - b.w || a.set[0] - b.set[0]);
  const need = 2 * (leaves.length - 1);
  let prev: { w: number; set: number[] }[] = [];
  for (let level = 0; level < maxBits; level++) {
    const packs: { w: number; set: number[] }[] = [];
    for (let j = 0; j + 1 < prev.length; j += 2) {
      packs.push({ w: prev[j].w + prev[j + 1].w, set: prev[j].set.concat(prev[j + 1].set) });
    }
    const merged: { w: number; set: number[] }[] = [];
    let a = 0;
    let b = 0;
    while (merged.length < need && (a < leaves.length || b < packs.length)) {
      const takeLeaf = b >= packs.length || (a < leaves.length && (leaves[a].w < packs[b].w || (leaves[a].w === packs[b].w && leaves[a].set[0] <= packs[b].set[0])));
      merged.push(takeLeaf ? leaves[a++] : packs[b++]);
    }
    prev = merged;
  }
  for (const item of prev) for (const s of item.set) lengths[s]++;
  return lengths;
}

/** Canonical codes from lengths, each bit-reversed for LSB-first packing. */
export function canonCodes(lengths: Uint8Array): Uint16Array {
  const max = 15;
  const blCount = new Uint32Array(max + 1);
  for (const l of lengths) blCount[l]++;
  blCount[0] = 0;
  const next = new Uint32Array(max + 1);
  let code = 0;
  for (let b = 1; b <= max; b++) {
    code = (code + blCount[b - 1]) << 1;
    next[b] = code;
  }
  const codes = new Uint16Array(lengths.length);
  for (let s = 0; s < lengths.length; s++) {
    const l = lengths[s];
    if (l === 0) continue;
    const c = next[l]++;
    let r = 0;
    for (let k = 0; k < l; k++) r = (r << 1) | ((c >> k) & 1);
    codes[s] = r;
  }
  return codes;
}

class BitWriter {
  out: number[] = [];
  cur = 0;
  bits = 0;
  put(v: number, n: number): void {
    this.cur |= v << this.bits;
    this.bits += n;
    while (this.bits >= 8) {
      this.out.push(this.cur & 0xff);
      this.cur >>>= 8;
      this.bits -= 8;
    }
  }
  finish(): Uint8Array {
    if (this.bits > 0) this.out.push(this.cur & 0xff);
    return Uint8Array.from(this.out);
  }
}

// The match lengths the DP considers: every length up to 16, then a sparse ladder to 258.
// Lossy in principle (an unlisted endpoint must be reached by two tokens), negligible in practice.
// Two densities: small raws get the fine ladder (they're cheap anyway), big raws the coarse one.
function makeLadder(extra: number[]): { qlens: number[]; qidx: Int16Array; qbelow: Int16Array } {
  const qlens: number[] = [];
  for (let l = 3; l <= 16; l++) qlens.push(l);
  for (const l of extra) qlens.push(l);
  const qidx = new Int16Array(259).fill(-1);
  const qbelow = new Int16Array(259);
  for (let i = 0; i < qlens.length; i++) qidx[qlens[i]] = i;
  for (let l = 3; l <= 258; l++) qbelow[l] = qidx[l] >= 0 ? qidx[l] : qbelow[l - 1];
  return { qlens, qidx, qbelow };
}
const LAD_FINE = makeLadder([18, 20, 22, 24, 26, 28, 30, 32, 36, 40, 44, 48, 52, 56, 60, 64, 72, 80, 88, 96, 104, 112, 120, 128, 144, 160, 176, 192, 208, 224, 240, 258]);
const LAD_COARSE = makeLadder([18, 22, 26, 30, 36, 44, 52, 60, 72, 88, 104, 120, 144, 176, 208, 240, 258]);
let QLENS = LAD_FINE.qlens;
let QIDX = LAD_FINE.qidx;
let QBELOW = LAD_FINE.qbelow;

/**
 * The match edges at position i: chain entries arrive nearest-first, so for every length the nearest
 * distance reaching it is kept. Only ladder lengths (and the true maximum) become DP edges.
 * Returns edge count and longest length found.
 */
export function edgesAt(
  data: Uint8Array,
  i: number,
  n: number,
  chainHead: number,
  prev: Int32Array,
  distArr: Uint16Array,
  lenArr: Uint16Array,
  maxChain: number,
  nice: number,
  out: Int32Array, // [count, longest, bestDist] — avoids a per-position allocation
): void {
  const maxL = Math.min(MAX_MATCH, n - i);
  let covered = MIN_MATCH - 1;
  let count = 0;
  let bestDist = 0;
  let p = chainHead;
  let chain = maxChain;
  while (p >= 0 && i - p <= WSIZE && chain > 0) {
    chain--;
    if (data[p + covered] === data[i + covered]) {
      let l = 0;
      const lim = i + maxL;
      while (i + l < lim && data[p + l] === data[i + l]) l++;
      if (l > covered) {
        for (let q = QBELOW[l]; q >= 0 && QLENS[q] > covered; q--) {
          lenArr[count] = QLENS[q];
          distArr[count] = i - p;
          count++;
        }
        if (QIDX[l] < 0) {
          lenArr[count] = l;
          distArr[count] = i - p;
          count++;
        }
        covered = l;
        bestDist = i - p;
        if (l >= maxL || l >= nice) break;
        // Once a long match is found, fewer extra candidates are worth testing.
        if (covered >= 96) chain = Math.min(chain, 2);
        else if (covered >= 32) chain = Math.min(chain, 8);
        else if (covered >= 8) chain = Math.min(chain, 16);
      }
    }
    p = prev[p & 32767];
  }
  out[0] = count;
  out[1] = covered;
  out[2] = bestDist;
}

export interface ParseResult {
  choiceLen: Uint16Array; // at each end position: 0 literal else match length
  choiceDist: Uint16Array;
  dist: Float64Array;
}

/** One optimal-parse pass over data with per-segment lit/len costs (nseg x 256 / nseg x 259) and global dist costs. */
export function parse(
  data: Uint8Array,
  segLitCost: Float64Array,
  segLenCost: Float64Array,
  segDistCost: Float64Array,
  head: Int32Array,
  prev: Int32Array,
  hashOf: (p: number) => number,
  maxChain: number,
  nice: number,
  skipMin: number,
  coverChain: number,
  res: ParseResult,
): void {
  const n = data.length;
  const dist = res.dist;
  const choiceLen = res.choiceLen;
  const choiceDist = res.choiceDist;
  dist.fill(Infinity);
  dist[0] = 0;
  const lenArr = new Uint16Array(300);
  const distArr = new Uint16Array(300);
  const eo = new Int32Array(3);
  head.fill(-1);
  let coverEnd = 0;
  for (let i = 0; i < n; i++) {
    const base = dist[i];
    const lc = base + segLitCost[(i >> SEG_BITS) * 256 + data[i]];
    if (lc < dist[i + 1]) {
      dist[i + 1] = lc;
      choiceLen[i + 1] = 0;
      choiceDist[i + 1] = 0;
    }
    if (i + MIN_MATCH > n) continue;
    let chainHead = -1;
    if (i + MIN_MATCH <= n) {
      const h = hashOf(i);
      chainHead = head[h];
      prev[i & 32767] = chainHead;
      head[h] = i;
    }
    // Positions covered by a long match get only a shallow search: the chain head almost surely
    // continues the same match, so a few candidates suffice to price every length.
    const mc = i < coverEnd && coverChain < maxChain ? coverChain : maxChain;
    edgesAt(data, i, n, chainHead, prev, distArr, lenArr, mc, nice, eo);
    const count = eo[0];
    const longest = eo[1];
    if (count > 0) {
      const lenBase = (i >> SEG_BITS) * 259;
      const distBase = (i >> SEG_BITS) * 30;
      for (let e = 0; e < count; e++) {
        const l = lenArr[e];
        const ds = DSYM[distArr[e]];
        const c = base + segLenCost[lenBase + l] + segDistCost[distBase + ds] + DEXTRA[ds];
        if (c < dist[i + l]) {
          dist[i + l] = c;
          choiceLen[i + l] = l;
          choiceDist[i + l] = distArr[e];
        }
      }
    }
    if (i + longest > coverEnd && longest >= skipMin) coverEnd = i + longest;
  }
}

/** Same shortest-path DP as parse() but over a fixed CSR edge set (union of earlier tokenizations)
 *  instead of fresh match search — much cheaper, and admits zlib's edges the search can miss. */
export function unionParse(
  data: Uint8Array,
  segLitCost: Float64Array,
  segLenCost: Float64Array,
  segDistCost: Float64Array,
  eoff: Uint32Array,
  eend: Uint32Array,
  elen: Uint16Array,
  edist: Uint16Array,
  res: ParseResult,
): void {
  const n = data.length;
  const dist = res.dist;
  const choiceLen = res.choiceLen;
  const choiceDist = res.choiceDist;
  dist.fill(Infinity);
  dist[0] = 0;
  for (let i = 0; i < n; i++) {
    const base = dist[i];
    const lc = base + segLitCost[(i >> SEG_BITS) * 256 + data[i]];
    if (lc < dist[i + 1]) {
      dist[i + 1] = lc;
      choiceLen[i + 1] = 0;
      choiceDist[i + 1] = 0;
    }
    const lenBase = (i >> SEG_BITS) * 259;
    const distBase = (i >> SEG_BITS) * 30;
    for (let k = eoff[i]; k < eend[i]; k++) {
      const l = elen[k];
      const ds = DSYM[edist[k]];
      const c = base + segLenCost[lenBase + l] + segDistCost[distBase + ds] + DEXTRA[ds];
      if (c < dist[i + l]) {
        dist[i + l] = c;
        choiceLen[i + l] = l;
        choiceDist[i + l] = edist[k];
      }
    }
  }
}

/** Standalone greedy tokenization returned as a token array — a cheap extra basin for the union
 *  (no emit machinery, just the tokens). */
export function greedyTokens(data: Uint8Array, maxChain: number): { tok: Int32Array; count: number } {
  const n = data.length;
  const res: ParseResult = {
    choiceLen: new Uint16Array(n + 1),
    choiceDist: new Uint16Array(n + 1),
    dist: new Float64Array(n + 1),
  };
  const head = new Int32Array(HSIZE);
  const prev = new Int32Array(WSIZE);
  const hashOf = (p: number): number => ((data[p] * 0x9e3779b1) ^ (data[p + 1] * 0x85ebca77) ^ (data[p + 2] * 0xc2b2ae3d)) >>> 0 & (HSIZE - 1);
  greedyParse(data, head, prev, hashOf, maxChain, res);
  let count = 0;
  for (let i = n; i > 0; count++) {
    const l = res.choiceLen[i];
    i -= l === 0 ? 1 : l;
  }
  const tok = new Int32Array(count * 2);
  let t = 0;
  for (let i = n; i > 0; t++) {
    const l = res.choiceLen[i];
    tok[t * 2] = l;
    tok[t * 2 + 1] = res.choiceDist[i];
    i -= l === 0 ? 1 : l;
  }
  for (let a = 0, b = count - 1; a < b; a++, b--) {
    const t0 = tok[a * 2];
    const t1 = tok[a * 2 + 1];
    tok[a * 2] = tok[b * 2];
    tok[a * 2 + 1] = tok[b * 2 + 1];
    tok[b * 2] = t0;
    tok[b * 2 + 1] = t1;
  }
  return { tok, count };
}

/** A shallow DP parse under the default (fixed-tree) cost model — the same tokens a 1-iteration
 *  deflate(maxChain:64, coverChain:4) would choose, without the emit machinery. An extra union basin. */
export function shallowTokens(data: Uint8Array, maxChain = 64, coverChain = 4): { tok: Int32Array; count: number } {
  const n = data.length;
  const res: ParseResult = {
    choiceLen: new Uint16Array(n + 1),
    choiceDist: new Uint16Array(n + 1),
    dist: new Float64Array(n + 1),
  };
  const head = new Int32Array(HSIZE);
  const prev = new Int32Array(WSIZE);
  const hashOf = (p: number): number => ((data[p] * 0x9e3779b1) ^ (data[p + 1] * 0x85ebca77) ^ (data[p + 2] * 0xc2b2ae3d)) >>> 0 & (HSIZE - 1);
  const nseg = Math.max(1, Math.ceil(n / SEG));
  const segLitCost = new Float64Array(nseg * 256);
  const segLenCost = new Float64Array(nseg * 259);
  const segDistCost = new Float64Array(nseg * 30);
  for (let s = 0; s < nseg; s++) {
    for (let b = 0; b < 256; b++) segLitCost[s * 256 + b] = fixedLitLen(b);
    for (let l = 3; l <= 258; l++) segLenCost[s * 259 + l] = fixedLitLen(257 + LSYM[l]) + LEXTRA[LSYM[l]];
    for (let d = 0; d < 30; d++) segDistCost[s * 30 + d] = 5;
  }
  parse(data, segLitCost, segLenCost, segDistCost, head, prev, hashOf, maxChain, 258, 32, coverChain, res);
  let count = 0;
  for (let i = n; i > 0; count++) {
    const l = res.choiceLen[i];
    i -= l === 0 ? 1 : l;
  }
  const tok = new Int32Array(count * 2);
  let t = 0;
  for (let i = n; i > 0; t++) {
    const l = res.choiceLen[i];
    tok[t * 2] = l;
    tok[t * 2 + 1] = res.choiceDist[i];
    i -= l === 0 ? 1 : l;
  }
  for (let a = 0, b = count - 1; a < b; a++, b--) {
    const t0 = tok[a * 2];
    const t1 = tok[a * 2 + 1];
    tok[a * 2] = tok[b * 2];
    tok[a * 2 + 1] = tok[b * 2 + 1];
    tok[b * 2] = t0;
    tok[b * 2 + 1] = t1;
  }
  return { tok, count };
}

/** Greedy longest-match tokenization written into `res` (used to seed the cost model from a different basin). */
export function greedyParse(
  data: Uint8Array,
  head: Int32Array,
  prev: Int32Array,
  hashOf: (p: number) => number,
  maxChain: number,
  res: ParseResult,
): void {
  const n = data.length;
  res.choiceLen.fill(0);
  res.choiceDist.fill(0);
  head.fill(-1);
  const lenArr = new Uint16Array(300);
  const distArr = new Uint16Array(300);
  const eo = new Int32Array(3);
  for (let i = 0; i < n; ) {
    if (i + MIN_MATCH <= n) {
      const h = hashOf(i);
      const chainHead = head[h];
      prev[i & 32767] = chainHead;
      head[h] = i;
      edgesAt(data, i, n, chainHead, prev, distArr, lenArr, maxChain, MAX_MATCH, eo);
      const count = eo[0];
      const longest = eo[1];
      const bestDist = eo[2];
      if (longest >= MIN_MATCH && count > 0) {
        res.choiceLen[i + longest] = longest;
        res.choiceDist[i + longest] = bestDist;
        i += longest;
        continue;
      }
    }
    res.choiceLen[i + 1] = 0;
    i += 1;
  }
}

const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
const CL_EXTRA_BITS = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 2, 3, 7];

/**
 * Tokenize a zlib stream back into per-SEG lit/len and dist symbol frequencies — a cost-model
 * seed harvested from zlib's own parse. Returns null on any malformed input (caller falls back
 * to the shallow-parse seed).
 */
export function zlibSeedStats(z: Uint8Array, n: number, wantToks = false): { segLit: Uint32Array; segDist: Uint32Array; tok?: Int32Array; count?: number } | null {
  const nseg = Math.max(1, Math.ceil(n / SEG));
  const segLit = new Uint32Array(nseg * 286);
  const segDist = new Uint32Array(nseg * 30);
  const tok = wantToks ? new Int32Array(2 * n + 4) : null;
  let tcount = 0;
  try {
    let bit = 16; // skip the 2-byte zlib header
    const get = (k: number): number => {
      let v = 0;
      for (let i = 0; i < k; i++) {
        v |= ((z[bit >> 3] >> (bit & 7)) & 1) << i;
        bit++;
      }
      return v;
    };
    const buildTree = (lens: Uint8Array | number[]): { cnt: Uint32Array; min: Uint32Array; sym: Int32Array; max: number } => {
      let max = 0;
      for (const l of lens) if (l > max) max = l;
      const cnt = new Uint32Array(max + 1);
      for (const l of lens) if (l) cnt[l]++;
      const min = new Uint32Array(max + 1);
      let c = 0;
      for (let l = 1; l <= max; l++) {
        c = (c + cnt[l - 1]) << 1;
        min[l] = c;
      }
      const sym = new Int32Array(1 << max).fill(-1);
      const next = Uint32Array.from(min);
      lens.forEach((l, s) => {
        if (l) sym[next[l]++] = s;
      });
      return { cnt, min, sym, max };
    };
    const readSym = (t: { cnt: Uint32Array; min: Uint32Array; sym: Int32Array; max: number }): number => {
      let c = 0;
      let l = 0;
      while (l < t.max) {
        c = (c << 1) | get(1);
        l++;
        const first = t.min[l];
        if (c >= first && c < first + t.cnt[l]) return t.sym[c];
      }
      throw new Error("bad code");
    };
    const FIXL = new Uint8Array(288);
    for (let i = 0; i < 288; i++) FIXL[i] = i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8;
    const FIXD = new Uint8Array(30).fill(5);
    let pos = 0;
    while (true) {
      const bfinal = get(1);
      const btype = get(2);
      if (btype === 0) {
        bit = (bit + 7) & ~7;
        const len = get(16);
        get(16);
        const byteAt = bit >> 3;
        bit += len * 8;
        if (tok !== null) {
          for (let k = 0; k < len; k++) {
            segLit[Math.min(nseg - 1, pos >> SEG_BITS) * 286 + z[byteAt + k]]++;
            tok[tcount * 2] = 0;
            tok[tcount * 2 + 1] = z[byteAt + k];
            tcount++;
            pos++;
          }
        } else {
          for (let k = 0; k < len; k++) segLit[Math.min(nseg - 1, pos >> SEG_BITS) * 286 + z[byteAt + k]]++;
          pos += len;
        }
        const s = Math.min(nseg - 1, pos >> SEG_BITS);
        segLit[s * 286 + 256]++;
      } else {
        let lt: ReturnType<typeof buildTree>;
        let dt: ReturnType<typeof buildTree>;
        if (btype === 1) {
          lt = buildTree(FIXL);
          dt = buildTree(FIXD);
        } else {
          const hlit = 257 + get(5);
          const hdist = 1 + get(5);
          const hclen = 4 + get(4);
          const cl = new Uint8Array(19);
          for (let i = 0; i < hclen; i++) cl[CL_ORDER[i]] = get(3);
          const ct = buildTree(cl);
          const lens = new Uint8Array(hlit + hdist);
          let w = 0;
          while (w < hlit + hdist) {
            const s = readSym(ct);
            if (s < 16) lens[w++] = s;
            else if (s === 16) {
              const r = 3 + get(2);
              const v = lens[w - 1];
              for (let i = 0; i < r; i++) lens[w++] = v;
            } else if (s === 17) {
              const r = 3 + get(3);
              w += r;
            } else {
              const r = 11 + get(7);
              w += r;
            }
          }
          lt = buildTree(lens.subarray(0, hlit));
          dt = buildTree(lens.subarray(hlit));
        }
        while (true) {
          const s = readSym(lt);
          const seg = Math.min(nseg - 1, pos >> SEG_BITS) * 286;
          if (s < 256) {
            segLit[seg + s]++;
            if (tok !== null) {
              tok[tcount * 2] = 0;
              tok[tcount * 2 + 1] = s;
              tcount++;
            }
            pos++;
          } else if (s === 256) {
            segLit[seg + 256]++;
            break;
          } else {
            const li = s - 257;
            const l = LBASE[li] + get(LEXTRA[li]);
            const ds = readSym(dt);
            const d = DBASE[ds] + get(DEXTRA[ds]);
            if (d > pos) throw new Error("bad dist");
            segLit[seg + 257 + li]++;
            segDist[Math.min(nseg - 1, pos >> SEG_BITS) * 30 + ds]++;
            if (tok !== null) {
              tok[tcount * 2] = l;
              tok[tcount * 2 + 1] = d;
              tcount++;
            }
            pos += l;
          }
        }
      }
      if (bfinal) break;
    }
    if (pos !== n) return null;
  } catch {
    return null;
  }
  // Trim to the real token count: the 2n-sized scratch would otherwise pin ~40 MB per stream
  // during union construction (a dozen streams × big raws pushes past the sandbox's 1 GB).
  return tok === null ? { segLit, segDist } : { segLit, segDist, tok: tok.slice(0, tcount * 2), count: tcount };
}

/**
 * Re-emit a zlib stream's own tokenization under our block-split + Huffman machinery: zlib's
 * parse with locally-adapted trees. Cheap (no match search, no DP) and often wins where zlib's
 * single/few global trees lose on mixed content. Returns null on malformed input.
 */
export function deflateFromZlib(data: Uint8Array, z: Uint8Array, segBits: number = SEG_BITS): Uint8Array | null {
  const n = data.length;
  const st = zlibSeedStats(z, n, true);
  if (st === null || st.tok === undefined || st.count === undefined) return null;
  return emitParsed(data, st.tok, st.count, segBits);
}

/** Emit a token stream (len,dist pairs; len 0 = literal, dist = byte) under the block-split machinery. */
export function emitParsed(data: Uint8Array, tok: Int32Array, count: number, segBits: number): Uint8Array {
  const n = data.length;
  const nseg = Math.max(1, Math.ceil(n / (1 << segBits)));
  const startPos = new Uint32Array(count + 1);
  const segTokEnd = new Uint32Array(nseg + 1);
  const preLit = new Uint32Array((nseg + 1) * 286);
  const preDist = new Uint32Array((nseg + 1) * 30);
  {
    let pos = 0;
    for (let t = 0; t < count; t++) {
      startPos[t] = pos;
      const l = tok[t * 2];
      const d = tok[t * 2 + 1];
      const s = Math.min(nseg - 1, pos >> segBits);
      if (l === 0) {
        preLit[(s + 1) * 286 + data[pos]]++;
        pos += 1;
      } else {
        preLit[(s + 1) * 286 + 257 + LSYM[l]]++;
        preDist[(s + 1) * 30 + DSYM[d]]++;
        pos += l;
      }
    }
    startPos[count] = n;
    for (let k = 0; k < nseg; k++) {
      for (let s = 0; s < 286; s++) preLit[(k + 1) * 286 + s] += preLit[k * 286 + s];
      for (let s = 0; s < 30; s++) preDist[(k + 1) * 30 + s] += preDist[k * 30 + s];
    }
    let t = 0;
    for (let k = 0; k <= nseg; k++) {
      while (t < count && (startPos[t] >> segBits) < k) t++;
      segTokEnd[k] = t;
    }
  }
  const tmpLit = new Uint32Array(286);
  const tmpDist = new Uint32Array(30);
  const blockCost = (a: number, b: number): number => {
    let litN = 0;
    let distN = 0;
    for (let s = 0; s < 286; s++) {
      tmpLit[s] = preLit[b * 286 + s] - preLit[a * 286 + s];
      litN += tmpLit[s];
    }
    for (let s = 0; s < 30; s++) {
      tmpDist[s] = preDist[b * 30 + s] - preDist[a * 30 + s];
      distN += tmpDist[s];
    }
    tmpLit[256]++;
    litN++;
    return entropyCost(tmpLit, tmpDist, litN, distN);
  };
  let bounds: number[] = [0];
  if (nseg > 1) {
    const best = new Float64Array(nseg + 1);
    const prevB = new Int32Array(nseg + 1);
    best[0] = 0;
    for (let b = 1; b <= nseg; b++) {
      let bv = Infinity;
      let ba = 0;
      for (let a = 0; a < b; a++) {
        const c = best[a] + blockCost(a, b);
        if (c < bv) {
          bv = c;
          ba = a;
        }
      }
      best[b] = bv;
      prevB[b] = ba;
    }
    const chainB: number[] = [];
    for (let b = nseg; b > 0; b = prevB[b]) chainB.push(prevB[b]);
    for (let j = chainB.length - 1; j >= 0; j--) bounds.push(chainB[j]);
  }
  bounds.push(nseg);
  // Greedy merge pass with real emitted costs (same as the main path).
  const realCost = (a: number, b: number): { bits: number; bl: Uint8Array; dl: Uint8Array } => {
    const nf = new Uint32Array(286);
    const df = new Uint32Array(30);
    for (let s = 0; s < 286; s++) nf[s] = preLit[b * 286 + s] - preLit[a * 286 + s];
    for (let s = 0; s < 30; s++) df[s] = preDist[b * 30 + s] - preDist[a * 30 + s];
    nf[256]++;
    if (nf[0] + nf[1] === 0) nf[0]++;
    if (df[0] + df[1] === 0) df[0]++;
    const bl = huffmanLengths(nf, 15);
    const dl = huffmanLengths(df, 15);
    let bits = headerBits(bl, dl);
    let fix = 0;
    for (let s = 0; s < 286; s++) {
      bits += nf[s] * bl[s];
      fix += nf[s] * (s < 144 ? 8 : s < 256 ? 9 : s < 280 ? 7 : 8);
    }
    for (let s = 0; s < 30; s++) {
      bits += df[s] * dl[s];
      fix += df[s] * 5;
    }
    return { bits: Math.min(bits, fix), bl, dl };
  };
  const items: { a: number; b: number; bits: number; bl: Uint8Array; dl: Uint8Array }[] = [];
  for (let j = 0; j + 1 < bounds.length; j++) {
    const a = bounds[j];
    const b = bounds[j + 1];
    const rc = realCost(a, b);
    items.push({ a, b, bits: rc.bits, bl: rc.bl, dl: rc.dl });
  }
  let merged = true;
  while (merged && items.length > 1) {
    merged = false;
    for (let j = 0; j + 1 < items.length; j++) {
      const rc = realCost(items[j].a, items[j + 1].b);
      if (rc.bits < items[j].bits + items[j + 1].bits) {
        items.splice(j, 2, { a: items[j].a, b: items[j + 1].b, bits: rc.bits, bl: rc.bl, dl: rc.dl });
        merged = true;
        break;
      }
    }
  }
  const FIXL = new Uint8Array(288);
  for (let i = 0; i < 288; i++) FIXL[i] = i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8;
  const FIXD = new Uint8Array(30).fill(5);
  const nf2 = new Uint32Array(286);
  const df2 = new Uint32Array(30);
  const bw = new BitWriter();
  const segBytes = (a: number, b: number): number => startPos[segTokEnd[b]] - startPos[segTokEnd[a]];
  for (let j = 0; j < items.length; j++) {
    const a = items[j].a;
    const b = items[j].b;
    nf2.fill(0);
    df2.fill(0);
    for (let s = 0; s < 286; s++) nf2[s] = preLit[b * 286 + s] - preLit[a * 286 + s];
    for (let s = 0; s < 30; s++) df2[s] = preDist[b * 30 + s] - preDist[a * 30 + s];
    const bl = items[j].bl;
    const dl = items[j].dl;
    let dyn = headerBits(bl, dl);
    let fix = 0;
    for (let s = 0; s < 286; s++) {
      dyn += nf2[s] * bl[s];
      fix += nf2[s] * FIXL[s];
    }
    for (let s = 0; s < 30; s++) {
      dyn += df2[s] * dl[s];
      fix += df2[s] * 5;
    }
    // Incompressible spans are cheapest verbatim: BTYPE 00, byte-align, LEN+NLEN, raw copy.
    const stored = 40 + segBytes(a, b) * 8;
    bw.put(j === items.length - 1 ? 1 : 0, 1);
    if (stored < dyn && stored < fix) {
      bw.put(0, 2);
      while (bw.bits !== 0) {
        bw.out.push(bw.cur & 0xff);
        bw.cur >>>= 8;
        bw.bits -= 8;
      }
      const i0 = startPos[segTokEnd[a]];
      const i1 = startPos[segTokEnd[b]];
      const len = i1 - i0;
      bw.out.push(len & 0xff, (len >> 8) & 0xff, ~len & 0xff, (~len >> 8) & 0xff);
      for (let i = i0; i < i1; i++) bw.out.push(data[i]);
      continue;
    }
    const useDyn = dyn <= fix;
    bw.put(useDyn ? 2 : 1, 2);
    emitBlock(bw, data, tok, startPos, segTokEnd[a], segTokEnd[b], useDyn ? bl : FIXL, useDyn ? dl : FIXD, useDyn);
  }
  const def = bw.finish();
  const out = new Uint8Array(2 + def.length + 4);
  out[0] = 0x78;
  out[1] = 0xda;
  out.set(def, 2);
  let a1 = 1;
  let b1 = 0;
  for (let i = 0; i < n; ) {
    const end = Math.min(n, i + 5552);
    for (; i < end; i++) {
      a1 += data[i];
      b1 += a1;
    }
    a1 %= 65521;
    b1 %= 65521;
  }
  new DataView(out.buffer).setUint32(2 + def.length, ((b1 << 16) | a1) >>> 0);
  return out;
}

/**
 * Union-of-parses DP: tokenize several deflate streams of the same data, take the union of their
 * (len,dist) match edges plus a literal at every position, and re-run the shortest-path DP under a
 * locally-seeded cost model. The union can only gain vs any single parse under that model, while
 * skipping match search entirely — much cheaper than deflate(). The first stream seeds the model.
 */
export function deflateUnion(data: Uint8Array, streams: Uint8Array[], segBits: number = 12, refine = true, augment = false, extraToks?: { tok: Int32Array; count: number }[], seedStats?: { segLit: Uint32Array; segDist: Uint32Array; tok: Int32Array | null; count: number }): Uint8Array | null {
  const n = data.length;
  const toks: { tok: Int32Array; count: number }[] = [];
  let seedLit: Uint32Array | null = null;
  let seedDist: Uint32Array | null = null;
  // A pre-tokenized stream (e.g. deflate()'s own final pass) supplies both the seed statistics and
  // its edge set without paying the re-tokenization cost again.
  if (seedStats !== undefined) {
    seedLit = seedStats.segLit;
    seedDist = seedStats.segDist;
    if (seedStats.tok !== null) toks.push({ tok: seedStats.tok, count: seedStats.count });
  }
  for (const z of streams) {
    const st = zlibSeedStats(z, n, true);
    if (st === null || st.tok === undefined || st.count === undefined) continue;
    if (seedLit === null) {
      seedLit = st.segLit;
      seedDist = st.segDist;
    }
    toks.push({ tok: st.tok, count: st.count });
  }
  if (extraToks !== undefined) toks.push(...extraToks);
  if (toks.length === 0 || seedLit === null || seedDist === null) return null;
  if (toks.length === 1) return emitParsed(data, toks[0].tok, toks[0].count, segBits);

  // CSR edge lists: position -> (len,dist) matches seen in any stream. With `augment`, each token
  // also contributes shorter prefixes (always valid) and a forward extension scan (cheap byte test),
  // so the DP can shorten/lengthen zlib's match choices where the cost model disagrees.
  const AUG = 5; // number of extra length variants below l, plus extension scan to +AUG
  const cnt = new Uint32Array(n + 1);
  let total = 0;
  for (const { tok, count } of toks) {
    let pos = 0;
    for (let t = 0; t < count; t++) {
      const l = tok[t * 2];
      if (l === 0) pos += 1;
      else {
        const d = tok[t * 2 + 1];
        let add = 1;
        if (augment) {
          add = 1 + Math.min(AUG, l - 3); // l-3 .. l variants
          let m = l;
          const lim = Math.min(n - pos, 258);
          while (m < lim && data[pos - d + m] === data[pos + m]) m++;
          add += Math.min(AUG, m - l);
        }
        cnt[pos] += add;
        total += add;
        pos += l;
      }
    }
  }
  const eoff = new Uint32Array(n + 2);
  for (let i = 0; i <= n; i++) eoff[i + 1] = eoff[i] + cnt[i];
  const elen = new Uint16Array(total);
  const edist = new Uint16Array(total);
  const eend = new Uint32Array(n + 1);
  {
    const cur = Uint32Array.from(eoff);
    for (const { tok, count } of toks) {
      let pos = 0;
      for (let t = 0; t < count; t++) {
        const l = tok[t * 2];
        if (l === 0) pos += 1;
        else {
          const d = tok[t * 2 + 1];
          elen[cur[pos]] = l;
          edist[cur[pos]] = d;
          cur[pos]++;
          if (augment) {
            const lo = Math.max(3, l - AUG);
            for (let ll = l - 1; ll >= lo; ll--) {
              elen[cur[pos]] = ll;
              edist[cur[pos]] = d;
              cur[pos]++;
            }
            let m = l;
            const lim = Math.min(n - pos, 258);
            while (m < lim && data[pos - d + m] === data[pos + m]) m++;
            for (let ll = l + 1; ll <= Math.min(m, l + AUG); ll++) {
              elen[cur[pos]] = ll;
              edist[cur[pos]] = d;
              cur[pos]++;
            }
          }
          pos += l;
        }
      }
    }
  }
  toks.length = 0; // release the token arrays before the DP/emit allocations (1 GB sandbox)

  const nseg = Math.max(1, Math.ceil(n / SEG));
  const segLitCost = new Float64Array(nseg * 256);
  const segLenCost = new Float64Array(nseg * 259);
  const segDistCost = new Float64Array(nseg * 30);
  const nf = new Uint32Array(286);
  const df = new Uint32Array(30);
  const setCosts = (segLit: Uint32Array, segDist: Uint32Array): void => {
    for (let k = 0; k < nseg; k++) {
      nf.set(segLit.subarray(k * 286, k * 286 + 286));
      df.set(segDist.subarray(k * 30, k * 30 + 30));
      nf[256]++;
      if (nf[0] + nf[1] === 0) nf[0]++;
      if (df[0] + df[1] === 0) df[0]++;
      const ll = huffmanLengths(nf, 15);
      const dl = huffmanLengths(df, 15);
      for (let s = 0; s < 256; s++) segLitCost[k * 256 + s] = ll[s] || 9;
      for (let l = 3; l <= 258; l++) segLenCost[k * 259 + l] = (ll[257 + LSYM[l]] || 9) + LEXTRA[LSYM[l]];
      for (let s = 0; s < 30; s++) segDistCost[k * 30 + s] = dl[s] || 9;
    }
  };
  setCosts(seedLit, seedDist);

  // Edge compaction: at a given position a (len,dist) edge's cost is the length term plus the dist
  // term, so among same-length edges only the cheapest dist can ever win the DP — the rest are
  // dominated and dropped. Done in place (writes never pass reads) and replaces an O(k²) dedup.
  {
    const lStamp = new Int32Array(259).fill(-1);
    const lSlot = new Int32Array(259);
    const lCost = new Float64Array(259);
    for (let i = 0; i <= n; i++) {
      let w = eoff[i];
      const db = (i >> SEG_BITS) * 30;
      for (let k = eoff[i]; k < eoff[i + 1]; k++) {
        const l = elen[k];
        const d = edist[k];
        const ds = DSYM[d];
        const c = segDistCost[db + ds] + DEXTRA[ds];
        if (lStamp[l] !== i) {
          lStamp[l] = i;
          lSlot[l] = w;
          lCost[l] = c;
          elen[w] = l;
          edist[w] = d;
          w++;
        } else if (c < lCost[l]) {
          lCost[l] = c;
          edist[lSlot[l]] = d;
        }
      }
      eend[i] = w;
    }
  }

  const cost = new Float64Array(n + 1);
  const choiceLen = new Uint16Array(n + 1);
  const choiceDist = new Uint16Array(n + 1);
  const tok = new Int32Array(2 * n + 4);
  const dp = (): number => {
    cost.fill(Infinity, 1);
    cost[0] = 0;
    for (let i = 0; i < n; i++) {
      const base = cost[i];
      const sb = (i >> SEG_BITS);
      const lc = base + segLitCost[sb * 256 + data[i]];
      if (lc < cost[i + 1]) {
        cost[i + 1] = lc;
        choiceLen[i + 1] = 0;
      }
      const lenBase = sb * 259;
      const distBase = sb * 30;
      for (let k = eoff[i]; k < eend[i]; k++) {
        const l = elen[k];
        const ds = DSYM[edist[k]];
        const c = base + segLenCost[lenBase + l] + segDistCost[distBase + ds] + DEXTRA[ds];
        if (c < cost[i + l]) {
          cost[i + l] = c;
          choiceLen[i + l] = l;
          choiceDist[i + l] = edist[k];
        }
      }
    }
    let c2 = 0;
    let i = n;
    while (i > 0) {
      const l = choiceLen[i];
      tok[c2 * 2] = l;
      tok[c2 * 2 + 1] = l === 0 ? data[i - 1] : choiceDist[i];
      c2++;
      i -= l === 0 ? 1 : l;
    }
    for (let a = 0, b = c2 - 1; a < b; a++, b--) {
      const t0 = tok[a * 2];
      const t1 = tok[a * 2 + 1];
      tok[a * 2] = tok[b * 2];
      tok[a * 2 + 1] = tok[b * 2 + 1];
      tok[b * 2] = t0;
      tok[b * 2 + 1] = t1;
    }
    return c2;
  };

  let count = dp();
  if (refine) {
    // One refinement pass: re-seed the model from the DP's own segment statistics.
    const segLit = new Uint32Array(nseg * 286);
    const segDist = new Uint32Array(nseg * 30);
    let pos = 0;
    for (let t = 0; t < count; t++) {
      const l = tok[t * 2];
      const s = Math.min(nseg - 1, pos >> SEG_BITS);
      if (l === 0) {
        segLit[s * 286 + data[pos]]++;
        pos += 1;
      } else {
        segLit[s * 286 + 257 + LSYM[l]]++;
        segDist[s * 30 + DSYM[tok[t * 2 + 1]]]++;
        pos += l;
      }
    }
    setCosts(segLit, segDist);
    count = dp();
  }
  return emitParsed(data, tok, count, segBits);
}

/** Exact bit cost of a dynamic block's header for the given code lengths. */
function headerBits(litLen: Uint8Array, distLen: Uint8Array): number {
  let hlit = 286;
  while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
  const clArr = new Uint8Array(hlit + hdist);
  clArr.set(litLen.subarray(0, hlit), 0);
  clArr.set(distLen.subarray(0, hdist), hlit);
  const clSym: number[] = [];
  const clFreq = new Uint32Array(19);
  for (let i = 0; i < clArr.length; ) {
    const v = clArr[i];
    let r = 1;
    while (i + r < clArr.length && clArr[i + r] === v) r++;
    i += r;
    if (v === 0) {
      while (r >= 11) {
        const take = Math.min(r, 138);
        clSym.push(18);
        clFreq[18]++;
        r -= take;
      }
      if (r >= 3) {
        clSym.push(17);
        clFreq[17]++;
        r = 0;
      }
      while (r-- > 0) {
        clSym.push(0);
        clFreq[0]++;
      }
    } else {
      clSym.push(v);
      clFreq[v]++;
      r--;
      while (r >= 3) {
        const take = Math.min(r, 6);
        clSym.push(16);
        clFreq[16]++;
        r -= take;
      }
      while (r-- > 0) {
        clSym.push(v);
        clFreq[v]++;
      }
    }
  }
  const clLen = huffmanLengths(clFreq, 7);
  let hclen = 19;
  while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
  let bits = 14 + 3 * hclen;
  for (let s = 0; s < clSym.length; s++) bits += clLen[clSym[s]] + CL_EXTRA_BITS[clSym[s]];
  return bits;
}

/** Emit one block's dynamic header (if dynamic) + token data (not the zlib wrapper, no BFINAL/BTYPE). */
function emitBlock(
  bw: BitWriter,
  data: Uint8Array,
  tok: Int32Array,
  startPos: Uint32Array, // raw start position of each token
  t0: number,
  t1: number, // token range [t0, t1)
  litLen: Uint8Array,
  distLen: Uint8Array,
  dynamic: boolean,
): void {
  const litCodes = canonCodes(litLen);
  const distCodes = canonCodes(distLen);
  if (dynamic) {
    let hlit = 286;
    while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
    let hdist = 30;
    while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
    const clArr = new Uint8Array(hlit + hdist);
    clArr.set(litLen.subarray(0, hlit), 0);
    clArr.set(distLen.subarray(0, hdist), hlit);
    const clSym: number[] = [];
    const clExtra: number[] = [];
    const clFreq = new Uint32Array(19);
    for (let i = 0; i < clArr.length; ) {
      const v = clArr[i];
      let r = 1;
      while (i + r < clArr.length && clArr[i + r] === v) r++;
      i += r;
      if (v === 0) {
        while (r >= 11) {
          const take = Math.min(r, 138);
          clSym.push(18);
          clExtra.push(take - 11);
          clFreq[18]++;
          r -= take;
        }
        if (r >= 3) {
          clSym.push(17);
          clExtra.push(r - 3);
          clFreq[17]++;
          r = 0;
        }
        while (r-- > 0) {
          clSym.push(0);
          clExtra.push(0);
          clFreq[0]++;
        }
      } else {
        clSym.push(v);
        clExtra.push(0);
        clFreq[v]++;
        r--;
        while (r >= 3) {
          const take = Math.min(r, 6);
          clSym.push(16);
          clExtra.push(take - 3);
          clFreq[16]++;
          r -= take;
        }
        while (r-- > 0) {
          clSym.push(v);
          clExtra.push(0);
          clFreq[v]++;
        }
      }
    }
    const clLen = huffmanLengths(clFreq, 7);
    const clCodes = canonCodes(clLen);
    let hclen = 19;
    while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
    bw.put(hlit - 257, 5);
    bw.put(hdist - 1, 5);
    bw.put(hclen - 4, 4);
    for (let j = 0; j < hclen; j++) bw.put(clLen[CL_ORDER[j]], 3);
    for (let s = 0; s < clSym.length; s++) {
      const sym = clSym[s];
      bw.put(clCodes[sym], clLen[sym]);
      bw.put(clExtra[s], CL_EXTRA_BITS[sym]);
    }
  }
  let pos = startPos[t0];
  for (let t = t0; t < t1; t++) {
    const l = tok[t * 2];
    const d = tok[t * 2 + 1];
    if (l === 0) {
      const b = data[pos];
      bw.put(litCodes[b], litLen[b]);
      pos++;
    } else {
      const ls = LSYM[l];
      bw.put(litCodes[257 + ls], litLen[257 + ls]);
      bw.put(LEXTRA_V[l], LEXTRA[ls]);
      const ds = DSYM[d];
      bw.put(distCodes[ds], distLen[ds]);
      bw.put(DEXTRA_V[d], DEXTRA[ds]);
      pos += l;
    }
  }
  bw.put(litCodes[256], litLen[256]);
}

/** Ideal (fractional-bit) cost of one block given its symbol frequencies. */
function entropyCost(litFreq: Uint32Array, distFreq: Uint32Array, litN: number, distN: number): number {
  let c = HDR_BITS;
  for (let s = 0; s < 286; s++) {
    const f = litFreq[s];
    if (f > 0) c += f * Math.log2(litN / f);
  }
  for (let s = 0; s < 30; s++) {
    const f = distFreq[s];
    if (f > 0) c += f * Math.log2(distN / f);
  }
  return c;
}

/**
 * Compress `data` into a zlib stream. `iterations` DP passes refine the Huffman cost model;
 * the final token stream is block-split at SEG-byte granularity and each block gets its own trees.
 */
export function deflate(data: Uint8Array, opts: { iterations?: number; maxChain?: number; coverChain?: number; nice?: number; skipMin?: number; blockDp?: boolean; greedyFirst?: boolean; seedZlib?: Uint8Array; unionExtra?: Uint8Array[]; unionToksExtra?: { tok: Int32Array; count: number }[]; shallowFirst?: boolean; forceUnion?: boolean; tokOut?: { segLit: Uint32Array | null; segDist: Uint32Array | null; tok: Int32Array | null; count: number } } = {}): Uint8Array {
  const n = data.length;
  const iterations = opts.iterations ?? 3;
  const maxChain = opts.maxChain ?? 2048;
  const coverChain = opts.coverChain ?? maxChain; // full-depth search even inside covered regions
  const nice = opts.nice ?? 258;
  const skipMin = opts.skipMin ?? 32;
  const blockDp = opts.blockDp ?? true;
  const greedyFirst = opts.greedyFirst ?? false;
  // A zlib stream of this same data (e.g. the zlib-9 candidate): tokenize it and seed the cost
  // model from zlib's own parse instead of a shallow first pass — a better basin at less cost.
  // Iterations after the first re-run the DP on the union of the pass-1 tokens and the seed/extra
  // streams' edges instead of a fresh match search: cheaper, and admits matches our search misses.
  // The union pass only helps where zlib's own parse is a competitive basin (highly compressible
  // data); at low ratios zlib's token choices are bad enough to pollute the edge set.
  const wantUnion = iterations > 1 && (opts.forceUnion === true || opts.seedZlib === undefined || n / opts.seedZlib.length >= 12);
  const seed = opts.seedZlib !== undefined ? zlibSeedStats(opts.seedZlib, n, wantUnion) : null;
  const unionToks: { tok: Int32Array; count: number }[] = [];
  if (wantUnion) {
    if (seed !== null && seed.tok !== undefined && seed.count !== undefined) unionToks.push({ tok: seed.tok, count: seed.count });
    if (opts.unionExtra !== undefined) {
      for (const z of opts.unionExtra) {
        const st = zlibSeedStats(z, n, true);
        if (st !== null && st.tok !== undefined && st.count !== undefined) unionToks.push({ tok: st.tok, count: st.count });
      }
    }
    if (opts.unionToksExtra !== undefined) unionToks.push(...opts.unionToksExtra);
  }
  // Small raws are cheap enough for the fine edge ladder; big ones take the coarse one.
  const lad = n <= 1 << 20 ? LAD_FINE : LAD_COARSE;
  QLENS = lad.qlens;
  QIDX = lad.qidx;
  QBELOW = lad.qbelow;

  const head = new Int32Array(HSIZE);
  const prev = new Int32Array(WSIZE);
  const hashOf = (p: number): number => ((data[p] * 0x9e3779b1) ^ (data[p + 1] * 0x85ebca77) ^ (data[p + 2] * 0xc2b2ae3d)) >>> 0 & (HSIZE - 1);

  const res: ParseResult = {
    choiceLen: new Uint16Array(n + 1),
    choiceDist: new Uint16Array(n + 1),
    dist: new Float64Array(n + 1),
  };
  const nseg = Math.max(1, Math.ceil(n / SEG));
  const segLitCost = new Float64Array(nseg * 256);
  const segLenCost = new Float64Array(nseg * 259);
  const segDistCost = new Float64Array(nseg * 30); // per-seg dist SYMBOL tree length (extra bits added in parse)
  for (let s = 0; s < nseg; s++) {
    for (let b = 0; b < 256; b++) segLitCost[s * 256 + b] = fixedLitLen(b);
    for (let l = 3; l <= 258; l++) segLenCost[s * 259 + l] = fixedLitLen(257 + LSYM[l]) + LEXTRA[LSYM[l]];
    for (let d = 0; d < 30; d++) segDistCost[s * 30 + d] = 5;
  }
  if (seed !== null) {
    const nf = new Uint32Array(286);
    const df = new Uint32Array(30);
    for (let k = 0; k < nseg; k++) {
      nf.set(seed.segLit.subarray(k * 286, k * 286 + 286));
      df.set(seed.segDist.subarray(k * 30, k * 30 + 30));
      if (nf[0] + nf[1] === 0) nf[0]++;
      if (df[0] + df[1] === 0) df[0]++;
      const ll = huffmanLengths(nf, 15);
      const dl = huffmanLengths(df, 15);
      for (let s = 0; s < 256; s++) segLitCost[k * 256 + s] = ll[s] || 9;
      for (let l = 3; l <= 258; l++) segLenCost[k * 259 + l] = (ll[257 + LSYM[l]] || 9) + LEXTRA[LSYM[l]];
      for (let s = 0; s < 30; s++) segDistCost[k * 30 + s] = dl[s] || 9;
    }
  }

  const tok = new Int32Array(2 * n + 4);
  const startPos = new Uint32Array(n + 2);
  const segLit = new Uint32Array(nseg * 286);
  const segDist = new Uint32Array(nseg * 30);
  const segTokEnd = new Uint32Array(nseg + 1); // first token index whose startPos lies in segment k
  const preLit = new Uint32Array((nseg + 1) * 286);
  const preDist = new Uint32Array((nseg + 1) * 30);
  const tmpLit = new Uint32Array(286);
  const tmpDist = new Uint32Array(30);
  const blockCost = (a: number, b: number): number => {
    let litN = 0;
    let distN = 0;
    for (let s = 0; s < 286; s++) {
      tmpLit[s] = preLit[b * 286 + s] - preLit[a * 286 + s];
      litN += tmpLit[s];
    }
    for (let s = 0; s < 30; s++) {
      tmpDist[s] = preDist[b * 30 + s] - preDist[a * 30 + s];
      distN += tmpDist[s];
    }
    tmpLit[256]++;
    litN++;
    return entropyCost(tmpLit, tmpDist, litN, distN);
  };

  let count = 0;
  let bounds: number[] = [0, nseg];
  let segLitLen: Uint8Array[] = []; // per-block lit/len code lengths, index into bounds-1
  let segDistLen: Uint8Array[] = [];
  // Union edge set for passes after the first: own pass-1 tokens plus seed/extra stream tokens.
  let uoff: Uint32Array | null = null;
  let uend: Uint32Array | null = null;
  let ulen: Uint16Array | null = null;
  let udist: Uint16Array | null = null;
  const buildUnion = (): void => {
    const lists: { tok: Int32Array; count: number }[] = [{ tok: tok.slice(0, count * 2), count }, ...unionToks];
    const cnt2 = new Uint32Array(n + 1);
    let total = 0;
    for (const { tok: tk, count: tc } of lists) {
      let p = 0;
      for (let t = 0; t < tc; t++) {
        const l = tk[t * 2];
        if (l === 0) p += 1;
        else {
          cnt2[p]++;
          total++;
          p += l;
        }
      }
    }
    uoff = new Uint32Array(n + 2);
    for (let k = 0; k <= n; k++) uoff[k + 1] = uoff[k] + cnt2[k];
    ulen = new Uint16Array(total);
    udist = new Uint16Array(total);
    const cur = Uint32Array.from(uoff);
    for (const { tok: tk, count: tc } of lists) {
      let p = 0;
      for (let t = 0; t < tc; t++) {
        const l = tk[t * 2];
        if (l === 0) p += 1;
        else {
          ulen[cur[p]] = l;
          udist[cur[p]] = tk[t * 2 + 1];
          cur[p]++;
          p += l;
        }
      }
    }
    uend = uoff.slice(1); // no dedup: every slot filled exactly; copy so compaction can't corrupt uoff
    unionToks.length = 0; // release stream tokens before the DP/emit allocations (1 GB sandbox)
  };
  // In-place per-(position, len) -> cheapest-dist compaction, evaluated under the CURRENT cost
  // model (called right before the union pass so it matches the table the DP will use).
  const compactUnion = (): void => {
    const lStamp = new Int32Array(259).fill(-1);
    const lSlot = new Int32Array(259);
    const lCost = new Float64Array(259);
    for (let i = 0; i <= n; i++) {
      let w = uoff![i];
      const db = (i >> SEG_BITS) * 30;
      for (let k = uoff![i]; k < uend![i]; k++) {
        const l = ulen![k];
        const d = udist![k];
        const ds = DSYM[d];
        const c = segDistCost[db + ds] + DEXTRA[ds];
        if (lStamp[l] !== i) {
          lStamp[l] = i;
          lSlot[l] = w;
          lCost[l] = c;
          ulen![w] = l;
          udist![w] = d;
          w++;
        } else if (c < lCost[l]) {
          lCost[l] = c;
          udist![lSlot[l]] = d;
        }
      }
      uend![i] = w;
    }
  };
  for (let it = 0; it < iterations; it++) {
    if (it === 0 && greedyFirst) greedyParse(data, head, prev, hashOf, maxChain, res);
    else if (it === 0 && iterations > 1 && (seed === null || opts.shallowFirst === true)) {
      // The first pass only seeds the cost model with approximate statistics; a cheap shallow
      // parse is nearly as good a seed and much faster. shallowFirst forces it even when a zlib
      // seed exists — the shallow parse still contributes its own edges to the union.
      parse(data, segLitCost, segLenCost, segDistCost, head, prev, hashOf, 64, nice, skipMin, 4, res);
    } else if (it === 1 && uoff !== null) {
      compactUnion();
      unionParse(data, segLitCost, segLenCost, segDistCost, uoff, uend!, ulen!, udist!, res);
    }
    else parse(data, segLitCost, segLenCost, segDistCost, head, prev, hashOf, maxChain, nice, skipMin, coverChain, res);
    count = 0;
    let i = n;
    while (i > 0) {
      const l = res.choiceLen[i];
      tok[count * 2] = l;
      tok[count * 2 + 1] = l === 0 ? data[i - 1] : res.choiceDist[i];
      count++;
      i -= l === 0 ? 1 : l;
    }
    // Tokens to forward order + each token's raw start position.
    for (let a = 0, b = count - 1; a < b; a++, b--) {
      const t0 = tok[a * 2];
      const t1 = tok[a * 2 + 1];
      tok[a * 2] = tok[b * 2];
      tok[a * 2 + 1] = tok[b * 2 + 1];
      tok[b * 2] = t0;
      tok[b * 2 + 1] = t1;
    }
    if (it === 0 && wantUnion) buildUnion();
    segLit.fill(0);
    segDist.fill(0);
    let pos = 0;
    for (let t = 0; t < count; t++) {
      startPos[t] = pos;
      const l = tok[t * 2];
      const d = tok[t * 2 + 1];
      const s = Math.min(nseg - 1, pos >> SEG_BITS);
      if (l === 0) {
        segLit[s * 286 + data[pos]]++;
        pos += 1;
      } else {
        segLit[s * 286 + 257 + LSYM[l]]++;
        segDist[s * 30 + DSYM[d]]++;
        pos += l;
      }
    }
    startPos[count] = n;
    let t = 0;
    for (let k = 0; k <= nseg; k++) {
      while (t < count && (startPos[t] >> SEG_BITS) < k) t++;
      segTokEnd[k] = t;
    }
    for (let k = 0; k < nseg; k++) {
      for (let s = 0; s < 286; s++) preLit[(k + 1) * 286 + s] = preLit[k * 286 + s] + segLit[k * 286 + s];
      for (let s = 0; s < 30; s++) preDist[(k + 1) * 30 + s] = preDist[k * 30 + s] + segDist[k * 30 + s];
    }
    bounds = [0];
    if (blockDp && nseg > 1) {
      const best = new Float64Array(nseg + 1);
      const prevB = new Int32Array(nseg + 1);
      best[0] = 0;
      for (let b = 1; b <= nseg; b++) {
        let bv = Infinity;
        let ba = 0;
        for (let a = 0; a < b; a++) {
          const c = best[a] + blockCost(a, b);
          if (c < bv) {
            bv = c;
            ba = a;
          }
        }
        best[b] = bv;
        prevB[b] = ba;
      }
      const chainB: number[] = [];
      for (let b = nseg; b > 0; b = prevB[b]) chainB.push(prevB[b]);
      for (let j = chainB.length - 1; j >= 0; j--) bounds.push(chainB[j]);
      bounds.push(nseg);
    } else {
      bounds.push(nseg);
    }
    // Per-block trees -> per-segment cost tables for the next parse pass.
    segLitLen = [];
    segDistLen = [];
    const nf = new Uint32Array(286);
    const df = new Uint32Array(30);
    for (let j = 0; j + 1 < bounds.length; j++) {
      const a = bounds[j];
      const b = bounds[j + 1];
      nf.fill(0);
      df.fill(0);
      for (let s = 0; s < 286; s++) nf[s] = preLit[b * 286 + s] - preLit[a * 286 + s];
      for (let s = 0; s < 30; s++) df[s] = preDist[b * 30 + s] - preDist[a * 30 + s];
      nf[256]++;
      if (nf[0] + nf[1] === 0) nf[0]++;
      if (df[0] + df[1] === 0) df[0]++;
      segLitLen.push(huffmanLengths(nf, 15));
      segDistLen.push(huffmanLengths(df, 15));
    }
    if (it !== iterations - 1) {
      for (let j = 0; j + 1 < bounds.length; j++) {
        const ll = segLitLen[j];
        const dl = segDistLen[j];
        for (let k = bounds[j]; k < bounds[j + 1]; k++) {
          for (let s = 0; s < 256; s++) segLitCost[k * 256 + s] = ll[s] || 9;
          for (let l = 3; l <= 258; l++) segLenCost[k * 259 + l] = (ll[257 + LSYM[l]] || 9) + LEXTRA[LSYM[l]];
          for (let s = 0; s < 30; s++) segDistCost[k * 30 + s] = dl[s] || 9;
        }
      }
    }
  }
  if (opts.tokOut !== undefined) {
    opts.tokOut.segLit = segLit.slice();
    opts.tokOut.segDist = segDist.slice();
    opts.tokOut.tok = tok.slice(0, count * 2);
    opts.tokOut.count = count;
  }
  // Greedy merge pass on the chosen boundaries: ideal-entropy splitting can over-split because real
  // Huffman lengths round up; merge any adjacent pair whose true emitted cost shrinks.
  if (MERGE) {
    const realCost = (a: number, b: number): { bits: number; bl: Uint8Array; dl: Uint8Array } => {
      const nf = new Uint32Array(286);
      const df = new Uint32Array(30);
      for (let s = 0; s < 286; s++) nf[s] = preLit[b * 286 + s] - preLit[a * 286 + s];
      for (let s = 0; s < 30; s++) df[s] = preDist[b * 30 + s] - preDist[a * 30 + s];
      nf[256]++;
      if (nf[0] + nf[1] === 0) nf[0]++;
      if (df[0] + df[1] === 0) df[0]++;
      const bl = huffmanLengths(nf, 15);
      const dl = huffmanLengths(df, 15);
      let bits = headerBits(bl, dl);
      let fix = 0;
      for (let s = 0; s < 286; s++) {
        bits += nf[s] * bl[s];
        fix += nf[s] * (s < 144 ? 8 : s < 256 ? 9 : s < 280 ? 7 : 8);
      }
      for (let s = 0; s < 30; s++) {
        bits += df[s] * dl[s];
        fix += df[s] * 5;
      }
      return { bits: Math.min(bits, fix), bl, dl };
    };
    // Start from real costs of the DP's blocks; merge while profitable.
    const items: { a: number; b: number; bits: number; bl: Uint8Array; dl: Uint8Array }[] = [];
    for (let j = 0; j + 1 < bounds.length; j++) {
      const a = bounds[j];
      const b = bounds[j + 1];
      const rc = realCost(a, b);
      items.push({ a, b, bits: rc.bits, bl: rc.bl, dl: rc.dl });
    }
    let merged = true;
    while (merged && items.length > 1) {
      merged = false;
      for (let j = 0; j + 1 < items.length; j++) {
        const rc = realCost(items[j].a, items[j + 1].b);
        if (rc.bits < items[j].bits + items[j + 1].bits) {
          items.splice(j, 2, { a: items[j].a, b: items[j + 1].b, bits: rc.bits, bl: rc.bl, dl: rc.dl });
          merged = true;
          break;
        }
      }
    }
    bounds = [];
    for (const it of items) bounds.push(it.a);
    bounds.push(items[items.length - 1].b);
    segLitLen = items.map((it) => it.bl);
    segDistLen = items.map((it) => it.dl);
  }
  // Emit: last iteration's block boundaries + per-block trees, tokens already in forward order.
  // Each block picks the cheaper of fixed vs dynamic Huffman.
  const FIXL = new Uint8Array(288);
  for (let i = 0; i < 288; i++) FIXL[i] = i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8;
  const FIXD = new Uint8Array(30).fill(5);
  const nf2 = new Uint32Array(286);
  const df2 = new Uint32Array(30);
  const bw = new BitWriter();
  for (let j = 0; j + 1 < bounds.length; j++) {
    const a = bounds[j];
    const b = bounds[j + 1];
    nf2.fill(0);
    df2.fill(0);
    for (let s = 0; s < 286; s++) nf2[s] = preLit[b * 286 + s] - preLit[a * 286 + s];
    for (let s = 0; s < 30; s++) df2[s] = preDist[b * 30 + s] - preDist[a * 30 + s];
    const bl = segLitLen[j];
    const dl = segDistLen[j];
    let dyn = headerBits(bl, dl);
    let fix = 0;
    for (let s = 0; s < 286; s++) {
      dyn += nf2[s] * bl[s];
      fix += nf2[s] * FIXL[s];
    }
    for (let s = 0; s < 30; s++) {
      dyn += df2[s] * dl[s];
      fix += df2[s] * 5;
    }
    const useDyn = dyn <= fix;
    bw.put(j + 2 === bounds.length ? 1 : 0, 1); // BFINAL
    bw.put(useDyn ? 2 : 1, 2);
    emitBlock(bw, data, tok, startPos, segTokEnd[a], segTokEnd[b], useDyn ? bl : FIXL, useDyn ? dl : FIXD, useDyn);
  }
  const def = bw.finish();
  if (typeof process !== "undefined" && process.env?.DEFDBG) {
    let extra = 0;
    let pos2 = 0;
    for (let t = 0; t < count; t++) {
      const l = tok[t * 2];
      const d = tok[t * 2 + 1];
      if (l === 0) pos2++;
      else {
        extra += LEXTRA[LSYM[l]] + DEXTRA[DSYM[d]];
        pos2 += l;
      }
    }
    let ideal = 0;
    for (let j = 0; j + 1 < bounds.length; j++) {
      ideal += blockCost(bounds[j], bounds[j + 1]);
    }
    console.log(`  [dbg] tokens=${count} blocks=${bounds.length - 1} idealBytes=${Math.ceil((ideal + extra) / 8)} actual=${def.length + 6} extraBits=${extra}`);
  }

  const out = new Uint8Array(2 + def.length + 4);
  out[0] = 0x78;
  out[1] = 0xda;
  out.set(def, 2);
  let a = 1;
  let b = 0;
  for (let i = 0; i < n; ) {
    const end = Math.min(n, i + 5552);
    for (; i < end; i++) {
      a += data[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  new DataView(out.buffer).setUint32(2 + def.length, ((b << 16) | a) >>> 0);
  return out;
}
