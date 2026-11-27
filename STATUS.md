# png-squeeze-01 — status

Result: **724,255** on the practice instance (official `grade-local`, docker, twice, both
byte-for-byte identical, no `wall_budget_over_half` flag). Run time ≈22 s of the 60 s budget.

History: 727,418 @ ~33 s (commit d457da4) → server REJECTED the entry on a grade-run timeout
(final instance set is larger). Cut to a deterministic ~2/3-speed build, −3,163 pts (−0.4%).

Speed work (all deterministic, never wall-clock):
- `deflateOpt` capped by a global raw-byte budget (16 MiB across instances); over-budget
  instances fall back to the zlib answer deterministically.
- `deflateOpt` runs `iterations:2, maxChain:1024`; iteration 1 is a cheap shallow seed parse
  (chain 64, covered-depth 4) since it only feeds the cost model.
- z9 finals dropped the never-winning Z_RLE pass and use top-3 candidates.

## Pipeline (repo/, `node main.ts`)

1. `png.ts` — PNG decode/encode (from the kit's checker png.mjs, allowed reuse).
2. `screen.ts` — colour-type forms (palette / grey / tRNS-key / RGB / RGBA) × row-filter
   strategies (0,1,2,4 / minsum / pairs / brute). Every (form, filter) candidate is screened
   with zlib level 6; the four smallest then get zlib level 9 with 3 strategies.
3. `deflate.ts` — custom optimal-parse DEFLATE run on the screen winner:
   - 3-byte hash chains, length-quantized match edges (~40 edges/position)
   - shortest-path DP whose cost model is **per-16KiB-segment** (lit/len/dist symbol costs
     from the previous iteration's per-block Huffman trees), 3 iterations
   - block-split DP over segments under an ideal-entropy model, then a greedy merge pass
     using real emitted cost
   - each emitted block picks the cheaper of fixed vs dynamic Huffman
   - package-merge length-limited Huffman (Kraft-exact)

`main.ts` keeps the minimum over all candidates, decodes the answer back and compares every
pixel; on any mismatch or error it writes the input bytes, so the custom encoder can only
improve the score, never regress it. The candidate set is fixed — nothing depends on
wall-clock time, so output is deterministic on any hardware.

## Numbers (bytes, z9 → custom deflate)

| inst | zlib-9 | mine | ratio |
|------|--------|------|-------|
| i001 | 12,358 | 11,995 | 97.1% |
| i002 | 52,216 | 51,494 | 98.6% |
| i003 | 108,099 | 97,218 | 90.0% |
| i004 | 106,191 | 97,792 | 92.1% |
| i005 | 16,423 | 17,001* | 103.5% |
| i006 | 183,250 | 167,815 | 91.6% |
| i007 | 60,833 | 61,546* | 101.2% |
| i008 | 24,843 | 24,465 | 98.5% |

(*zlib answer kept on those two — the min-of-candidates rule already absorbs the loss.)

## Known headroom

- i005/i007: the cost-model iteration converges to a slightly worse fixed point than zlib's
  lazy parse (~600–700 B each). Greedy warm-start did not escape it.
- Finer split granularity / sliding-boundary search; match-edge caching across iterations
  for speed.

## Local dev

- Fast loop: `MAKEFUN_INPUT_DIR=kit/practice/input MAKEFUN_OUTPUT_DIR=/tmp/png-out node repo/main.ts`
- Score: `node /tmp/pngdev/score.mjs`; per-instance deflate comparison: `node /tmp/pngdev/testdef.mjs`
  (env `ONLY/ITERS/CHAIN/SKIP/DEFDBG`).
