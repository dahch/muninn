# Benchmarks

This document records the measured retrieval benchmarks behind the `--max-tokens`
budget, sentence-packing, query-normalization and BM25 tuning changes. Every
number below was measured with the repository harness; unmeasured values are
marked `—` rather than estimated.

## Methodology

- **Dataset:** LongMemEval-S, complete 500-question set
  (`/tmp/lme/longmemeval_s_cleaned.json`,
  SHA-256 `d6f21ea9d60a0d56f34a05b609c79c88a451d2ae03597821ea3d5a9678c3a442`).
- **Protocol:** per-question (default) with isolated project per question,
  `--k 5` (`MemoryService.search()` top-5), and a fixed token budget per question
  (`--max-tokens 1024` or `--max-tokens 2048`). All five results are retained
  for the ranking reference; budgeted evidence is measured on the results
  actually returned after budgeting.
- **Fixed state / no RNG:** the harness has no random seed. Reproducibility is
  fixed by the dataset checksum, fixed question order, deterministic isolated
  project ids (`sha256(datasetSha + "\0" + questionIndex + "\0" + questionId)`),
  fixed `--home`/`--project` directories and fixed CLI flags. `results.json`
  contains no timestamps or wall-clock values (timings live in `timings.json`).
- **Token metric:** rendered `[rank] topicKey\ntitle\ncontent` entries joined
  with two newlines, measured as `ceil(UTF-8 bytes / 4)`; tokens must stay at or
  below the configured budget.
- **Evidence:** the benchmark fixtures were ingested once into
  `/tmp/bench-r24-home` and `/tmp/bench-r24-project`; every reported evaluation
  reused that ingest (`--keep-project`) and reported `0 created, 0 updated,
  23854 skipped`.

### Reproduction commands

```sh
npm ci
npm run build

# First evaluation creates the isolated per-question projects; later runs reuse
# them and log "23854 skipped".
node bench/memory-retrieval/run.mjs eval \
  --dataset /tmp/lme/longmemeval_s_cleaned.json \
  --home /tmp/bench-r24-home --project /tmp/bench-r24-project \
  --out /tmp/bench-out-1024 --k 5 --max-tokens 1024 --keep-project

node bench/memory-retrieval/run.mjs eval \
  --dataset /tmp/lme/longmemeval_s_cleaned.json \
  --home /tmp/bench-r24-home --project /tmp/bench-r24-project \
  --out /tmp/bench-out-2048 --k 5 --max-tokens 2048 --keep-project
```

The harness is in `bench/memory-retrieval/run.mjs`. `results.json` contains the
aggregate metrics and per-question records; `timings.json` contains timings.

## Historical results at 1024 tokens

Coverage is answer-term coverage (mean fraction of normalized answer terms
present in budgeted top-5 evidence). Deltas are measured against the stated
comparator. Paired confidence intervals use 10,000 bootstrap resamples over
`questionId` with fixed seed `20261224` (resampling with replacement, 2.5th /
97.5th percentiles, two-sided p = 2·min(P(Δ* ≤ 0), P(Δ* ≥ 0)) capped at 1).
For the #30 comparison, the baseline artifact is the custom scorer run at
`b=0.75`, `k1=1.2`, validated byte-exact against SQLite's built-in `bm25()`.

| Stage | Commit / PR | Recall@5 | MRR@5 | Coverage@1024 | Coverage@2048 | Tokens mean/max @1024 | Delta & confidence | Notes |
|---|---|---:|---:|---:|---:|---:|---|---|
| Baseline fair-share | `9bb1c37` (#23) | 0.964 | 0.8941 | 0.643 | 0.731 | 1020 / — | reference | fair-share chunk allocation baseline |
| Sentence packing (reverted) | `a5bf5fb` (#24), reverted `#26` / `6d5f823` | 0.964 | 0.8941 | 0.463 (raw 0.462512) | 0.590 (raw 0.589704) | 973.3 / 1019 | coverage -0.180 vs baseline (0.643 → 0.463) | **reverted** for real coverage regression |
| Multi-window sentence packing | `a9c049a` (#27) | 0.964 | 0.8941 | 0.683 (raw 0.683057) | 0.762 (raw 0.761953) | 1007.8 / 1023 | coverage +0.0403 vs baseline; 95% CI [0.0130, 0.0679], p ≈ 0.0046, paired bootstrap 10k | windows render ` … `; @2048 0.731 → 0.762 |
| Query-term normalization | `2b470b6` (#28) | 0.964 | 0.8956 | 0.700062 | — (measured only @1024) | 1005.0 / 1021 | coverage +0.0168 vs #27; 95% CI [0.00007, 0.0337], p ≈ 0.0498 | **marginal**: CI lower bound touches 0; document as such |
| Observation BM25 tuning `b=0.25`, `k1=2.0` | `368bb6c` (#30) | 0.974 | 0.9064 | 0.705529 | 0.779070 | 1004.8 / 1022 | vs #28: recall +0.010; MRR +0.0108, 95% CI [0.00313, 0.01883], p ≈ 0.0052 (W/L/T 21/3/476); coverage +0.0055 (exact +0.005467), 95% CI [-0.00688, 0.01823], p ≈ 0.3984 (W/L/T 33/16/451) | tokens max 1022 <= 1024; paired bootstrap 10k; @2048 measured with current main (see below) |

## BM25 b/k1 sweep at 1024 tokens (PR #30)

SQLite FTS5's built-in `bm25()` hardcodes `k1=1.2` and `b=0.75` in
`sqlite3.c` and exposes no SQL parameters for them. The sweep used a temporary
`fts5vocab`-backed scorer; at `b=0.75`, `k1=1.2` it reproduced SQLite's
built-in `bm25()` to float precision and reproduced the baseline metrics
exactly. All runs used the official harness @1024 with reused ingest
(`23854 skipped`). Wall times include the skipped-ingest pass.

| b | k1 | Recall@5 | MRR@5 | Coverage@1024 | Tokens max | Run wall time |
|---:|---:|---:|---:|---:|---:|---:|
| 0.00 | 1.2 | 0.974 | 0.905833 | 0.705253 | 1022 | 124s |
| 0.25 | 1.2 | 0.970 | 0.900333 | 0.710258 | 1022 | 123s |
| 0.50 | 1.2 | 0.968 | 0.900933 | 0.705639 | 1021 | 124s |
| 0.75 | 1.2 | 0.964 | 0.895600 | 0.700062 | 1021 | 122s |
| 1.00 | 1.2 | 0.960 | 0.893200 | 0.698300 | 1021 | 124s |
| 0.00 | 2.0 | 0.974 | 0.911100 | 0.699184 | 1022 | 123s |
| **0.25** | **2.0** | **0.974** | **0.906400** | **0.705529** | **1022** | **123s** |

Selected variant: `b=0.25`, `k1=2.0` (merged in #30). It improves recall, MRR and
coverage over the `#28` baseline. `b=0.0, k1=2.0` reaches a higher MRR
(0.9111) but its coverage (0.699184) falls below baseline, so it does not
dominate the baseline criterion.

## Current main at 2048 tokens

Measured on current main `368bb6c` in the same reused ingest:

| Metric | Value |
|---|---:|
| Questions | 500 |
| Recall@5 | 0.974 |
| MRR@5 | 0.9064 |
| Answer-term coverage | 0.779070 |
| Answer-term presence | 0.904 |
| Tokens/q mean | 2032.7 |
| Tokens/q max | 2047 |
| Results/q | 5.00 |

Command: the `--max-tokens 2048` reproduction command above (output directory
`/tmp/v30-out-2048`, wall time 201s including the skipped-ingest pass). For
reference, the fair-share baseline measured 0.731 coverage @2048 and PR #27
measured 0.762 (@2048 values; PR #28 was measured only @1024).

## Lessons

- **#24 was reverted for a real regression.** Single-window sentence packing
  lowered answer-term coverage from 0.643 to 0.463 at 1024 tokens while
  recall/MRR stayed flat; being correct-looking was not enough.
- **#29 was metric-neutral and was not merged.** Restricting the rare-term
  bonus to query-matched units was a correct invariant guard, but it was
  identical to six decimals (0.9640 / 0.8956 / 0.700062) with 0 losses and 0
  gains. An invariant is not an improvement; correctness alone does not pass
  the merge bar.
- **#28 is marginal and is documented as such.** Its coverage +0.0168 vs #27
  came with 95% CI [0.00007, 0.0337] and p ≈ 0.0498; the lower bound touches
  zero.
- **#30's MRR gain is significant, but its coverage gain is not.** Paired
  10k bootstrap vs #28: MRR +0.0108, 95% CI [0.00313, 0.01883], p ≈ 0.0052
  (21 improve / 3 worsen / 476 tie); answer-term coverage +0.005467, 95% CI
  [-0.00688, 0.01823], p ≈ 0.3984 (33 improve / 16 worsen / 451 tie). The
  coverage confidence interval crosses zero.
- **Acceptance criteria are explicit.** Recall must not drop, coverage must not
  drop and tokens must stay within budget; MRR/coverage improvements must clear
  the confidence interval against the baseline before merging. Deltas must
  name their comparator and reproduce via the commands above.
- **The BM25 sweep changed a parameter, not the indexing unit.** The remaining
  MRR gap to 1.0 still points at the indexing unit (session → passages) rather
  than only score tuning.
