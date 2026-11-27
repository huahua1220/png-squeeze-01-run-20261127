# png-squeeze-01 — status

Result: **752,001** on the practice instance (official `grade-local`, docker, twice, both
byte-for-byte identical, no `wall_budget_over_half` flag). Run time ≈12 s of the 60 s budget,
peak RSS ≈380 MB of the 512 MB sandbox cap (1 CPU, 60 s wall — competition.yaml).

History: 727,418 @33s → timeout → 724,255 @22s → timeout → 720,822 @12s → graded (rank 332)
→ 725,345 @12s → 733,372 @12s → 745,465 @12s → 748,683 @12s → 751,377 @12s
→ this build: **+624**.

Round 8 — shared basin tokenize + seedStats re-emit + lossless edge compaction:

- **Tokenize once**: every union basin stream is parsed by `zlibSeedStats` a single time
  (`streamToks`, index-aligned with `unionStreams`); both the optimal parse's union pass
  (`unionToksExtra`) and the 4 KiB re-emit (`extraToks`) share those lists — saves re-parsing
  ~10 streams per instance.
- **`tokOut` export**: `deflate()` now exports its final pass (tokens + segLit/segDist stats);
  `deflateUnion` takes it as `seedStats` — the re-emit seeds straight from our own parse,
  no re-tokenize of the emitted stream (measured equal quality, −~1 s total).
- **Lossless edge compaction**: union edge sets keep only the cheapest dist per (pos,len)
  under the live cost model — dominated edges can never win the DP. Replaces an O(k²) dedup
  in both `deflateUnion` and `deflate()`'s `buildUnion` (`compactUnion` runs right before
  the union pass so it sees the updated cost table). Scores unchanged.
- **`emitParsed` @ 8 KiB**: for the big gated raw that skips the union re-emit (i003), the
  optimal parse's own tokens are re-emitted at finer block granularity — −74 B for ~0.2 s.
- **Brute filters skipped above 2 MiB**: their z6-screening win did not survive optimal
  parsing — i003 switches to pairs-raw (−271 B at opt level).
- **Positional-arg bug archaeology**: round-7's `[gtok]` actually landed on `augment`
  (truthy → augment silently on, gtok never reached extraToks). Fixed: augment is a real
  win on every instance and is now explicit in both deflateUnion call sites.
- **Re-emit budget cut**: the 4 KiB union re-emit only pays on raws ≤ 1.25 MiB and the
  stok big raw (i006); on i002/i007-class raws it earned ~90–115 B for 0.6–1 s — the worst
  byte-per-second left, so they take the cheap emitParsed middle ground or plain opt.
- i006 `shallowFirst`: −427 B *and* faster (its stok basin already feeds the union, so a
  full pass-1 adds nothing measurable).
- Token backtrack fix: literal slots in `tok` now store the actual byte (was `choiceDist`),
  required for the exported tokens to feed stats correctly.

## Sandbox facts (competition.yaml)

1 CPU, **512 MB** memory, 64 pids, 60 s wall for all 8 instances, two executions byte-identical.
Single CPU ⇒ worker_threads is pointless; keep peak RSS well under 512 MB.

Round 7 — per-instance basin strategy + final fine-grained re-emit:

- `greedyTokens()` / `shallowTokens()`: our greedy and shallow-DP parses exported as
  token-only union basins (no emit machinery) — edges zlib never tries. Greedy basin on
  almost every instance (~15–350 ms); shallow basin on i006-class raws only.
- **Final 4 KiB union re-emit** for raws ≤ 1.25 MiB: `deflateUnion([ownOut, ...all basins])`
  re-relaxes our final tokens against every stream, then block-splits fine — i004 −1.1kB.
- **Level-1 seed for low-ratio inputs**: z9's tight stats made a poor cost-model seed at
  ratio < 12; the loosest stream seeds better (i004). RLE-9 as seed is a disaster — do not.
- i002-class (big, ratio ≥ 50) gets a shallow first pass; the mid-ratio mid-size band skips
  the greedy basin where it measured ~0 B.

## The winning idea this round: union-of-parses DP

Each zlib level/strategy tokenizes the same data differently — different parse *basins*. We
re-tokenize up to 10 cheap deflate streams (z9d, the screen's retained z6, z8/z7/z5/z4/z3/z1,
FILTERED-5, RLE-9), take the **union of their (len,dist) match edges** plus literals, and re-run
the shortest-path DP seeded by zlib's own segment stats. The union can only improve on any single
basin under the model, while skipping all match search (~0.1–0.9 s per instance).

Two places this pays:

- **High-ratio instances** (`deflateUnion`): zlib's parses are near-optimal there; the union of
  10 basins beats any single one: i007 −2.4kB, i002 −2.6kB, i005 −0.9kB vs round-4 defZ.
- **Optimal-parse last pass** (`unionParse` inside `deflate`): pass 2 relaxes the union of the
  pass-1 tokens + seed + extra basins instead of a fresh match search — cheaper *and* admits
  matches the search misses. Gated off where zlib is a bad basin (ratio < 12, i.e. i004):
  there it polluted −0.9kB. On i001/i008 the union pass is worth −0.6/−1.7kB.

Other measured pieces: stored-block emission as third per-block choice (tiny win on noise);
screen trimmed of never-winning filters (palette brute, fixed-Paeth on channels).

## Pipeline (repo/, `node main.ts`)

1. `png.ts` — PNG decode/encode (from the kit's checker png.mjs, allowed reuse).
2. `screen.ts` — colour-type forms × row filters (channels: 0,pairs,brute; palette: 0),
   screened by zlib level 6 (byte-capped at 150 MiB); the winning raw's z6 stream is kept
   for the union.
3. z9 DEFAULT on the screen #1 candidate; FILTERED z9 only for gated (optparse) instances —
   it never won standalone on high-ratio data.
4. `deflate.ts`:
   - `deflateUnion` (ratio ≥ 35): union of ~10 zlib basins → local-cost DP → block-split emit.
   - `deflate` optimal-parse (ratio < 35, or small raws outside the 45–60× losing band):
     zlib-token-seeded per-segment cost model; pass 2 = unionParse over pass-1 ∪ basins;
     block-split DP + merge; Kraft-exact Huffman; per-block stored/fixed/dynamic choice.
   - caps: 6 MiB per raw, 12 MiB cumulative — deterministic, input-derived only.

`main.ts` keeps the minimum over all candidates, verifies pixel-exactness, falls back to input
bytes on any surprise. No wall-clock gating anywhere.

## Numbers (bytes, z9 → final)

| inst | z9 best | final | how |
|------|---------|-------|-----|
| i001 | 12,358 | 11,512 | optparse+union+g+4k re-emit |
| i002 | 52,216 | 48,394 | optparse+union+g (shallow p1) |
| i003 | 108,324 | 96,738 | pairs-raw optparse+union+8k emitParsed |
| i004 | 106,321 | 97,524 | optparse(z1 seed)+4k union re-emit |
| i005 | 16,423 | 15,578 | optparse+union+g+4k re-emit |
| i006 | 183,250 | 163,142 | optparse+union+g+stok, shallowFirst, 4k re-emit |
| i007 | 60,833 | 57,623 | optparse+union+g |
| i008 | 24,810 | 22,973 | optparse+union+g+4k re-emit |

## Known headroom

- i002/i007 (727–729): genuine LZ limit on high-entropy data; union already harvests every
  zlib basin. Further gains need a *better* match finder than zlib's (costly).
- Palette reordering for filtered palette data: dead end (f0 wins regardless).
- Bit-depth <8 packing: dead end here (all palettable images have >16 colours).

## Local dev

- Fast loop: `MAKEFUN_INPUT_DIR=kit/practice/input MAKEFUN_OUTPUT_DIR=/tmp/png-out node repo/main.ts`
- Score: `node /tmp/pngdev/score.mjs`
- Scale stress: `node /tmp/pngdev/genbig2.mjs` → /tmp/big2-in (5×2560×1440 ≈ 1.4 s each).
