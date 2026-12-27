# Changelog

## [Unreleased]

## [0.9.3] - 2026-12-27

Muninn 0.9.3 accepts the MCP argument vocabulary agents already send in value-ab runs: `muninn_handoff` accepts `action: "save"` as an alias of `checkpoint` and coerces a string `nextSteps` to a one-item array, while `muninn_search` and `muninn_context` accept boolean `detail` values (`true` -> `full`, `false` -> `compact`). These fixes address 15 of the 34 tool errors observed across the 27 value-ab 0.8.0 runs while keeping existing defaults and schemas (`muninn_search` still requires only `query`, `detail` defaults to `compact`). The agent rules now clarify that handoff `action` is optional and defaults to `checkpoint`, and that `muninn_save` is for observations, not handoffs.

### Fixed

- **MCP agent vocabulary compatibility.** Accept `muninn_handoff` action `save` as an alias of `checkpoint`; accept boolean `detail` (`true` = `full`, `false` = `compact`) in `muninn_search`/`muninn_context`; accept a single string for `muninn_handoff.nextSteps` and normalize it to `[string]` without breaking arrays. The schema descriptions and handoff rules bullet now state these semantics explicitly; no defaults or existing action meanings changed.

## [0.9.2] - 2026-12-27

Muninn 0.9.2 fixes the MCP tool `inputSchema` advertised by `tools/list`: fields with Zod `.default()` values are now generated in input mode so they no longer appear as required, while their defaults remain advertised. Strict clients that validate arguments against the schema no longer reject calls such as `muninn_search` with only `query` because `limit` or `detail` were missing.

### Fixed

- **Defaulted MCP fields are no longer advertised as required.** `z.toJSONSchema` now uses
  `io: "input"`, so `muninn_search` requires only `query`, and `muninn_context` and
  `muninn_handoff` advertise no required fields; `detail.default` remains `compact` and
  `limit.default` remains `10`/`20`. This addresses schema-driven validation failures such as the
  bench's 14 of 34 tool errors caused by missing `detail`/`limit`.

## [0.9.1] - 2026-12-26

Muninn 0.9.1 moves the optional tree-sitter WASM pack to optional peer dependencies so the default install no longer downloads `web-tree-sitter` or `@vscode/tree-sitter-wasm`. The default installed tree drops from 101 to 99 packages and from 71.7 MB to 46.1 MB measured by the package smoke test (about 26 MB, roughly a third of the previous footprint). Tier B is simply not installed by default: when the two peer dependencies are absent, non-TypeScript/JavaScript files continue to use the deterministic heuristic extraction; installing both packages reactivates Tier B.

### Changed

- **Tree-sitter Tier B becomes optional peer dependencies.** `web-tree-sitter` and
  `@vscode/tree-sitter-wasm` moved from `optionalDependencies` to optional `peerDependencies` (with
  `peerDependenciesMeta.*.optional = true` and repo `devDependencies`), removing two packages and
  about 26 MB from the default install (101 -> 99 packages; 71.7 MB -> 46.1 MB measured). Tier B
  is no longer installed by default; with it absent, non-TypeScript/JavaScript extraction uses the
  deterministic heuristic, and installing both peer dependencies reactivates Tier B.

## [0.9.0] - 2026-12-26

Muninn 0.9.0 makes TypeScript an optional peer dependency loaded lazily, so default installs omit it and the code graph degrades to heuristic/tree-sitter extraction when it is absent. The CLI now dynamically imports the MCP server only for `muninn mcp`, removing the Model Context Protocol SDK and zod from the startup path, and reports actionable, single-line TypeScript/install errors. Contract checks and symbol indexing still require TypeScript in the target project, while `--version` and `memory list` stay fast.

### Changed

- **TypeScript is now an optional peer dependency loaded lazily.** `typescript` moved out of
  `dependencies` to an optional peer (`>=4.8.0`) plus a dev dependency, and is no longer imported at
  startup. `muninn --version` and `muninn memory list` no longer pay the TypeScript load cost, and
  default installs stay lighter. The code graph falls back to heuristic/tree-sitter extraction when
  TypeScript is absent; `muninn check`, `muninn_verify_contract` and `muninn memory index` return an
  actionable install error. The `muninn index` summary exposes `typescriptVersion` and the CLI only
  claims the Compiler API when Tier A is actually active; after installing TypeScript in an already
  indexed project, run `muninn index --full` to re-extract TypeScript/JavaScript files.

## [0.8.1] - 2026-12-25

Patch release: `muninn --version` now reports the installed package version instead of a hardcoded 0.5.0, the published npm tarball is smoke-tested in CI before shipping, and the 0.7.0 vs 0.8.0 benchmark documentation and artifacts are published.

### Changed

- **Cross-version benchmark and README evidence refresh.** docs: added the measured 0.7.0 vs 0.8.0
  comparison (retrieval on LongMemEval-S at 500 questions and the 3-arm value bench, 27 runs) to
  `docs/BENCHMARKS.md`; the README evidence table now shows the 0.7.0/0.8.0/no-Muninn arms and
  points at `bench/value-ab` instead of claiming the A/B harness was unversioned.
- bench: three-arm value bench artifacts (27 runs) and multi-arm harness (`MUNINN_CLI_V070`/`MUNINN_CLI_V080`); README/RESULTS pointer.

### Fixed

- cli: `--version` reports the package version instead of the hardcoded 0.5.0 (it now reads package.json at runtime; the test asserts against package.json).

## [0.8.0] - 2026-12-24

### Added

- **Public benchmark documentation.** docs: benchmarks públicos — added `docs/BENCHMARKS.md` with methodology, measured results, b/k1 sweep and lessons.
- **Budgeted search evidence (`--max-tokens`).** `muninn memory search --max-tokens <N>` (and MCP
  `muninn_search` `maxTokens`/`max_tokens`) caps the evidence returned across all results to `N`
  estimated tokens (`chars/4`). Result bodies are split into paragraph/message chunks; chunks
  containing query terms are selected first, content cut by the budget ends with `[truncated]`, and
  bounded results carry a `truncated` flag. With `--max-tokens --json`, the CLI emits
  `{ maxTokens, usedTokens, truncated, results }`; without the flag the existing array output and
  full content are unchanged. A budget too small for any result returns an empty list with exit
  code 0, invalid budgets exit 1, and `--explain` includes the truncation state. The
  memory-retrieval benchmark adds `--max-tokens` and reports injected tokens, recall/MRR and
  answer-string/answer-term presence in returned evidence. No new dependencies.
- **Observation importance, expiry and pruning (schema v9).** `observations` gains
  `importance INTEGER NOT NULL DEFAULT 3 CHECK(importance BETWEEN 1 AND 5)` and `expires_at TEXT NULL`
  (ISO UTC). The idempotent v9 migration preserves existing rows, links, indexes, triggers and FTS data,
  upgrades databases created by v6/v7/v8, and is applied by `muninn memory init` and `muninn doctor`
  (which migrates an existing older file before inspecting it and still never creates a database).
  `muninn memory save` accepts `--importance <1-5>` (default 3; out of range exits 1),
  `--expires-at <ISO|YYYY-MM-DD>` and `--ttl <30d|12h|45m>` (mutually exclusive; invalid dates and
  durations exit 1), stored as canonical ISO UTC. `muninn_save` exposes `importance` and `expiresAt`
  (plus the `expires_at` alias). `muninn memory get <id> [--json]` and `muninn memory list --json`
  include `importance` and `expiresAt`; JSONL snapshots carry both fields. Search ranking gains an
  explainable `importanceBoost = importanceWeight * (importance - 3) / 2` contribution (default
  `importanceWeight` 0.15, so importance 3 contributes 0 and existing orderings stay stable), exposed
  under `--explain`/`explain: true` and overridable with `--importance-weight <n>` or MCP
  `importanceWeight`/`importance_weight`; the formula and default are documented in `muninn memory
  --help`. Search, context, list, brief and kernel exclude observations with `expires_at <= now` by
  default; `--include-expired` (CLI) and `includeExpired`/`include_expired` (MCP) restore them for
  search/list/context/brief. The kernel always excludes expired rows, adds `omittedExpired` to its JSON
  payload and stats comment, and prints a warning when entries were omitted. `muninn memory prune
  --expired [--dry-run] [--json]` deletes expired observations transactionally with a
  `matched`/`deleted`/`dryRun` report (idempotent; removes entity links and updates FTS).
  `muninn doctor` reports `expired_observations` with count, ids and the prune hint, and is clean after
  the prune. No new dependencies.
- **Possible topic-key conflicts.** `muninn memory conflicts [--json]` lists active, non-expired
  observations that share a `(category, topicKey)` across project and global scope (including legacy
  same-scope duplicates) with ids, count, scopes and a summary; it never auto-resolves them.
  `muninn doctor` emits one `possible_conflict` warning per conflicted topicKey with the ids and a hint,
  keeps exit code 0, and includes the structured `conflicts` report in `--json`. `src/agent-rules.ts`
  and the checked-in AGENTS.md rules block document the new save metadata, conflict inspection and expiry workflow.
  No new dependencies.
- **Memory retrieval evaluation harness.** `bench/memory-retrieval/` adds a dependency-free Node harness
  (`npm run bench:retrieval -- ingest|eval|all ...`, or `node bench/memory-retrieval/run.mjs`) for
  LongMemEval-S style datasets. `ingest` saves each unique haystack session as one observation
  (`category: note`, `scope: project`, `topicKey: longmemeval.<session_id>`) into an isolated
  `--home`/`--project` and times ingestion; `eval` runs the real `MemoryService.search()` ranking at
  `--k` (1..20, default 5) and reports recall@k, MRR, precision@k, injected tokens
  (`ceil(UTF-8 bytes/4)`), query latency p50/p95 and context baselines (full haystack dump, complete
  `memory brief`, and `memory kernel --budget N`, default 2000) with clearly labelled definitions.
  `--out <dir>` writes deterministic `results.json` (no timestamps), `results.md` and a separate
  `timings.json`. A bundled 3-question/5-session offline fixture backs the Vitest suite, and
  `bench/memory-retrieval/fetch-dataset.mjs` downloads LongMemEval-S from HuggingFace when network is
  available (the harness never requires it). No new dependencies.
- **Per-question retrieval protocol (default) for the memory benchmark.** The harness now evaluates
  each question against only its own haystack in an isolated per-question project under a shared scratch
  `MUNINN_HOME` (`<project>/questions/q-NNNN`), reusing the home while deleting each project and its
  storage between questions (or keeping them with `--keep-project`). `--pooled` preserves the previous
  pooled-corpus protocol. Full-context baselines are honest: full-haystack-dump and full-brief evidence
  coverage is reported as N/A because it is 1.0 by construction, the pooled `memory kernel` baseline is
  N/A when it has no evidence signal or the corpus exceeds the memory-safe cap, and per-question reports
  real haystack dump tokens plus a kernel over the question's isolated project. Full-brief token counts
  are estimated incrementally/streaming from SQLite rows (no joined brief string, no double full-brief
  build), and haystack/search-context tokens are accumulated incrementally without joining. No new
  dependencies.
- **`note` observation category (schema v8).** Observations accept `category: "note"` for raw
  free-form notes (CLI, MCP, library and seed surfaces validate against the shared
  `VALID_CATEGORIES` list). Schema v8 rebuilds the `observations` table to extend its category CHECK
  constraint, preserving rowids, rows, indexes, triggers, FTS/trigram indexes and
  `observation_entities` links; the migration is idempotent and verified with `foreign_key_check`.
  `src/db/schema.sql` and the embedded `SCHEMA_SQL` fallback stay byte-for-byte in sync. No new
  dependencies.
- **Automatic session handoffs.** `muninn handoff auto [--transcript <path>] [--dry-run] [--json] [--force]`
  (also `muninn memory handoff auto`) builds a deterministic handoff without an LLM: the goal comes from
  the first user message or latest commit, the state from the branch, uncommitted files and the last
  assistant message (trimmed to 600 characters), next steps from `- [ ]`, `TODO` and `Next steps` patterns,
  and files from `git status`. `--dry-run` previews without saving, `--json` returns
  `{ created, id, goal, state, next, files, skipped, reason }`, an active handoff is a no-op unless
  `--force` supersedes it with a note, and missing transcript plus no Git changes exits 1 with a clear
  error. Handoffs are stored with agent `muninn-auto` and tag `auto`; schema v7 adds a `tags` column to
  handoffs (idempotent migration, carried through snapshots). `muninn hook session-end` reads Claude Code
  hook JSON from stdin (`session_id`, `transcript_path`, `cwd`, `hook_event_name`), parses JSONL
  user/assistant messages and text blocks while ignoring `tool_result`, runs the auto-handoff and never
  breaks the session: errors go to `.muninn/hook.log`, success info goes to stderr, and the exit code is
  always 0. `muninn hooks install --agent claude --auto-handoff` adds the bare `muninn hook session-end`
  SessionEnd hook idempotently alongside existing hooks and refreshes older variants; `muninn hooks status`
  reports the auto-handoff hook as `present` or `outdated`, while installs without the flag keep their
  previous behavior. No new dependencies.
- **`muninn memory kernel` — budgeted, injectable memory.** `muninn memory kernel [--budget <n>]
  [--project-only] [--stats] [--as-of <YYYY-MM-DD|ISO>] [--json]` prints a compact deterministic
  Markdown kernel ready to paste into a prompt. Its first line is
  `<!-- muninn kernel v1 project=<name> entries=N tokens=T/B -->` (default budget 2,000 estimated
  tokens, `ceil(chars/4)`), followed by a stats comment (`omitted`, `truncated`, `savedTokens`,
  `fullTokens`), the active handoff summarized like the brief, and selected active observations with
  their category, `topicKey`, scope and content. Candidates are the active state with
  project-over-global shadowing, supersede-chain heads and optional `--as-of` reconstruction;
  without a query they rank deterministically by importance, recency and scope with an ascending-id
  tie-break. Entries are included while they fit, the first overflow is cut at a word boundary and
  marked `[truncated]`, and the complete output never exceeds the token budget. `--json` emits
  `{ budget, usedTokens, entries: [{ id, topicKey, category, scope, text, tokens }], truncated,
  omitted }` where `usedTokens = ceil(markdown.length / 4)` — coherent with the Markdown header —
  and `--stats` adds the savings fields. `--project-only` excludes global entries, and `--as-of`
  follows the same temporal and scope-precedence rules as the session brief. The MCP server adds
  `muninn_kernel` (optional `budget` and `asOf`, returned as Markdown directly); the shared agent
  rules now cover all fifteen tools. No new dependencies.
- **Ghost entity maintenance.** `muninn memory entity prune [--unknown] [--dry-run] [--json]` removes
  entities whose `file_path` is `unknown`, empty or NULL and that have no counterpart in the indexed
  code graph (`code_symbols.qualified_name` or `code_files.path`), atomically deleting their
  `observation_entities` and `entity_dependencies` links. It is idempotent, `--dry-run` lists the
  candidates without writing anything, and `--json` reports `matched`, `deleted`,
  `observationLinksDeleted`, `dependencyLinksDeleted` and each entity's id/identifier/type/file_path
  and link counts. Entities with a concrete `file_path` and placeholder-path entities whose identifier
  exists in the indexed graph are preserved. `muninn memory entity list [--orphans] [--json]` inspects
  all project entities or only ghost candidates. `muninn doctor` reports ghost entities as
  `ghost_entity` issues with their identifiers/ids (`ghosts` in `--json`, one warning per ghost, and a
  `Ghost entities` text section) plus the `muninn memory entity prune` hint; ghosts are warnings with
  exit code 0, like configuration and graph warnings, because they are removable derived-link clutter
  rather than broken supersession chains (which keep exit 1).
- **`muninn memory save --symbols`.** CLI saves accept `--symbols` as a comma-separated list or a
  JSON array/object and use the same strict symbol validation as MCP/library saves.

### Fixed

- **Tuned observation BM25 length normalization (`b=0.25`, `k1=2.0`).** SQLite FTS5's built-in
  `bm25()` hardcodes `k1=1.2` and `b=0.75` and exposes no SQL parameters. A dependency-free
  `fts5vocab`-backed scorer now applies `b=0.25`, `k1=2.0` to observation search (handoffs keep the
  built-in function), with cache invalidation on writes. LongMemEval-S (500 questions,
  per-question `k=5`, 1024 tokens, reused ingest) sweep at `k1=1.2`: `b=0.0` recall 0.974 / MRR
  0.9058 / coverage 0.7053, `b=0.25` 0.970 / 0.9003 / 0.7103, `b=0.5` 0.968 / 0.9009 / 0.7056,
  baseline `b=0.75` 0.964 / 0.8956 / 0.7001, `b=1.0` 0.960 / 0.8932 / 0.6983; with `k1=2.0` the
  selected `b=0.25` variant reaches recall@5 0.974, MRR@5 0.9064 and answer-term coverage 0.7055
  (tokens mean 1004.8, max 1022, within 1024). No new dependencies.
- **Normalized search query terms and capped query plans at 12 terms.** `extractSearchTerms` now
  lowercases terms, strips diacritics, normalizes edge and word-splitting punctuation/symbols while
  preserving emails, URLs, hashtags, paths, contractions and underscore/hyphen identifiers, drops
  empty or one-character terms, deduplicates, and caps the plan at 12 terms (keeping informative
  trailing terms in appearance order for long queries); the existing 8-term fallback/entity/handoff
  slices are aligned to the same 12-term cap. Queries with attached punctuation improve (e.g.
  `with?` matches `with`); simple queries keep identical results. LongMemEval-S (500 questions,
  per-question `k=5`, 1024 tokens) measured recall@5 0.964 (unchanged), MRR@5 0.8956 (from 0.8941)
  and answer-term coverage 0.7001 (from 0.6833), with tokens within budget. No new dependencies.
- **Multi-window sentence packing for `--max-tokens`.** Budgeted evidence selection now splits
  paragraphs/messages into sentences with safe separators (abbreviations, acronyms, decimals,
  URLs/emails/domains, nested fences), ranks candidate sentences by IDF-weighted query-term density
  plus presence of rare non-query terms, and fills each result allocation with disjoint contiguous
  sentence windows joined by ` … ` while respecting role prefixes, the 24-character partial minimum,
  the single trailing `[truncated]` marker, and UTF-8 byte-aware `ceil(bytes/4)` budgets. Window
  seeds are restricted to query-matched sentences whenever any exist (falling back to a
  query-bearing partial excerpt rather than unrelated text).
  LongMemEval-S (500 questions, per-question `k=5`) measured answer-term coverage improving from
  0.643 to 0.683 at 1024 tokens (0.731 to 0.762 at 2048) with recall@5 0.964, MRR@5 0.8941 and
  tokens within budget. No new dependencies.
- **Reverted sentence-level evidence packing (`--max-tokens`).** Reverts #24 to the fair-share
  chunk-based evidence selection after LongMemEval-S (500 questions, per-question `k=5`) measured
  answer-term coverage falling from 0.643 to 0.463 at 1024 tokens (0.731 to 0.590 at 2048, 0.528 to
  0.330 at 512) while recall@5 (0.964) and MRR@5 (0.894) were unchanged. No new dependencies.
- **Fair-share `--max-tokens` evidence allocation.** `memory search --max-tokens` (and
  `muninn_search` `maxTokens`/`max_tokens`) no longer lets the first result consume the whole cap:
  each of the `k` results reserves a minimum quota (default 7 estimated tokens; optional
  `minTokensPerResult` and `k` in the library), the remainder is distributed proportionally to
  rank/score and query-term presence in chunks, and every kept result retains its highest-scoring
  chunk. Tight budgets degrade gracefully by returning only results with non-empty evidence within
  the `<= N` estimated-token cap (`truncated` and `[truncated]` contracts unchanged; searches without
  the flag are unchanged). The memory-retrieval harness now reports the unbudgeted ranking reference
  (`ranking.recallAtK`, MRR, precision, evidence/answer coverage, returned results and injected
  tokens) separately from the budgeted-evidence metrics, adds `returnedResults` per question and
  aggregate, and renders a ranking-vs-budgeted comparison when `--max-tokens` is set.
  No new dependencies.
- **Bare symbol strings could silently create ghost entities.** Saving an observation with bare names
  such as `["registerPwa","isProductionBuild"]` (MCP `muninn_save`, library `saveObservation` and
  `linkSymbol`) used to store `module` entities with `file_path='unknown'` and link them to the
  observation; linking the real symbols afterward left the ghosts behind and `index --full` never
  removed them. Symbols are now resolved and validated before the write transaction:
  `{ name, filePath, type }` objects, `file::name` strings (`src/pwa.js::registerPwa`) and file paths
  remain valid; a bare name (or object without `filePath`) is accepted only when it resolves to
  exactly one indexed symbol in the code graph (same lookup as `muninn graph`, falling back to one
  concrete stored entity) and is stored with its canonical `qualified_name`, `file_path` and mapped
  type. Ambiguous or unknown names fail clearly listing the accepted forms (`{ name, filePath, type }`
  or `file::name`), writing neither the observation nor any entity/link (CLI exit 1, MCP
  `isError: true`). Malformed `::` and placeholder `filePath` values are rejected; `normalizeSymbol`
  remains the pure parser and storage paths use `resolveSymbolForStorage`. `src/agent-rules.ts` now
  instructs agents to pass `symbols` as objects or `file::name`. No new dependencies.

### Upgrading existing projects

1. **Update the package.** Install the release globally with
   `npm install -g @dahch/muninn@0.8.0`, or update the `@dahch/muninn` dependency in a
   project-local install.
2. **Let schema v9 migrate automatically.** The first writable open migrates an existing project
   database to v9; `muninn doctor` also migrates an existing older file before inspecting it and
   never creates a database. The idempotent migration adds `observations.importance` (default 3)
   and `observations.expires_at` (NULL) while preserving existing rows, links, indexes, triggers
   and FTS data. No manual migration step is required.
3. **No graph re-index is required.** `INDEXER_VERSION` stays at 5, so existing code graphs remain
   fresh. Refresh on demand with `muninn index --project .` if you want to update a project anyway.
4. **Optional: refresh agent rules.** Run
   `muninn setup --components rules --agent <id> --project .` to pick up the updated rules covering
   save metadata (`importance`, `expiresAt`), conflict inspection and expiry, then restart the MCP
   client so it reloads the `initialize` instructions.

## [0.7.0] - 2026-12-21

Muninn 0.7.0 (2026-12-21) makes project memory a queryable, auditable record. Version chains can be inspected and rolled back append-only (`diff`, `revert`), project scope explicitly overrides global scope with a `promote` path, closed handoffs survive and are full-text searchable, search ranking is deterministic and explainable (BM25 + exact topic key + recency), and `--as-of` reconstructs what was believed at any date. `doctor` now audits chain integrity and the code graph resolves more JS/TS call shapes plus Swift/Kotlin functions. No new dependencies.

### Added

- **Explainable search ranking and as-of memory.** `muninn memory search` and `muninn_search` now
  rank by an explainable deterministic score: normalized FTS5 BM25 plus a topic-key exact/segment
  boost, an exponential recency boost on the active entry's `updated_at` (half-life configurable
  with `--recency-half-life <days>`, default 90, or `recencyHalfLifeDays`/`recency_half_life_days`
  over MCP; clock injectable as `now` for tests), and the existing entity-link bonus. All weights
  and defaults are exported and documented in `src/service/search-ranking.ts`; ties break by score
  then ascending observation id. Results add `score`; `--explain` (CLI) or `explain: true` (MCP)
  adds `bm25`, `keyBoost`, `recencyFactor` and `score` in human and JSON/MCP output, keeping the
  default shape additive and active-only + scope precedence unchanged. `--as-of <YYYY-MM-DD|ISO>`
  (CLI) and `asOf`/`as_of` (MCP) reconstruct the active knowledge state at T — rows created at or
  before T that were still current at T, with project-over-global shadowing evaluated as it stood
  at T — for `memory search`, `memory brief`, `memory list` (including `--history`), and MCP
  `muninn_search`/`muninn_bootstrap`. Search recency is relative to T, future T matches now, invalid
  dates fail clearly, and `--json` carries `asOf` (plus top-level `asOf` for brief/history).
  Timestamp granularity remains seconds with `rowid` as the append-order tie-break (documented in
  DESIGN).
- **Scope precedence and memory promotion.** Valid scopes remain `project` and `global`, and chain
  identity stays `(key, category, scope)`. For the same `(topicKey, category)`, an active `project`
  entry now shadows the active `global` entry in effective views (`muninn memory search`,
  `muninn_search`, `muninn_context`, and the session brief): the shadowed global is hidden by
  default and shown only with `--all-scopes` (CLI) or `includeShadowed` (MCP), marked
  `shadowed by project` and carrying `shadowed: true` + `shadowedBy: <project id>` in JSON. Raw
  `muninn memory list` and `list --history` still show everything. The new
  `muninn memory promote <key> [--category <cat>] [--reason <text>] [--json]` copies the single
  active project entry to global scope with the same title, content and tags (the project entry is
  untouched), supersedes the active global entry when present, records `promoted-from: project:<id>`
  / `agent: muninn-promote` / `promote-reason:` provenance, and is an informative no-op when the
  active global already matches. Missing, duplicate or category-ambiguous entries fail clearly and
  ask for `--category`.
- **Memory diff, append-only revert and chain integrity.** `muninn memory diff <key>` resolves the
  chronological version chain for `(key, category, scope)` from `supersedes`/`superseded_by` and
  prints a readable unified diff (default: previous version vs latest) with `--from`/`--to`
  accepting `vN`, full ids or unique id prefixes; `--json` returns
  `{ key, category, scope, from, to, titleChanged, contentChanged, diff }` with an empty `diff` when
  nothing changed. `muninn memory revert <key> --to <id|vN>` is append-only: it creates a new active
  observation with the destination title, content, category, scope and tags, supersedes the single
  active entry, and fails clearly when the chain has zero or multiple active entries; reverting to
  the already-active version (or to content already active) is an informative no-op, so repeating a
  revert creates no duplicates. `--reason` is recorded visibly as a `revert-reason:` tag (and
  `muninn-revert` provenance) without altering the restored title or content. Human
  `muninn memory list --history <key>` output shows `agent:` / `tags:` when present, and human
  `muninn memory diff` prints `Revert reason: ...` when the destination version carries that tag.
  The read-only
  `muninn_diff` MCP tool exposes the same JSON contract (revert stays CLI/service-only). `muninn
  doctor` now checks every keyed `(key, category, scope)` chain for multiple active observations,
  dangling `supersedes`, cycles and inconsistent `superseded_by` links, lists the affected ids in
  text and JSON (`integrity`), and exits 1 when the chain is broken.
- **Handoff history and full-text search.** Closed and superseded handoffs no longer disappear when
  the active record retires: `muninn memory handoff list|history|search <query>|show <id>` and the
  `muninn_handoff` MCP actions `list|history|search|show` browse the project thread with BM25
  ranking from the existing `handoffs_fts` index (goal, state, open questions, next steps), with a
  prefix and substring fallback. Handoff records now include `superseded_by` so the chain remains
  traversable, snapshots preserve it, and `status` points to the most recent closed handoff when
  none is active. With no active handoff, the session brief renders `## Last handoff (closed)` with
  its goal, state, next steps and update time instead of dropping continuity entirely.
- **Code graph call edges cover JS/TS binding patterns.** Tier A extraction now records calls inside
  `const`/`let`/`var` initializers, local function aliases, callbacks passed as arguments,
  object-literal method bindings and passed objects, renamed namespace/object destructuring, and
  renamed or chained re-exports resolved to the original symbol across files. `INDEXER_VERSION`
  moves to 4 so existing graphs re-index once.
- **Swift/Kotlin Tier C extraction and receiver-aware resolution.** Heuristic extraction now indexes
  Swift `func` declarations with return types, `async`/`throws` and multiline signatures plus
  `struct` declarations, and Kotlin multiline and expression-bodied functions. Comments and strings
  are masked before collecting calls; name resolution is restricted to the same language and prefers
  an explicit receiver's class/type, with caller attribution by enclosing line range. `graph`/MCP
  symbol lookup now matches exactly, reports ambiguity, and suggests close names instead of
  silently resolving another symbol. `INDEXER_VERSION` moves to 5 so existing graphs re-index once.

### Changed

- **README evidence adds when not to use Muninn.** The evidence section now states explicitly that
  short tasks and conventions already documented in the README or docs do not benefit from memory
  recall, and records the measured trade-off of roughly 2.5–3× input tokens and 2–3× wall time.
- **Agent setup catalog pruned from 14 to 9 destinations.** The generic `mcpServers` + `AGENTS.md`
  duplicates `agy`, `kimi`, `pi`, `omp` and `mcode` were removed from `src/setup/registry.ts`; the
  catalog keeps `cursor`, `claude`, `opencode`, `devin`, `qwen`, `codex`, `commandcode`, `mimo` and
  `dsh` (dedicated rules, hook, TOML, OpenCode-format or manual integrations). Users of a removed
  agent can add the standard MCP entry manually as documented in the README's MCP section.

## [0.6.1] - 2026-12-21

Muninn 0.6.1 (2026-12-21) focuses on onboarding and honest expectations. `muninn setup --init`
initializes project memory and configures an agent in one idempotent command, with a read-only
`--dry-run` preview; the README now separates core scope from integrations and optional surfaces,
documents its honest limitations, and publishes early A/B evidence from an out-of-repo mini-service
experiment.

### Added

- **One-command onboarding with `muninn setup --init`.** The new boolean flag initializes the
  project memory (database, registry entry and `.muninn/project.json` marker) before writing MCP
  configuration or rules, reusing the same initialization path as `muninn memory init`. It is
  idempotent when memory already exists, respects `--home`, and `--dry-run` reports the intended
  initialization without writing the database or marker. Without `--init`, `muninn setup` behaves
  as before.

### Changed

- **README repositioned around scope, optional surfaces and limitations.** It now opens with a
  scope section separating core features from integrations and optional surfaces (`muninn check`,
  the TUI and the optional tree-sitter pack), adds an "Honest limitations" section (lexical search,
  heuristic edges, advisory rules, local-only storage), documents the 14-agent registry with
  per-agent rules and hooks support, and uses lowercase dot-namespaced topic keys in all examples.

### Evidence

- **Early A/B evidence of memory value.** An out-of-repo experiment
  (`/home/dahch/muninn-value-bench`, harness and JSON results unversioned) ran a small expense
  service with 3 tasks × 2 arms × 2 reps = 12 runs (Command Code 1.99.0, `deepseek-v4.1-flash`,
  pre-registered hidden tests, isolated `HOME`). `refunds` scored 12/12 with Muninn vs 0/12 without;
  `create-expense` 10/12 vs 4/12 (amount checks 8/8 vs 4/8); `daily-report` was inconclusive because
  the pre-registered test was ambiguous (auxiliary sign-normalized diagnostic 6/6 vs 0/6, not the
  score). All 6 treatment runs used MCP (7–10 calls, `muninn_bootstrap` + `muninn_handoff`) vs 0
  control runs, at roughly 2.5–3× input tokens and 2–3× wall time. The README adds the table, the
  caveats (N=2, one model, one mini-repo, author-written tests) and the limitation that a
  convention already in the README adds nothing.

## 0.6.0

Muninn 0.6.0 (2026-12-17) turns the graph and the memory into a versioned, inspectable record.
The code graph now understands Terraform/HCL, YAML (GitHub Actions, Kubernetes, Compose and generic),
Dockerfile/Containerfile and Makefile structures without new dependencies; observations are
append-only with explicit supersession; a derived timeline and an interactive TUI make the history
auditable; contract verification stops mistaking missing ambient types for code errors; and the agent
rules now describe all thirteen tools and refresh themselves when they drift.

### Added

- **Structural Tier C for configuration languages.** Terraform/HCL, YAML, Dockerfile/Containerfile
  and Makefile are now part of the code graph without new dependencies. Terraform resources, data
  sources, variables, outputs, modules and locals keep their `source` and reference edges; YAML is
  classified by content into GitHub Actions (workflow, jobs, relevant steps, `needs` and `uses`),
  Kubernetes (namespaced resources), Docker Compose (services and `depends_on`) or generic
  top-level fields; Docker build stages keep `COPY --from` links; Make targets keep their
  prerequisites and `include` directives. Every extracted edge stays labelled `heuristic`, and
  `INDEXER_VERSION` moves to 3 so existing graphs re-index once.
- **Append-only versioned memory.** Observations now form explicit version chains. Writing a second
  active entry for the same topic key (within the same category and project/scope) is rejected until
  the caller supplies `supersedes` (CLI `--supersedes <key>`, MCP `supersedes`). A supersession keeps
  the previous row intact as `superseded`, records `superseded_by` on it and `supersedes` on the new
  active row, and validates that the key has an active entry. `muninn memory save` and
  `muninn memory list` expose the write/read surface; default listings return only current entries
  and label them `(current)`, while `memory list --history <key>` renders the whole chain oldest
  first with both links. Schema v6 adds `observations.supersedes` and
  `idx_observations_topic_status`; existing rows keep their state and active entries stay current.
- **Derived timeline.** `muninn timeline` and `MemoryService.getTimeline` build a chronological feed
  from observations, handoffs and supersession links (`updated_at` + `superseded_by`), with
  `--type`, `--scope`, `--order`, `--limit` and `--json`. It creates no table and works on existing
  databases.
- **Interactive memory TUI.** `muninn tui` inspects current memory, one key's full history and the
  derived timeline in the terminal, with Memory, History, Timeline and Help screens, incremental
  search, category/scope filters, detail panels, create/supersede forms, contextual footers and a
  legend for the append-only model. The state model, reducer, frame renderer and color theme are
  pure and dependency-free; the runner owns raw mode, the alternate screen, SIGWINCH and guaranteed
  restoration on quit, Ctrl+C, exceptions and SIGTERM. Color degrades from truecolor to 256 to basic
  ANSI to no color (`NO_COLOR`, `TERM=dumb`, `--no-color`), and wide/CJK text keeps exact frame
  alignment. `--script`/`--keys` runs the real runner without a TTY, renders plain frames and exits
  0, which powers the spawned-process end-to-end tests.

### Fixed

- **Contract verification no longer turns missing ambient types into hundreds of code errors.**
  `muninn check` and `muninn_verify_contract` now select the nearest tsconfig that actually includes
  each target (test files prefer `tsconfig.test.json`/`tsconfig.spec.json`), accept an explicit
  `--tsconfig` / `configFile` / `tsconfig` override, and build the program from that config's roots
  plus the targets so ambient `.d.ts` declarations are present. Unresolved `compilerOptions.types`
  and a missing `node_modules` are consolidated into one actionable `environment: true` diagnostic
  (still `valid: false`) instead of repeating TS2593/TS2304/TS2688/TS2307 for every file. Real
  contract errors, including a genuine TS2307 with a healthy `node_modules`, remain errors. Results
  add a `summary` by code and cap returned diagnostics at 25 with a `truncated` flag; the CLI prints
  the summary and a `+N more` line instead of tens of kilobytes.
- **Agent rules now explain the whole Muninn workflow and refresh themselves.** The rules block
  installed by `muninn setup` and the MCP `initialize` instructions derive from one shared source
  (`src/agent-rules.ts`) instead of drifting lists. They cover all thirteen tools with when to use
  them, stable lowercase dot-namespaced `topicKey` conventions, project/global `scope`, provenance,
  explicit `supersedes`, append-only history with `includeSuperseded`, handoff, graph freshness,
  contract verification with `environment: true`, and the prohibition on editing SQLite/JSONL by hand.
  A managed block or dedicated file that no longer matches the current rules is reported as
  `outdated`; `--status` and `doctor` report it without writing, normal setup refreshes it in place,
  `--dry-run` touches nothing, and a second run is byte-for-byte `present`.

### Changed

- **A duplicate active topic key no longer succeeds silently.** Saving another entry with a key that
  already has an active row in the same category and project fails with an actionable error naming
  `--supersedes <key>` and `--history <key>`. Superseding a missing or already-superseded key also
  fails instead of being ignored. Existing databases with legacy duplicate active rows keep working
  and can retire them with one explicit supersession; every row remains in history.

### Upgrading existing projects

1. **Update the package.** Install the release globally:
   ```sh
   npm install -g @dahch/muninn@0.6.0
   ```
   For a project-local install, update the `@dahch/muninn` dependency instead.
2. **Let the schema migrate.** The first command that opens the project database migrates it to v6
   automatically. The migration is idempotent and preserves existing rows: active entries stay
   current, and legacy duplicate active keys keep working until you supersede them. Do not edit the
   SQLite file by hand. To inspect and optionally retire seeded duplicates:
   ```sh
   muninn memory dedup --dry-run --project .
   muninn memory dedup --project .
   ```
3. **Re-index the graph once.** `INDEXER_VERSION` is 3, so the next refresh performs one full
   re-index; trigger it explicitly with `muninn index --project .` (add `--full` to force every
   file). Terraform/HCL, YAML (GitHub Actions, Kubernetes, Compose and generic), Dockerfile/
   Containerfile and Makefile files now appear in the graph. The MCP server detects stale graphs
   automatically, and `muninn hook after-edit` does the same when that hook is installed.
4. **Refresh agent rules.** Check the selected agent, rewrite Muninn's rules, and restart the MCP
   client so it reloads the `initialize` instructions:
   ```sh
   muninn setup --components rules --agent cursor --project . --status
   muninn setup --components rules --agent cursor --project .
   muninn doctor --project .
   ```
   `--status` and `doctor` now report `outdated` when the installed block or dedicated file differs
   from the current rules; the normal setup run rewrites only Muninn's own content. Repeat in every
   project and commit the changed rules file when it is tracked (for example `AGENTS.md`,
   `.cursorrules`, `.claude/rules/muninn.md` or `.windsurf/rules/muninn.md`).
5. **Adopt versioned memory.** A second active write for the same key now requires an explicit
   replacement:
   ```sh
   muninn memory save --category convention --title "Prefer small modules" \
     --content "..." --key style.modules --supersedes style.modules
   ```
   In MCP, pass `supersedes: "<key>"`. Inspect the chain with
   `muninn memory list --history <key>`, `muninn timeline --project .`, or the interactive
   `muninn tui --project .` (the TUI needs a TTY; `--script` is for non-interactive rendering).
   MCP `muninn_search` and `muninn_context` accept `includeSuperseded: true`.
6. **Re-run contract checks.** `muninn check --project .` (optionally with file paths) selects the
   nearest tsconfig that includes each target, preferring `tsconfig.test.json` or
   `tsconfig.spec.json` for tests. Use `--tsconfig <path>` for an explicit override; MCP uses
   `configFile` or `tsconfig`. A diagnostic with `environment: true` means missing type definitions
   or `node_modules`: install the dependencies or point at the right tsconfig. Do not hide it with
   `@ts-ignore`; real contract errors still fail.

## 0.5.0

Muninn 0.5.0 (2026-11-27) is about **finding the memory you already have** and **trusting the graph you query**.
Search stopped being a strict keyword lookup, the code graph reports and refreshes its own freshness,
the fixed cost of a session dropped by roughly a quarter, and setup stopped writing anything the user
did not select.

Measured on a copy of a real project database (61 observations, 625 symbols, 11.5k edges): recall on
ten representative agent questions rose from 3/10 to 10/10, a default search page dropped from about
2,800 to 760 tokens (worst case 872), the advertised tool schemas from 16,472 to 9,989 characters, and
the brief from 8,011 truncated characters to 4,984 complete ones.

### Added

- **Tiered lexical search (ADR-29).** Every query runs as three tiers over the same FTS index: the
  historical conjunction, a prefix-expanded disjunction when that page is incomplete, and a trigram
  substring tier when both are empty. `match: "all"` keeps the strict conjunction. *Why:* FTS5
  `MATCH` is a conjunction, so questions such as "how do we keep the graph updated after edits"
  returned nothing and the agent fell back to re-reading the repository — exactly the cost Muninn
  exists to remove. The fallback rows are appended with monotonically worse ranks, so a weaker match
  never outranks a complete one.
- **Compact results and curated tool schemas (ADR-29).** `muninn_search` and `muninn_context` return
  identity, rank, a 90-character excerpt and at most five entity identifiers by default; `detail:
  "full"` returns whole bodies. The advertised schemas drop per-tool banners, alias prose and fields a
  model does not need to choose a call. *Why:* bodies average about 1.1k characters, so a ten-result
  page cost roughly 2.8k tokens of mostly unread text, and every session paid about 4.1k tokens for
  tool metadata before the first prompt. Validation still uses the full Zod schema, so no capability
  was removed.
- **Lexical index v2 (ADR-30).** Schema v5 rebuilds the memory index with `porter unicode61
  remove_diacritics 2`, adds a trigram recovery table, and indexes camelCase/snake_case subwords for
  symbols, so `contract` reaches `verifyTypeScriptContracts`. *Why:* `verifying` never matched
  `verify`, `sesion` never matched `sesión`, and a camelCase identifier was a single opaque token.
- **Reported freshness with automatic refresh (ADR-31).** A `code_index_roots` fingerprint, `git
  status` probing and a per-file stat fallback feed a STALE line in the session brief, a `freshness`
  field in `muninn_project status`, warnings in `muninn doctor`, and a debounced, bounded incremental
  refresh before graph-reading MCP tools (`MUNINN_AUTO_INDEX=0` disables it). *Why:* the graph is
  derived state; in the measured project it was five days old with 9 of 62 files changed, so every
  graph answer described a different commit.
- **`muninn hook after-edit` (ADR-31).** Any agent that can run a command after edits can refresh the
  graph. It is a no-op in a project without a Muninn database and is installed in Claude Code's
  `Stop` event, once per turn. *Why:* rules files are advisory and most agents expose no hook; one
  process per turn is cheap, a process per edit is not.
- **Catalog-driven activation (ADR-32).** Catalog entries declare a rules strategy (`dedicated`,
  `marked-block`, `none`) and, where the agent exposes one, a hook installer descriptor. Claude's
  rules move to a dedicated `.claude/rules/muninn.md`; `muninn hooks install` takes `--agent` and
  `--scope user|project`; `muninn doctor` derives rules and hook probes from the catalog. *Why:*
  ADR-26 states that no agent is privileged, yet the implementation appended to the shared
  `CLAUDE.md` and hardcoded `~/.claude/settings.json`, while Devin already received a dedicated file.
  Claude now gets its best supported configuration without being special-cased in code.
- **`muninn memory dedup`.** Supersedes a `muninn-seed` extract that shares its title with a session
  record, and any observations with identical title and body. It never deletes rows. *Why:* 14 active
  title groups were duplicated (seed extract versus session record), crowding search results and the
  brief.
- **Summary-first session brief (ADR-33).** The brief keeps the handoff, a bounded gist per decision
  (ten by default, with a count of the omitted ones), a few recent activities and the graph freshness
  line. `detail: "full"` renders everything, and `budgetChars: "all"` implies it. *Why:* the brief
  spent its entire 8,000-character budget on full bodies and was still truncated.
- **`muninn setup --components mcp,rules,portable|all` (ADR-34).** Select what is installed; an empty
  or unknown selection is a usage error, and hooks remain a separate opt-in command. *Why:* setup
  wrote the portable file and the rules alongside the MCP entry, so the only choices were "everything"
  or `--no-*`, and the cost was invisible.
- **A complete session brief on request (ADR-28).** `budgetChars: "all"` (MCP `all: true`, CLI and hook
  `--all`) lifts the 20,000-character ceiling and the per-section row limits, then ends with a
  deterministic footer reporting the size and each section's row count. *Why:* the previous
  truncation advice ("increase budgetChars") was impossible to follow at the ceiling that printed it.

### Changed

- `muninn_search` is smart by default; the strict conjunction is `match: "all"`.
- Search and context return compact records by default; `detail: "full"` preserves the previous shape.
- The session brief is summary-first; complete rendering is opt-in and implied by `"all"`.
- Setup writes only the selected components; the default remains the full set, now visible.
- Repository artifacts are written in English, and the rule is recorded in `AGENTS.md` and the
  contributing guide (documentation only, no runtime effect).

### Fixed

- **`SQLITE_CORRUPT_VTAB` while migrating to schema v5.** Backfilling `code_symbols.search_tokens`
  with the old FTS triggers active emitted `delete` commands with `NULL` values against an index being
  replaced. The migration now drops the triggers and the index, backfills, and only then recreates the
  table and triggers and rebuilds.
- **A just-indexed graph could report itself stale.** `git status` is dirty in any normal session, so
  counting dirty entries marked a fresh index stale. Dirty paths are now compared against their stored
  mtime/ctime/size fingerprints; an unindexed dirty path is a new file, and a moved HEAD triggers a
  scan instead of being stale by itself.
- **Reindexing missed mtime-preserving rewrites and indexer upgrades.** The incremental check used
  mtime and size only, `content_hash` was computed but never compared, and `INDEXER_VERSION` was
  written but never read. It now requires a matching version and compares hashes, refreshing only the
  fingerprint when the bytes are identical.
- **A failed FTS query could be masked by the fallback tiers.** Tier fallback now stops when the
  primary query errors, instead of silently substituting a weaker answer.
- **Symbol search could not reach subwords.** `verifyTypeScriptContracts` was one token; the indexer
  now writes camelCase/snake_case subwords and search tries a conjunction first with a prefix-`OR`
  fallback.
- **The brief's truncation marker gave unreachable advice** (ADR-28); it now names `"all"`, `paths`
  and `muninn_explore`, and reports rendered versus total characters.

### Upgrading

1. Install 0.5.0 and restart any agent that holds a Muninn MCP server process; the running process
   keeps the old tool schemas in memory.
2. Run `muninn index --project <root>` once per project. The first writable open migrates the database
   to schema v5 and the index refresh follows. `muninn memory brief` and `muninn doctor` are read-only,
   so they keep reporting the old indexer version until then.
3. Optional: `muninn memory dedup --dry-run`, then `muninn memory dedup`.
4. Claude Code only: `muninn setup --agent claude --components rules --project <root>` writes
   `.claude/rules/muninn.md`. Remove the old `<!-- muninn:rules:start -->` …
   `<!-- muninn:rules:end -->` block from `CLAUDE.md` so the rules are not duplicated.
   `muninn hooks install --agent claude --scope user|project` adds the new `Stop`/after-edit hook.
5. Verify with `muninn doctor --json`: `graphFreshness.fresh` must be `true`, and rules and hooks are
   reported per agent.

The schema v5 migration rebuilds the FTS tables and adds the trigram index, so a database grows by
roughly the size of its observation text, once per project.

## 0.4.1

### Added

- **Five-minute adoption path.** The README now opens with a Quick Start that goes from
  `muninn memory init` to a second session reading the first session's handoff, using a concrete
  "remember an architecture decision between sessions" scenario. It ships with
  `docs/media/muninn-demo.gif`, a terminal recording generated from real CLI output by
  `docs/media/render_demo.py`, so it can be regenerated whenever user-facing output changes.

### Changed

- **The README leads with the differentiator**: local, deterministic memory and a code graph over
  one SQLite file — no embeddings, no network, no server.
- **Extraction fidelity is now documented.** A per-tier table and a practical "in practice"
  section explain what the heuristic fallback extracts in Python, Rust, Go and other languages
  (declaration-line spans, name-only call resolution, no Python docstrings), when to install the
  optional tree-sitter pack, and why every edge keeps its `heuristic` confidence. `DESIGN.md`
  records the implementation contract behind that table.
- **CLI summaries use grammatical counts** (`1 file, 1 symbol, 1 edge` instead of
  `1 file(s), 1 symbols, 1 edges`) across `index`, `memory index`, `seed` and `end-session`.
  A shared `src/util/plural.ts` helper keeps them consistent.

## 0.4.0

### Added

- **Portable project identity.** `.muninn/project.json` carries a stable uid; resolution falls back
  to the Git remote and then the resolved path. `muninn project resolve|list|register|rename|forget`
  manage it. Linked worktrees unify on the Git common root, and a `--project` subdirectory is
  normalised to the real project root.
- **Portable storage.** Memory now lives in `$MUNINN_HOME/projects/<uid>/memory.db` (default
  `~/.muninn`), one file per project for Git and non-Git projects alike, plus a per-project
  `memories.jsonl` snapshot. `MUNINN_LEGACY_STORAGE=1` restores the old layout.
- **Non-destructive migration.** `muninn migrate [--from <db>] [--scan <dir>] [--dry-run]` moves
  legacy `.huginn` databases into portable storage, remapping entities and links, idempotently and
  without modifying the legacy files.
- **Session handoffs.** A structured "where we left off" record (goal, state, files touched, next
  steps, open questions, blockers, linked decisions), one active per project, superseding the
  previous one. `muninn_handoff`, `muninn memory handoff` and `muninn end-session` write it, and
  it renders first in every session brief.
- **Deterministic seeding.** `muninn seed` extracts the README overview, build/test commands, a
  language and directory map, agent conventions and every ADR into observations with stable ids, so
  re-running refreshes them instead of duplicating them.
- **Code graph.** New schema (`code_files`, `code_symbols`, `code_edges`, `code_index_state`, FTS
  indexes) with line spans, signatures, docs, visibility, kinds and edge confidence. Incremental,
  content-addressed indexing over Git's file list (or a `.gitignore`-aware walker), with deleted
  files and dangling edges pruned.
- **Multi-language extraction.** TypeScript/JavaScript use the Compiler API; every other supported
  language gets a deterministic heuristic scan (imports, symbols, call sites).
- **Graph tools.** `muninn_explore` (bounded source + callers + callees + related decisions),
  `muninn_graph` (node, callers, callees, impact, implementations, imports, cycles, tests, files),
  `muninn_code_search`, `muninn index` and `muninn graph` in the CLI.
- **Activation.** The MCP `initialize` response now carries project-aware instructions, and
  `muninn_project` can switch the active project when the working directory is not the project.
- **`muninn doctor`.** Read-only diagnosis of the resolved project, memory, graph and every known
  agent configuration, flagging missing, legacy (`huginn`), pinned and malformed entries.
- Observation provenance: `agent`, `session_id`, `scope`, `tags` and `files`.

- **Global memory.** scope "global" observations live in a cross-project store, appear in every
  project brief under "Global preferences", and can be queried with includeGlobal.
- **Repository snapshots.** muninn snapshot / muninn restore move memory between machines through a
  deterministic .muninn/memory.jsonl, merging by observation id. Provenance travels too.
- **Agent hooks.** muninn hook session-start prints the brief and muninn hook session-end writes the
  handoff from git state, for agents that hook commands instead of MCP instructions.
- **Watch mode.** muninn index --watch re-indexes changed files after a debounced quiet window.
- **Better heuristic resolution.** Python relative/absolute imports resolve to files, calls are
  attributed to their enclosing symbol, and module entry files (__init__, index, mod, main) are
  tried per ecosystem.

- **Claude Code hooks installer.** muninn hooks install merges session-start and session-end
  commands into ~/.claude/settings.json, preserving unrelated settings and hook entries, idempotently
  and with dry-run/status/uninstall. muninn doctor reports the hook state too.

- **Optional tree-sitter Tier B.** When `web-tree-sitter` and `@vscode/tree-sitter-wasm` are
  installed (optional dependencies), Python, Go, Rust, Java, C/C++, C#, Ruby, PHP and Bash are parsed
  from a real AST with line spans and member qualification, resolving calls within a file and imports
  to files. Without the pack, or with `MUNINN_TREESITTER=0` / `--no-treesitter`, the heuristic engine
  runs exactly as before. The indexer is now asynchronous and reports how many files used Tier B.
- **DSH Desktop catalog entry.** The setup catalog now lists dsh as a manual destination: setup
  prints the dsh-mcp plugin steps instead of writing a config that DSH does not have, and doctor
  detects whether the plugin is installed and recommends it.

- **DSH session-aware project resolution.** With MUNINN_SESSION_AUTODETECT=dsh (set in the DSH
  MCP declaration's env), the server follows the newest DSH session working directory and binds to
  it when it is a project. When the session folder is a workspace with several repositories,
  muninn_bootstrap lists the candidates and muninn_project use switches without editing config.

### Fixed

- `muninn_bootstrap` now follows the project pinned with `muninn_project { action: "use" }`. In a DSH
  workspace it previously fell back to the server process's cwd (the DSH profile directory), so a
  session that followed the guidance and pinned a project received an empty brief for the wrong
  root.

- **Tolerant MCP argument types.** Numeric and boolean tool arguments serialized as strings (for
  example budgetChars="12000" or limit="5", a pattern produced by some agent clients) are coerced
  before Zod validation instead of failing the call.
- **DSH doctor detection.** muninn doctor recognises native @deepseek-ai/dsh-mcp-client declarations
  in cordis.patch.yml (in addition to the dsh-mcp plugin) and reports the declared server names.

### Changed

- `muninn memory init` writes the committed project marker (disable with `--no-marker`).
- The default JSONL snapshot moved from `<project>/.huginn/memories.jsonl` to the portable store.
- The injected rules block now asks for a handoff before finishing and for the graph tools instead
  of re-reading the repository.
- `schema.sql` is at version 4 and migrations are tracked with `PRAGMA user_version`.


## 0.2.1

### Changed

- The injected rules now ask for a **write**, not only for reads. They told an agent to bootstrap,
  search, inspect and verify — every one of those reads — so a session that settled a convention or a
  tradeoff left nothing behind, and memory only grew through Huginn's cycle. `muninn_save` is now part
  of the block, with the `topicKey` advice that makes a later decision supersede the earlier one
  instead of contradicting it. The new rule ships in `MUNINN_RULES_BLOCK`, so every rules destination
  written by `muninn setup` carries it, and the setup tests assert both `muninn_save` and `topicKey`
  are present.

## 0.2.0

### Added

- Decision supersession: `saveObservation` accepts `supersedesTopicKey`, atomically marking the
  same project's active decisions with the matching topic key as `superseded` and recording the
  replacement ID. New databases include `observations.status` and `observations.superseded_by`,
  and existing databases are migrated idempotently on open.
- Lifecycle-aware retrieval: `search` and `getContext` accept `includeSuperseded` (default
  `false`) and expose `status` / `superseded_by` in their results.
- MCP compatibility: `muninn_save` accepts `supersedesTopicKey` / `supersedes_topic_key`, and
  `muninn_search` / `muninn_context` accept `includeSuperseded` / `include_superseded`.
- Read-only session bootstrap: `MemoryService.getSessionBrief` and the standalone
  `readSessionBrief` render a deterministic, budgeted Markdown brief with project identity, active
  decisions grouped by topic key, unkeyed decisions, recent activity with superseded labels,
  path-selected indexed symbols, counts, and explanatory notes. It opens only existing databases
  read-only (with the same symlink/containment screen as the write path) and fails open with
  unavailable counts when memory is missing, inaccessible, corrupt, or uninitialized.
- MCP `muninn_bootstrap` and CLI `muninn memory brief [--paths a,b] [--budget <n>]`, both returning
  the same renderer output. Bootstrap accepts up to 20 in-project paths and budgets from 1 to 20,000
  characters (default 8,000); default MCP servers defer writable database initialization until a
  non-bootstrap tool is used.
- Graph-aware recovery: `MemoryService.neighbors(identifier, { depth?, limit? })` traverses stored
  `entity_dependencies` edges in both directions, grouped by relation and direction with
  deterministic ordering, cycle protection, and entity deduplication. Depth defaults to 1 and is
  clamped to 2; the neighbor limit defaults to 20 and is clamped to 50.
- Session briefs expand deduplicated related symbols by default within the existing Markdown budget
  (`expandGraph` / `expand_graph` can disable it), and `muninn_inspect_symbol` now adds a bounded
  depth-1 neighbor traversal while retaining its existing inspection data. No new MCP tool, schema
  element, inferred relationship, or dependency was added.
- Portable agent setup: `muninn setup` installs or merges a `muninn mcp run` entry under
  `mcpServers.muninn` in `{home}/.muninn/mcp.json`, with `--home`, `--force`, `--dry-run`, `--status`,
  and `--portable`. It preserves unrelated JSON, never modifies `{home}/.huginn/mcp.json`, is
  byte-for-byte idempotent for a correct entry, and reports `absent` / `registered` / `legacy` /
  `conflict` / `malformed` states. Writes use exclusive temporary files, atomic rename, mode `0o600`
  for new files, `0o700` for new directories, and refuse final-component symlinks.
- Agent catalog and JSON setup: `muninn setup --list` prints the 13 reference destinations with their
  formats, MCP paths, and rules paths without touching the filesystem. `--agent <id|all|id,id>` selects
  destinations (unknown IDs report the valid list and exit 1), `--project` supplies the project root,
  and the portable destination is included by default unless `--no-portable` suppresses it. Standard
  `mcpServers` and OpenCode `mcp` targets are merged structurally, preserve unrelated configuration,
  pin `--project` only when the config file is inside the selected project, and report per-file
  `absent` / `registered` / `legacy` / `conflict` / `malformed` states plus `written` / `present` /
  `skipped` / `failed` outcomes. Path resolution expands `{project}`, `{home}`, and
  `{opencodeConfigDir}` and honors `MUNINN_AGENT_<ID>_MCP_PATH` (with the equivalent
  `HUGINN_AGENT_<ID>_MCP_PATH` fallback).
- Codex TOML setup: `muninn setup --agent codex` creates or structurally merges
  `[mcp_servers.muninn]` in `{home}/.codex/config.toml`, preserving unrelated tables, keys, comments,
  and formatting where feasible. The writer uses the same path safety, conflict rules, `--project`
  containment, permissions (`0o600`/`0o700`), exclusive temporary files, atomic rename, symlink refusal,
  and byte-for-byte idempotency as JSON destinations. Malformed TOML is reported with its path and
  cause, leaves the original untouched, and `--status` continues aggregating all applicable destination
  errors before exiting 1. Duplicate table definitions, including repeated `[mcp_servers.muninn]`
  headers and dotted `mcp_servers.muninn` keys combined with an explicit header, are rejected as
  malformed without modifying the file. Forced replacement may discard comments and formatting inside
  the replaced Muninn region.
- Marked agent rules: `muninn setup --agent <ids>` installs a
  `<!-- muninn:rules:start -->` / `<!-- muninn:rules:end -->` block recommending `muninn_bootstrap`,
  `muninn_search`, `muninn_inspect_symbol`, and `muninn_verify_contract`. Blocks are appended or replaced
  idempotently, surrounding human-authored content is preserved, missing files are created only for a
  real write, and selected agents that share a rules file receive one deduplicated block. `--no-rules`
  suppresses rules, and setup without `--agent` never reads or writes a rules file. A complete legacy
  `huginn:muninn-rules` block is reported as `stale`, left untouched without `--force`, and replaced
  while preserving surrounding content with `--force`; ambiguous or duplicate markers fail closed.
  Rules paths use the same containment/symlink checks and atomic writes as MCP configuration, and rules
  outcomes are reported separately with the shared file and its agents. Status reports `absent`,
  `present`, or `stale` without writing. A selected agent binary missing from `PATH` now produces a
  nonfatal `not installed` warning without changing the exit code.

## 0.1.0

The first release of Muninn as its own package: the memory engine extracted from
[huginn](https://github.com/dahch/huginn), so the orchestrator consumes it in-process instead of carrying
the source.

```sh
npm install @dahch/muninn     # Node >= 20, MIT
```

### What it does

Local-first memory for coding agents, backed by SQLite + FTS5: project-scoped entities and
observations, BM25 search over them, a symbol and dependency index built from the TypeScript AST, and
an MCP server so any agent can read and write that memory without leaving its own protocol.

### Included

- **Storage** (`src/db/`): one database per project at `<git-root>/.huginn/muninn.db` (or
  `~/.huginn/muninn.db` outside a repository), WAL with `foreign_keys`, `busy_timeout` and
  `recursive_triggers`, the schema shipped as `schema.sql`, and the path screens that stop a symlinked
  `.huginn/` from redirecting writes out of the project.
- **MemoryService** (`src/service/`): entities, observations, categories, relations, symbol
  inspection, and portable JSONL export/import (`memory sync`).
- **MCP server** (`src/mcp/`): stdio JSON-RPC 2.0 behind a bounded transport, a declarative tool
  registry and zod validation on every input.
- **Contract verifier** (`src/contracts/`): TypeScript compiler-API verification with caret snippets
  and a markdown gate report.
- **AST indexer** (`src/indexer/`): symbol taxonomy and dependency extraction over a `ts.Program`,
  batched so a big repository never blocks the caller.

### CLI

```sh
muninn memory init [--db <path>] [--project <path>]
muninn memory search <query> [--category <cat>] [--limit <n>] [--project <path>]
muninn memory sync [--import] [--file <path>] [--project <path>]
muninn memory index [files...] [--project <path>] [--db <path>]
muninn check [files...] [--project <path>]
muninn mcp run [--db <path>] [--project <path>]
```

### Programmatic use

The package exports the service, the database layer, the indexer, the MCP server and the contract
verifier as subpaths, so a consumer can take the pieces it needs:

```ts
import { MemoryService } from "@dahch/muninn";
```

### Notes

- The data location is **shared with huginn** on purpose: both processes read and write the same
  database for a project.
- `better-sqlite3` ships prebuilt binaries for the supported platforms; a source build needs a
  toolchain.
- The design — schema, service core, MCP server, CLI, verifier, indexer — is in `DESIGN.md`.
