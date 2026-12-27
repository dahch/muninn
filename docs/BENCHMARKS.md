# Benchmarks

This document records the measured retrieval benchmarks behind the `--max-tokens`
budget, sentence-packing, query-normalization and BM25 tuning changes. Every
number below was measured with the repository harness; unmeasured values are
marked `—` rather than estimated.

## What the harness measures

- **Recall@5:** fraction of questions where at least one `answer_session_ids`
  session appears in the top-5 results (matched by `longmemeval.<session_id>`
  topic keys), averaged over the 500 questions.
- **MRR@5:** mean reciprocal rank of the first evidence session in top-5 (0 if
  absent).
- **Answer-term coverage:** for each question, the fraction of normalized answer
  terms present in the concatenated budgeted top-5 evidence content, averaged
  over questions. Matching is token-boundary based, not semantic.
- **Injected tokens:** top-5 results rendered as
  `[rank] topicKey\ntitle\ncontent` entries joined by two newlines, measured as
  `ceil(UTF-8 bytes / 4)` without joining the full context. Budgeted search must
  stay at or below `--max-tokens` per question.
- **Determinism:** the harness has no RNG and fixed question order. Question
  project ids are deterministic (`sha256(datasetSha + "\0" + questionIndex +
  "\0" + questionId)`), and `results.json` contains no timestamps or wall-clock
  values (`timings.json` is separate).
- **Bootstrap:** paired confidence intervals use 10,000 resamples over
  `questionId` with fixed seed `20261224` (resampling with replacement, 2.5th /
  97.5th percentiles, two-sided `p = 2·min(P(Δ* ≤ 0), P(Δ* ≥ 0))` capped at 1).
  For the #30 comparison, the baseline artifact is the custom scorer run at
  `b=0.75`, `k1=1.2`, validated byte-exact against SQLite's built-in `bm25()`.

## Protocol and dataset

- **Dataset:** LongMemEval-S, complete 500-question set
  (`/tmp/lme/longmemeval_s_cleaned.json`, SHA-256
  `d6f21ea9d60a0d56f34a05b609c79c88a451d2ae03597821ea3d5a9678c3a442`).
- **Protocol:** per-question (default) with an isolated project per question,
  `--k 5` (`MemoryService.search()` top-5), and a fixed token budget per
  question (`--max-tokens 1024` or `--max-tokens 2048`). All five results are
  retained for the ranking reference; budgeted evidence is measured on the
  results actually returned after budgeting.
- **Ingest reuse:** the benchmark fixtures were ingested once into
  `/tmp/bench-r24-home` and `/tmp/bench-r24-project`; every reported evaluation
  reused that ingest (`--keep-project`) and reported `0 created, 0 updated,
  23854 skipped`.

### Reproduction commands

```sh
npm ci
npm run build

# First evaluation on an empty --home/--project creates the isolated
# per-question projects; later runs reuse them and log "23854 skipped".
node bench/memory-retrieval/run.mjs eval \
  --dataset /tmp/lme/longmemeval_s_cleaned.json \
  --home /tmp/bench-r24-home --project /tmp/bench-r24-project \
  --out /tmp/bench-doc-out-1024 --k 5 --max-tokens 1024 --keep-project

node bench/memory-retrieval/run.mjs eval \
  --dataset /tmp/lme/longmemeval_s_cleaned.json \
  --home /tmp/bench-r24-home --project /tmp/bench-r24-project \
  --out /tmp/bench-doc-out-2048 --k 5 --max-tokens 2048 --keep-project
```

The harness is in `bench/memory-retrieval/run.mjs`. `results.json` contains the
aggregate metrics and per-question records; `timings.json` contains timings.
The #30 runs recorded here wrote `/tmp/bench-doc-out-1024/results.json` and
`/tmp/bench-doc-out-2048/results.json` (wall time about 214 s and 200 s
including the skipped-ingest pass).

## Historical results at 1024 tokens

Coverage is answer-term coverage. Deltas name their comparator. The same-ingest
anchor for the #30 delta is the #28 build (`2b470b6`, which already includes the
merged #27 multi-window packing): `0.964` recall / `0.8956` MRR / `0.700062`
coverage.

| Stage | Commit / PR | Recall@5 | MRR@5 | Coverage@1024 | Coverage@2048 | Tokens mean/max @1024 | Delta & confidence | Notes |
|---|---|---:|---:|---:|---:|---:|---|---|
| Baseline fair-share | `9bb1c37` (#23) | 0.964 | 0.8941 | 0.643 | 0.731 | 1020 / — | reference | fair-share chunk allocation baseline (historical ingest) |
| Sentence packing (reverted) | `a5bf5fb` (#24), reverted `#26` / `6d5f823` | 0.964 | 0.8941 | 0.463 (raw 0.462512) | 0.590 (raw 0.589704) | 973.3 / 1019 | coverage -0.180 vs #23 baseline (0.643 → 0.463) | **reverted** for real coverage regression |
| Multi-window sentence packing | `a9c049a` (#27) | 0.964 | 0.8941 | 0.683 (raw 0.683057) | 0.762 (raw 0.761953) | 1007.8 / 1023 | coverage +0.0403 vs #23 baseline; 95% CI [0.0130, 0.0679], p ≈ 0.0046, paired bootstrap 10k: 114 improve / 70 worsen / 316 tie; in the 82 questions with zero coverage, mean coverage 0.311 | windows render ` … `; @2048 0.731 → 0.762 |
| Query-term normalization | `2b470b6` (#28) | 0.964 | 0.8956 | 0.700062 | — (measured only @1024) | 1005.0 / 1021 | coverage +0.0168 vs #27; 95% CI [0.00007, 0.0337], p ≈ 0.0498 | **marginal**: CI lower bound touches 0; document as such |
| Observation BM25 tuning `b=0.25`, `k1=2.0` | `368bb6c` (#30) | 0.974 | 0.9064 | 0.705529 | 0.779070 | 1004.8 / 1022 | vs #28: recall +0.010; MRR +0.0108, 95% CI [0.00313, 0.01883], p ≈ 0.0052 (W/L/T 21/3/476); coverage +0.0055 (exact +0.005467), 95% CI [-0.00688, 0.01823], p ≈ 0.3984 (W/L/T 33/16/451) | tokens max 1022 <= 1024; paired bootstrap 10k; @2048 measured with current main (see below) |

**Ingest note:** the #23, #24 and #27 historical rows were measured on earlier
builds/ingests and are shown for context only; in particular the `0.6833`
figure quoted at the time for #27/#28 came from a pre-#27-fix build. Do not mix
those historical rows into the same-ingest #30 delta: the #30 comparison uses
the shared-ingest `2b470b6` anchor (`0.964` / `0.8956` / `0.700062`) and the
fresh `368bb6c` run (`0.974` / `0.9064` / `0.705529`) over the same 23,854
skipped sessions. The #30 MRR and recall gains are statistically clear; the
#30 coverage point estimate is positive but its 95% CI includes zero.

## BM25 b/k1 sweep at 1024 tokens (PR #30)

SQLite FTS5's built-in `bm25()` hardcodes `k1=1.2` and `b=0.75` in
`sqlite3.c` and exposes no SQL parameters for them. The sweep used a temporary
`fts5vocab`-backed scorer; at `b=0.75`, `k1=1.2` it matched SQLite's built-in
`bm25()` to float precision and reproduced the baseline metrics exactly. All
runs used the official harness @1024 with reused ingest (`23854 skipped`).
Wall times include the skipped-ingest pass.

| b | k1 | Recall@5 | MRR@5 | Coverage@1024 | Tokens max | Run wall time |
|---:|---:|---:|---:|---:|---:|---:|
| 0.00 | 1.2 | 0.974 | 0.905833 | 0.705253 | 1022 | 124s |
| 0.25 | 1.2 | 0.970 | 0.900333 | 0.710258 | 1022 | 123s |
| 0.50 | 1.2 | 0.968 | 0.900933 | 0.705639 | 1021 | 124s |
| 0.75 | 1.2 | 0.964 | 0.895600 | 0.700062 | 1021 | 122s |
| 1.00 | 1.2 | 0.960 | 0.893200 | 0.698300 | 1021 | 124s |
| 0.00 | 2.0 | 0.974 | 0.911100 | 0.699184 | 1022 | 123s |
| **0.25** | **2.0** | **0.974** | **0.906400** | **0.705529** | **1022** | **123s** |

Selected variant: `b=0.25`, `k1=2.0` (merged in #30). It improves recall, MRR
and coverage over the `#28` baseline. `b=0.0, k1=2.0` reaches a higher MRR
(0.9111) but its coverage (0.699184) falls below baseline, so it does not
dominate the baseline criterion.

## Current main at 2048 tokens

Measured on current main `368bb6c` in the same reused ingest (fresh run output
`/tmp/bench-doc-out-2048/results.json`):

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
`/tmp/bench-doc-out-2048`, wall time 200s including the skipped-ingest pass).
For reference, the fair-share baseline measured 0.731 coverage @2048 and PR
#27 measured 0.762 (@2048 values; PR #28 was measured only @1024).

## Neutral invariant: rare-term bonus guard (#29, closed, not merged)

PR #29 tested whether the rare non-query term bonus (`rarePresence * 0.65`)
should be applied only to query-matched units. Investigation over the
500-question top-5:

- 430,014 sentence units; 286,768 (66.7%) have no `queryMatch`.
- 6/500 questions have a top-1 result with no query-matched unit.
- 74/500 questions have at least one non-query unit outscoring the best
  query-matched unit.
- 5/500 questions have top-5 results with no query-matched unit at all.

Restricting the bonus to `matchedQuery` units produced exactly identical
aggregate results at six decimals (`0.9640` recall / `0.8956` MRR / `0.700062`
coverage), with 0 per-question gains and 0 losses. This is an explicit
invariant — the ranker already filters by query in practice — not an
improvement, so #29 was closed without merging. The accompanying MRR
diagnostic found 55/500 questions with evidence in top-5 but not at rank 1;
55/55 lost on BM25 (`normalizedBm25 = 1` on the rival, median Δscore 0.145)
with zero ties (minimum gap 1.4e-9), zero temporal-decay decisions, zero
key/entity/importance boost differences, and zero near-duplicates (max Jaccard
0.227). A linear length prior (α=0.06) was not adopted: simulated MRR +0.0023
and recall +0.004 came with coverage −0.011 (19 worsen / 11 improve).

## What did not work: #24 sentence packing (reverted by #26)

PR #24 replaced chunk-level evidence selection with a single contiguous
sentence window around the densest query sentence. At 1024 tokens answer-term
coverage fell from `0.643` to `0.463` (and at 2048 from `0.731` to `0.590`)
while recall@5 (`0.964`) and MRR@5 (`0.8941`) stayed flat. The change was
reverted in #26. Lesson: without a real coverage gain — especially when
dispersed answer-bearing sentences are dropped — a change is a regression even
if recall and MRR look intact.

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

## Limitations

- Results are lexical BM25/search-planning measurements; Muninn does not use
  embeddings here.
- One dataset (LongMemEval-S, 500 questions), one budget pair (1024/2048), and
  `k=5` per-question isolated projects; absolute numbers do not automatically
  generalize to pooled memories or other domains.
- Answer-term coverage is a string/token-boundary proxy, not an LLM judge or
  semantic equivalence.
- Historical rows come from different builds/ingests and are marked as such;
  only same-ingest comparisons are used for deltas.
- The harness has no RNG and fixed question order, but wall-clock timings and
  machine load vary.
- The custom observation BM25 scorer applies to observation search; handoff and
  code queries keep SQLite's built-in `bm25()`.

## Cross-version comparison: 0.7.0 vs 0.8.0 (measured 2026-12-25)

Both comparisons use clean clones of the tags (`v0.7.0` = 519e709, `v0.8.0` = 89da3c0), Node
24.21.0, and the repository harnesses; no ranking code was modified for either arm.

### Retrieval (LongMemEval-S, 500 questions, k=5)

Same protocol, ingest and dataset as above (dataset sha256 `d6f21ea9…`). The 0.8.0 rounds reproduce
the numbers documented in this file (0.705529 @1024, 0.779070 @2048, 1005/2033 tokens) and the
@1024 run repeated byte-identically. For 0.7.0 the harness needed two adapter changes only:
`getKernel` is guarded as unavailable (memoryKernel N/A) and category `note` is mapped to
`discovery` (0.7.0 rejects `note`).

| arm | recall@5 | MRR@5 | answer-term coverage | injected tokens/q | p50 query |
|---|---:|---:|---:|---:|---:|
| 0.8.0, no budget | 0.974 | 0.9064 | 0.885 | 16,779 | 93 ms |
| 0.8.0, `--max-tokens 2048` | 0.974 | 0.9064 | 0.779 | 2,033 | 102 ms |
| 0.8.0, `--max-tokens 1024` | 0.974 | 0.9064 | 0.706 | 1,005 | 102 ms |
| 0.7.0, no budget (not supported) | 0.964 | 0.8941 | 0.879 | 16,121 | 13 ms |

- Budgeting does not change ranking: recall@5 and MRR@5 are identical with and without the budget;
  the cost of the budget is answer-term coverage (0.885 → 0.779 → 0.706).
- 0.8.0 ranks better than 0.7.0 at the same token level (+1.0 pt recall@5, +1.2 pt MRR@5).
- Session-level evidence coverage at 5 is 0.922 in all three 0.8.0 arms: the budget trims text
  inside the returned sessions and does not drop sessions.
- Harness baselines: full haystack dump 123,513 tokens/q, memory brief 127,182 tokens/q. The
  2,000-token kernel is not a retrieval baseline (evidence coverage 0.032); 0.7.0 has no kernel.
- Latency is a single-machine, single-process measurement, not a latency benchmark.

### Value bench (3 tasks × 3 arms × 3 reps = 27 runs)

Command Code 1.100.3 (the earlier 12-run bench used 1.99.0), `deepseek-v4.1-flash`, one mini-service repo, pre-registered hidden tests
(15 per rep), isolated `HOME`, arms counterbalanced per rep. All 27 runs completed (no exclusions).

| arm | hidden tests | input tokens (total) | output tokens (total) | wall s (total) | median turns | MCP calls (errors) |
|---|---:|---:|---:|---:|---:|---:|
| no Muninn | 6/45 | 1,384,957 | 46,316 | 516 | 8 | 0 (0) |
| 0.7.0 | 32/45 | 3,772,853 | 156,566 | 1,353 | 12 | 96 (26) |
| 0.8.0 | 35/45 | 3,381,054 | 138,017 | 1,525 | 11 | 73 (15) |

By task (hidden tests passed):

| task | no Muninn | 0.7.0 | 0.8.0 |
|---|---:|---:|---:|
| `create-expense` | 6/18 | 16/18 | 18/18 |
| `refunds` | 0/18 | 16/18 | 17/18 |
| `daily-report` | 0/9 | 0/9 | 0/9 |

- `daily-report` fails in every arm: the pre-registered test is broken, so it does not
  discriminate. Discriminative totals are 6/36, 32/36 and 35/36.
- Activation: the rules block was injected and verified by sha256 per arm; all 18 Muninn runs
  called MCP and none of the 9 control runs did.
- Mechanism: `maxTokens` and `muninn_kernel` are documented in the 0.8.0 rules block but were used
  in 0/9 runs (0 tool calls with `maxTokens`, 0 kernel calls), parsed from the run NDJSONs. Both
  instructions are conditional ("when context is tight") and it never triggered, so the budget
  feature is not what lowered the cost here.
- Cost of memory vs no memory: 2.7× (0.7.0) and 2.4× (0.8.0) input tokens, 2.6× and 3.0× wall time.
- Caveats: N=3, one model, one mini-repo, author-written tests; 26 and 15 MCP tool errors across
  117 calls are counted as-is.
- Artifacts: [bench/value-ab/results-0-8-0/](../bench/value-ab/results-0-8-0/) (27 run JSONs, gzipped NDJSON, mechanism and verification files) and the multi-arm harness [bench/value-ab/harness/](../bench/value-ab/harness/).

#### Input-alias evidence (0.9.3)

From the 27 value-ab 0.8.0 runs above:

| Alias justified for 0.9.3 | Tool errors |
|---|---:|
| `muninn_handoff.action: "save"` | 12 (8 direct, 4 inside codemode) |
| boolean `detail` in `muninn_search`/`muninn_context` | 2 |
| string `nextSteps` in `muninn_handoff` | 1 |
| **Total contract errors** | **15 of 34** |

The other 19 of the 34 `tool_errored` calls are 14 phantom-required schema errors already fixed in 0.9.2 and 5 environment/agent errors. Any future input alias needs the same measured evidence (see the invariant in [`AGENTS.md`](../AGENTS.md)).
