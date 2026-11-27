# png-squeeze-01 — status

Result: **720,822** on the practice instance (official `grade-local`, docker, twice, both
byte-for-byte identical, no `wall_budget_over_half` flag). Run time ≈11.7 s of the 60 s budget
(~5× headroom; server rejected two earlier builds on `run_completes` timeout, so margin stays wide).

History: 727,418 @ ~33 s → timeout reject → 724,255 @ ~22 s → second timeout reject →
this build: −3,433 pts (−0.47%) for ~2× more speed.

Speed work (all deterministic, never wall-clock):
- `deflateOpt` runs **only when `raw.length < topZ9 * 35`** — the compression-ratio gate.
  Measured on all 8 practice instances: it only ever wins when zlib left room
  (i003 34.6×, i006 15.5×, i004 8.7× ⇒ −8–9 kB each). High-ratio inputs (37–74×: zlib's
  parse already near-optimal) skip it and lose ≤ ~450 B.
- `DEFLATE_BYTE_BUDGET` = 8 MiB cumulative raw bytes — pathological/larger sets degrade
  to zlib deterministically.
- `deflateOpt` runs `iterations:2, maxChain:512`; iteration 1 is a cheap shallow seed parse
  (chain 64, covered-depth 4) since it only feeds the cost model.
- Filter list: dropped `minsum` (never won; winners are f0 / pairs / brute only).
- z9 finals: top-2 candidates × {DEFAULT, FILTERED} (Z_RLE never won; FILTERED wins
  i003/i004/i006 and must stay).
- `SCREEN_BYTE_BUDGET` = 150 MiB cumulative raw bytes — the level-6 screen is likewise
  byte-capped so huge instance sets degrade rather than time out.

## Pipeline (repo/, `node main.ts`)

1. `png.ts` — PNG decode/encode (from the kit's checker png.mjs, allowed reuse).
2. `screen.ts` — colour-type forms (palette / grey / tRNS-key / RGB / RGBA) × row-filter
   strategies (0,1,2,4 / pairs / brute). Every (form, filter) candidate is screened
   with zlib level 6; the two smallest then get zlib level 9 with 2 strategies.
3. `deflate.ts` — custom optimal-parse DEFLATE, gated as above:
   - 3-byte hash chains, length-quantized match edges (~40 edges/position)
   - shortest-path DP whose cost model is **per-16KiB-segment** (lit/len/dist symbol costs
     from the previous iteration's per-block Huffman trees), 2 iterations
   - block-split DP over segments under an ideal-entropy model, then a greedy merge pass
     using real emitted cost
   - each emitted block picks the cheaper of fixed vs dynamic Huffman
   - package-merge length-limited Huffman (Kraft-exact)

`main.ts` keeps the minimum over all candidates, decodes the answer back and compares every
pixel; on any mismatch or error it writes the input bytes, so the custom encoder can only
improve the score, never regress it. The candidate set depends only on input bytes
(sizes, ratio) — nothing on wall-clock — so output is deterministic on any hardware.

## Numbers (bytes, z9 → custom deflate, where the gate fired)

| inst | zlib-9 | mine | ratio |
|------|--------|------|-------|
| i003 | 108,099 | 97,979 | 90.6% |
| i004 | 106,191 | 98,834 | 93.1% |
| i006 | 183,250 | 169,226 | 92.3% |

(i001/i002/i008's ~110–450 B deflate wins are traded away by the gate for speed;
i005/i007 lose to zlib — the min-of-candidates rule absorbs them either way.)

## Known headroom

- i005/i007: the cost-model iteration converges to a slightly worse fixed point than zlib's
  lazy parse (~600–700 B each). Greedy warm-start did not escape it.
- `brute` row-filter costs ~200–235 ms/image in the screen (per-row deflateSync calls);
  its wins on i003/i004 were kept, but a cheap per-row estimator could reclaim ~1–2 s.

## Local dev

- Fast loop: `MAKEFUN_INPUT_DIR=kit/practice/input MAKEFUN_OUTPUT_DIR=/tmp/png-out node repo/main.ts`
- Score: `node /tmp/pngdev/score.mjs`; per-instance deflate comparison: `node /tmp/pngdev/testdef.mjs`
  (env `ONLY/ITERS/CHAIN/SKIP/DEFDBG`).
- Scale stress: `node /tmp/pngdev/genbig.mjs` writes 2560×1440 cases to /tmp/big-in
  (2 instances ran in ~2 s under the same budgets).
