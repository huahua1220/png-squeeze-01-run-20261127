# png-squeeze-01 — status

Result: **725,345** on the practice instance (official `grade-local`, docker, twice, both
byte-for-byte identical, no `wall_budget_over_half` flag). Run time ≈11–12 s of the 60 s budget.
Server: the previous 720,822 build was GRADED (rank 332 of 2,677); this build should land ~749k+.

History: 727,418 @ ~33 s → timeout reject → 724,255 @ ~22 s → timeout reject →
720,822 @ ~12 s → server GRADED → this build: +4,523 at same speed.

## What changed this round

- **zlib-token cost-model seed** (`zlibSeedStats` in deflate.ts): the zlib-9 stream of the same
  raw is tokenized (full deflate parser: stored/fixed/dynamic blocks) and its per-16KiB-segment
  lit/len/dist frequencies seed the DP cost model. A strictly better basin than the shallow
  seed parse — `iterations:2` now beats the old `iterations:3` (i006 164.6kB vs 167.8kB) while
  being faster, and it makes deflateOpt win on 6/8 instances.
- **Gate widened**: deflateOpt runs when ratio<35 (as before) OR raw≤1MiB outside the measured
  45–60× "losing band" — adds i001 (+361B) and i008 (+296B), still excludes losers i005 (56×)
  and i002 (2.6MB). Per-raw cap 6MiB + 12MiB cumulative budget backstop pathological sets.
- **Screen slimmed**: luminance-order palette keeps only f0 (its brute never won); channels
  drops f1/f2 (never won; pairs/brute cover them); brute deflates only 4 of 5 filters per row
  (skips the worst signedSum among 0–3, Paeth always tried).
- **z9 finals**: only the screen's #1 candidate gets zlib-9 ×{DEFAULT,FILTERED} (runner-up z9
  never won on any instance).
- **Speed**: `edgesAt` returns via out-param (no per-position allocation); coarse match-length
  ladder on raws >1MiB (fine ladder kept for small raws); `coverChain:128`; `iterations:3` only
  when ratio<10 (i004-type data where the third pass pays).

## Pipeline (repo/, `node main.ts`)

1. `png.ts` — PNG decode/encode (from the kit's checker png.mjs, allowed reuse).
2. `screen.ts` — colour-type forms × row-filter strategies (0,4 / pairs / brute on channels;
   0,brute on palette). Every candidate is screened with zlib level 6.
3. `deflate.ts` — custom optimal-parse DEFLATE on the screen winner, gated as above:
   - zlib-9 token seed -> per-segment cost model (no shallow seed pass needed)
   - 3-byte hash chains, quantized match edges (two ladders by raw size)
   - shortest-path DP under per-16KiB-segment costs, 2 iterations (3 when ratio<10)
   - block-split DP under ideal entropy + real-cost greedy merge; per block fixed vs dynamic
   - package-merge length-limited Huffman (Kraft-exact)

`main.ts` keeps the minimum over all candidates, decodes the answer back and compares every
pixel; on any mismatch or error it writes the input bytes. The candidate set depends only on
input bytes — nothing on wall-clock — so output is deterministic on any hardware.

## Numbers (bytes, best zlib-9 → custom deflate where gated)

| inst | zlib-9 | mine | ratio |
|------|--------|------|-------|
| i001 | 12,358 | 12,135 | 98.2% |
| i003 | 108,099 | 97,312 | 90.0% |
| i004 | 106,191 | 98,662 | 92.9% |
| i006 | 183,250 | 164,586 | 89.8% |
| i008 | 24,810 | 24,604 | 99.2% |

(i002's ~400B deflate win is traded away for ~2 s; i005/i007 lose to zlib — absorbed by min rule.)

## Known headroom

- i005/i007: optimal parse still converges to a worse fixed point than zlib (~600–700B).
- i002/i007 are the weakest instances (~701 pts): high-entropy RGBA/RGB content where neither
  filters nor optimal parse find much; a real step would need better entropy coding than
  deflate allows (no — PNG is deflate-only) or smarter filter choice for photos.
- Prize line (775,929) is ~7% bytes away; recovering the full 727,418-era score inside ~12 s
  is the realistic milestone.

## Local dev

- Fast loop: `MAKEFUN_INPUT_DIR=kit/practice/input MAKEFUN_OUTPUT_DIR=/tmp/png-out node repo/main.ts`
- Score: `node /tmp/pngdev/score.mjs`; per-instance deflate comparison: `node /tmp/pngdev/testdef.mjs`
  (env `ONLY/ITERS/CHAIN/SKIP/DEFDBG`).
- Scale stress: `node /tmp/pngdev/genbig2.mjs` writes 2560×1440 cases to /tmp/big2-in
  (3 instances ≈4 s each under the same budgets; huge low-ratio raws are byte-capped out of deflate).
