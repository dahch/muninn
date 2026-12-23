# Muninn memory-retrieval benchmark

Dependency-free evaluation harness for Muninn's memory search on LongMemEval-S
style datasets. It measures retrieval quality (`MemoryService.search()` top-k)
and compares the injected search context against full-context baselines.

## Protocol: per-question (default) vs pooled (`--pooled`)

- **Per-question (default)** evaluates each question against **only its own
  haystack**. For every question the harness creates a fresh isolated project
  under `<project>/questions/q-NNNN` inside a shared scratch `MUNINN_HOME`,
  writes a unique project marker, ingests only
  `haystack_sessions`/`haystack_session_ids` for that question, runs
  `MemoryService.search()`, measures latency, and then deletes the project and
  its per-project storage (and registry entry) before moving to the next
  question. Use `--keep-project` to keep the `q-NNNN` directories and their
  databases for inspection. This mirrors realistic single-session retrieval
  (a small project per question) and avoids the 19k-session pooled corpus.
- **Pooled (`--pooled`)** is the legacy protocol: every unique haystack session
  across all questions is ingested into one shared project and every question
  searches that pooled corpus. It answers a different question (many topics in
  one enormous memory) and is often much harder for lexical retrieval.
- `ingest`/`eval`/`all` all honour both protocols. In per-question mode `eval`
  performs each question's isolated ingestion before searching (and cleans up
  afterwards unless `--keep-project`); in pooled mode `eval` expects an already
  ingested shared project.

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

The same command with `--pooled` runs the legacy pooled corpus protocol:

```sh
npm run bench:retrieval -- all \
  --dataset bench/memory-retrieval/fixtures/mini-longmemeval.json \
  --out /tmp/muninn-retrieval-pooled \
  --k 5 --kernel-budget 2000 --pooled
```

Separate ingestion and evaluation (reusing the same isolated `--home`/`--project`):

```sh
npm run bench:retrieval -- ingest \
  --dataset bench/memory-retrieval/fixtures/mini-longmemeval.json \
  --home /tmp/muninn-retrieval-home --project /tmp/muninn-retrieval-project \
  --keep-project
npm run bench:retrieval -- eval \
  --dataset bench/memory-retrieval/fixtures/mini-longmemeval.json \
  --home /tmp/muninn-retrieval-home --project /tmp/muninn-retrieval-project \
  --out /tmp/muninn-retrieval-out --k 5 --keep-project
```

Without `--home`/`--project` the harness uses a deterministic isolated directory
under `os.tmpdir()/muninn-memory-retrieval/<dataset-sha-prefix>/`. Storage is
always isolated from the real `~/.muninn` through `MUNINN_HOME`.

### Commands and options

- `ingest` — creates the isolated `MUNINN_HOME`. Per-question (default): for
  each question, creates `<project>/questions/q-NNNN`, saves one observation
  per haystack session (`category: note`, `scope: project`,
  `topicKey: longmemeval.<session_id>`, title `LongMemEval session <id>`,
  content = role/content transcript), times it, and removes the project/storage
  unless `--keep-project`. With `--pooled`, saves each unique haystack session
  once in the shared project and logs every entry. Re-runs are idempotent
  (identical entries are skipped; changed bodies supersede the active key).
- `eval` — runs `MemoryService.search()` in real ranking order for each question,
  with `--k` validated to `1..20` (default `5`), and measures query latency.
  Per-question (default) isolates and ingests each question first; `--pooled`
  evaluates the shared project as before.
- `all` — `ingest` then `eval` in one isolated home, per-question by default.

`--dataset` is required. `--out` is required for `eval`/`all`. `--kernel-budget`
(default `2000`, alias `--budget`) sets the kernel baseline budget. `--model`
sets the ranking model label in `results.json` (default
`muninn-search-lexical-tiered-v1`). `--pooled` selects the legacy pooled corpus;
`--per-question` restates the default. `--keep-project` keeps the per-question
project directories and their per-project storage. `--json` prints JSON instead
of the Markdown table. Run with `--help` for the full list.

## Output

`--out <dir>` writes:

- `results.md` — Markdown tables for aggregate metrics, per-question retrieval
  metrics, and per-question context baselines, with explicit metric definitions
  and the active protocol.
- `results.json` — deterministic metrics JSON: schema, `mode`
  (`per-question`/`pooled`), dataset name and sha256, `k`, ranking
  model/implementation, aggregate metrics, and per-question results. It contains
  no timestamps or wall-clock values, so repeated runs over the same
  dataset/project produce identical JSON.
- `timings.json` — separate wall-clock measurements: per-question query latency
  and nearest-rank p50/p95, plus ingest timing (including per-question ingest
  p50/p95 in per-question mode). `ingest.json` is also written by `ingest --out`,
  `all`, and per-question `eval`.

### What each number measures

- **Recall@k** — binary hit per question: 1 when at least one
  `answer_session_ids` entry is in the top-k search results (matched by
  `longmemeval.<session_id>` topic key), averaged as a hit rate.
- **MRR@k** — reciprocal rank of the first evidence result in top-k, averaged.
- **Precision@k** — evidence results in top-k divided by `k`, averaged.
- **Injected tokens** — the top-k results rendered as
  `[rank] topicKey\ntitle\ncontent` joined by blank lines; tokens are
  `ceil(UTF-8 bytes / 4)` (accumulated incrementally without joining).
- **Latency p50/p95** — nearest-rank percentiles of `MemoryService.search()`
  call time across questions.
- **Baseline (a) full haystack dump** — per-question complete haystack
  serialized as role/content transcripts; tokens `ceil(UTF-8 bytes / 4)`
  accumulated incrementally without joining the transcript. In per-question
  mode this reports the real tokens of that question's haystack. Its evidence
  coverage is 1.0 by construction (answer sessions are chosen from that
  haystack), so coverage/hit rate are reported as **N/A** rather than a fake
  1.000.
- **Baseline (b) `memory brief` full** — complete project brief
  (`budgetChars: "all"`, detail full). Tokens are estimated by streaming
  observation rows from SQLite (`estimateFullBriefTokens`) instead of
  materializing the full Markdown, so the pooled 19k-session corpus is never
  duplicated into huge strings (and is not built twice). Coverage is 1.0 by
  construction for the project that holds the haystack and is reported as
  **N/A**.
- **Baseline (c) `memory kernel` (budget N)** — `getKernel({ budget: N })`
  Markdown. Per-question mode runs one kernel on each question's isolated
  project and reports its tokens and approximate evidence coverage. Pooled mode
  is **N/A** when the pooled corpus exceeds the memory-safe kernel baseline cap
  (`POOLED_KERNEL_MAX_BRIEF_TOKENS`) or when the computed kernel yields no
  evidence hits for any question; a tiny budget over the pooled corpus is not a
  meaningful retrieval baseline.

No pooled baseline builds the complete project brief twice: the brief token
estimate streams rows, and the pooled kernel is skipped (N/A) on large corpora.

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
