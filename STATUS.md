# png-squeeze-01 — status

Result: **733,372** on the practice instance (official `grade-local`, docker, twice, both
byte-for-byte identical, no `wall_budget_over_half` flag). Run time ≈11.6 s of the 60 s budget.

History: 727,418 @33s → timeout → 724,255 @22s → timeout → 720,822 @12s → graded (rank 332)
→ 725,345 @12s → this build: **+8,027 at the same speed**.

## The winning idea this round: `deflateFromZlib`

Zlib-9's *parse* on high-ratio inputs is already near-optimal — its *block structure* is not.
So we tokenize the zlib-9 stream (full deflate parser: stored/fixed/dynamic blocks), keep zlib's
tokens verbatim, and re-emit them under our own machinery: block-split DP over 4 KiB segments
under ideal entropy, greedy merge on real emitted cost, per-block fixed-vs-dynamic choice.

- ~60–200 ms per instance (no match search, no parsing DP)
- wins zlib-9 on **every** instance (−300B to −4.6kB) and our optimal-parse on all 5 high-ratio
  ones — it turned the weakest instances around: i002 −1.7kB (+20.6 pts), i007 −1.1kB (+11.9),
  i008 −0.7kB (+15.9), i005 −0.34kB (+11.9), i001 −0.08kB (+3.9).
- gated to `ratio ≥ 35` + `raw ≤ 6 MiB` — exactly where the optimal-parse pass doesn't pay.

## Pipeline (repo/, `node main.ts`)

1. `png.ts` — PNG decode/encode (from the kit's checker png.mjs, allowed reuse).
2. `screen.ts` — colour-type forms × row filters (channels: 0,4,pairs,brute; palette: 0,brute),
   screened by zlib level 6 (byte-capped at 150 MiB).
3. z9 finals: screen #1 candidate × {DEFAULT, FILTERED}.
4. `deflate.ts`:
   - `deflateFromZlib` (ratio ≥ 35): zlib tokens re-emitted with local block trees.
   - `deflate` optimal-parse (ratio < 35, or small raws outside the 45–60× losing band):
     zlib-token-seeded per-segment cost model, 2–3 DP iterations, coarse/fine edge ladders by
     raw size, block-split DP + merge, Kraft-exact Huffman.
   - caps: 6 MiB per raw, 12 MiB cumulative — deterministic, input-derived only.

`main.ts` keeps the minimum over all candidates, verifies pixel-exactness, falls back to input
bytes on any surprise. No wall-clock gating anywhere.

## Numbers (bytes, z9 → final)

| inst | z9 best | final | how |
|------|---------|-------|-----|
| i001 | 12,358 | 12,062→12,194 | defZ |
| i002 | 52,216 | 50,573 | defZ |
| i003 | 107,302 | 97,312 | optparse |
| i004 | 106,072 | 98,662 | optparse |
| i005 | 16,423 | 16,217 | defZ |
| i006 | 178,549 | 164,586 | optparse |
| i007 | 60,833 | 59,741 | defZ |
| i008 | 24,810 | 24,127 | defZ |

## Known headroom

- i002/i007 (still weakest, ~714–721): our optimal parse can't beat zlib's tokens on
  high-entropy data; the remaining gap is genuine LZ limit.
- Palette reordering for filtered palette data measured a dead end (f0 wins regardless).
- Bit-depth <8 packing: dead end here (all palettable images have >16 colours).

## Local dev

- Fast loop: `MAKEFUN_INPUT_DIR=kit/practice/input MAKEFUN_OUTPUT_DIR=/tmp/png-out node repo/main.ts`
- Score: `node /tmp/pngdev/score.mjs`
- Scale stress: `node /tmp/pngdev/genbig2.mjs` → /tmp/big2-in (3×2560×1440 ≈ 2 s each).
