# Muninn memory-retrieval benchmark

Dependency-free evaluation harness for Muninn's memory search on LongMemEval-S
style datasets. It measures retrieval quality (`MemoryService.search()` top-k)
and compares the injected search context against full-context baselines.

## Prerequisites

Build the package first so the Node CLI can load the public API from `dist/`:

```sh
npm ci
npm run build
```

## Usage

From the repository root, with the bundled offline fixture:

```sh
npm run bench:retrieval -- all \
  --dataset bench/memory-retrieval/fixtures/mini-longmemeval.json \
  --out /tmp/muninn-retrieval-out \
  --k 5 --kernel-budget 2000
```

Separate ingestion and evaluation (reusing the same isolated `--home`/`--project`):

```sh
npm run bench:retrieval -- ingest \
  --dataset bench/memory-retrieval/fixtures/mini-longmemeval.json \
  --home /tmp/muninn-retrieval-home --project /tmp/muninn-retrieval-project
npm run bench:retrieval -- eval \
  --dataset bench/memory-retrieval/fixtures/mini-longmemeval.json \
  --home /tmp/muninn-retrieval-home --project /tmp/muninn-retrieval-project \
  --out /tmp/muninn-retrieval-out --k 5
```

Without `--home`/`--project` the harness uses a deterministic isolated directory
under `os.tmpdir()/muninn-memory-retrieval/<dataset-sha-prefix>/`. Storage is
always isolated from the real `~/.muninn` through `MUNINN_HOME`.

### Commands and options

- `ingest` — creates the isolated `MUNINN_HOME` and project, then saves one
  observation per unique haystack session: `category: note`,
  `scope: project`, `topicKey: longmemeval.<session_id>`, title
  `LongMemEval session <session_id>`, content = role/content transcript. Re-runs
  are idempotent (identical entries are skipped; changed bodies supersede the
  active key). Elapsed time is measured and written to `ingest.json` with `--out`.
- `eval` — runs `MemoryService.search()` in real ranking order for each question,
  with `--k` validated to `1..20` (default `5`), and measures query latency.
- `all` — `ingest` then `eval` in one isolated project.

`--dataset` is required. `--out` is required for `eval`/`all`. `--kernel-budget`
(default `2000`, alias `--budget`) sets the kernel baseline budget. `--model`
sets the ranking model label in `results.json` (default
`muninn-search-lexical-tiered-v1`). `--json` prints JSON instead of the Markdown
table. Run with `--help` for the full list.

## Output

`--out <dir>` writes:

- `results.md` — Markdown tables for aggregate metrics, per-question retrieval
  metrics, and per-question context baselines, with explicit metric definitions.
- `results.json` — deterministic metrics JSON: dataset name and sha256, `k`,
  ranking model/implementation, aggregate metrics, and per-question results.
  It contains no timestamps or wall-clock values, so repeated runs over the same
  dataset/project produce identical JSON.
- `timings.json` — separate wall-clock measurements: per-question query latency
  and nearest-rank p50/p95, plus ingest timing when using `all`. `ingest.json`
  is also written by `ingest --out` and by `all`.

### What each number measures

- **Recall@k** — binary hit per question: 1 when at least one
  `answer_session_ids` entry is in the top-k search results (matched by
  `longmemeval.<session_id>` topic key), averaged as a hit rate.
- **MRR@k** — reciprocal rank of the first evidence result in top-k, averaged.
- **Precision@k** — evidence results in top-k divided by `k`, averaged.
- **Injected tokens** — the top-k results rendered as
  `[rank] topicKey\ntitle\ncontent` joined by blank lines; tokens are
  `ceil(UTF-8 bytes / 4)`.
- **Latency p50/p95** — nearest-rank percentiles of `MemoryService.search()`
  call time across questions.
- **Baseline (a) full haystack dump** — per-question complete haystack
  serialized as role/content transcripts; tokens `ceil(UTF-8 bytes / 4)`;
  coverage = fraction of `answer_session_ids` present in that haystack.
- **Baseline (b) `memory brief` full** — `getSessionBrief({ budgetChars: "all",
  detail: "full" })` Markdown; same whole-project context for every question;
  tokens `ceil(UTF-8 bytes / 4)`; evidence coverage is approximate via
  `longmemeval.<id>` topic keys present in the brief.
- **Baseline (c) `memory kernel` (budget N)** — `getKernel({ budget: N })`
  Markdown; same whole-project context for every question; tokens and
  approximate coverage via topic keys.

## Dataset and offline behavior

The harness accepts a LongMemEval-S JSON array of questions with
`question_id`, `question`, `answer`, `haystack_sessions` (message lists of
`{role, content}`), optional `haystack_session_ids` (parallel ids; otherwise
synthetic `session-N` ids) and `answer_session_ids`. It supports both an array
and `{ questions: [...] }`.

The bundled fixture `fixtures/mini-longmemeval.json` has 3 questions and 5
synthetic sessions; all tests and examples run offline with it.

To fetch the real LongMemEval-S dataset (~277 MB) from HuggingFace:

```sh
node bench/memory-retrieval/fetch-dataset.mjs
# or node bench/memory-retrieval/fetch-dataset.mjs --out <path> --force
```

Default HuggingFace URL:
`https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned/resolve/main/longmemeval_s_cleaned.json`
(override with `--url` or `LONGMEMEVAL_URL`). The downloader streams to a temp
file and reports network failures cleanly; it is not required by the harness and
the harness never fails offline.
