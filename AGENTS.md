# AGENTS.md

## OpenCode agents

This repository does **not** define any OpenCode agents. There is no `.opencode/agents/`
directory and no agent configuration files.

| Agent | Mode | Purpose | Permissions | When to invoke |
|---|---|---|---|---|
| — | — | No agents are defined in this repository. | — | — |

If an agent is added under `.opencode/agents/`, document its name, mode, purpose, permission
scope (which tools/paths it may use and why), and an example invocation here.

## Working in this repository

### Setup and verification

```sh
npm ci
npm run build
npm test
npm run typecheck
```

The suite is Vitest-based and integration-heavy: tests create real SQLite databases, temporary Git
repositories, and a real MCP client over an in-memory transport. A single test may take more than the
Vitest default; the repository config sets a 20-second timeout.

`npm run dev` runs the CLI from source with Bun. The published package supports Node.js 20+ and Bun.

### Architecture map

- `src/db/` — SQLite connection, schema.sql, `user_version` migrations, project records.
- `src/project/` — portable identity: marker, registry, Git worktrees, storage paths, and DSH
  session workspace resolution (`session.ts`).
- `src/graph/` — code graph: discovery, Tier A/B/C extraction (`extractor.ts`, `treesitter.ts`),
  incremental indexing, bounded queries and `explore` assembly.
- `src/service/` — `MemoryService`: storage, retrieval, session brief, handoffs, graph neighbors, and
  the query planner (`search-plan.ts`) behind tiered search.
- `src/indexer/` — legacy TypeScript/JavaScript AST extraction kept for compatibility.
- `src/mcp/` — MCP server, tool registry, Zod schemas, argument normalization, bounded stdio,
  compact result/schema projections (`compact.ts`, `schema-compact.ts`) and the debounced graph
  auto-index.
- `src/tui/` — interactive terminal UI: pure state/view models (`model.ts`), pure reducer
  (`reducer.ts`), exact-width frame renderer (`render.ts`, `text.ts`), color degradation
  (`theme.ts`) and the IO runner (`app.ts`, alt-screen, raw mode, SIGWINCH and `--script`).
- `src/commands/` — CLI handlers for memory, timeline, TUI, MCP, contract verification, setup, seed,
  index/graph, project identity, migrate, handoff/end-session, doctor, snapshot/restore and hooks.
- `src/setup/` — agent catalog and path resolution (`registry.ts`), JSON `mcpServers` / OpenCode `mcp`
  target merging (`json-target.ts`), dependency-free Codex TOML merge/diagnostics (`toml-target.ts`),
  the portable MCP configuration installer/diagnostic (`portable.ts`), and the marked agent rules
  writer/diagnostic (`rules-target.ts`), including legacy Huginn-block detection and replacement.
- `src/contracts/` — in-process TypeScript contract verification.
- `src/util/` — terminal sanitization, path safety and grammatical count labels (`plural.ts`).

Read [`DESIGN.md`](./DESIGN.md) before changing the storage schema, service transactions, MCP tool
contract, indexer, or setup writer. Read [`SPEC.md`](./SPEC.md) for product behavior and [`plan.md`](./plan.md)
for the staged setup scope.

### Invariants

- `src/db/schema.sql` and the `SCHEMA_SQL` fallback in `src/db/client.ts` must stay in sync
  byte-for-byte (the test compares them).
- Database migrations must be idempotent, tracked with `PRAGMA user_version`, and preserve existing
  rows, indexes, FTS triggers, and data.
- Portable storage lives under `MUNINN_HOME`; never reintroduce a default database path inside the
  repository. `.muninn/project.json` is the committed identity and must be written atomically.
- The code graph is derived state: index incrementally by content hash, prune deleted files and
  dangling edges, and label every edge with `confidence` and `resolution`.
- Observation creation and decision supersession happen in one SQLite transaction.
- Default `search` and `getContext` exclude superseded observations; `includeSuperseded` opts in.
- Session bootstrap uses `getReadOnlyDatabase` / `readSessionBrief`: it must not create directories or
  files, run schema DDL/migrations, or insert a project row, and must fail open with a note.
- Graph recovery traverses only stored `entity_dependencies` edges. Keep the default depth at 1, clamp
  depth to 2 and the neighbor limit to 50, deduplicate entities, and use the same traversal for briefs
  and symbol inspection; never infer edges from names or paths.
- Every MCP input is validated with Zod after `normalizeArgs`; keep camelCase and snake_case aliases
  consistent.
- Protected database and JSONL paths go through `assertDocPath`; do not bypass symlink or containment
  checks.
- Setup configuration, target, and legacy paths go through `checkDocPath`; the legacy file is
  read-only, a final symlink is refused, writes are atomic with exclusive temporary files, and
  `--status`/`--dry-run` must not create or modify anything.
- Setup preserves unrelated JSON data and `mcpServers` / `mcp` siblings as well as unrelated TOML
  tables and keys, and leaves a conflicting or legacy `muninn` entry untouched unless `--force` is
  supplied. A correct entry is byte-for-byte idempotent.
- Search runs tiered: the sanitized conjunction first, then a prefix-expanded disjunction, then the
  trigram tier; `match: "all"` keeps the strict conjunction. Compact MCP results are the default and
  `detail: "full"` is the opt-in.
- FTS tokenizer or column changes require a schema migration that drops and rebuilds the virtual
  table and its triggers, then backfills derived columns before the rebuild.
- Freshness is derived state: `code_index_roots` plus `INDEXER_VERSION` plus file fingerprints.
  Agents refresh it through the MCP server (`MUNINN_AUTO_INDEX=0` disables) and `muninn hook
  after-edit`; `muninn_project status`, the brief and `muninn doctor` must report it.
- Setup destinations are catalog data: declare `rulesStrategy` and, where the agent exposes one, a
  `hooks` descriptor in `src/setup/registry.ts` instead of adding agent-specific branches.
- Setup writes only the components the caller selects (`--components mcp,rules,portable`), and hooks
  are never installed by `setup`. `--status` and `--dry-run` must stay read-only.
- Relative imports use `.js` extensions and TypeScript strict mode is enforced.
- Add new ADRs to [`ADR.md`](./ADR.md) instead of editing past decisions. Mark unimplemented proposals
  as `Proposed` and keep documentation free of claims that they already exist.
- English is the repository language: documentation (`README`, `DESIGN`, `SPEC`, `ADR`, `CHANGELOG`,
  `ROADMAP`, `plan.md`, `AGENTS.md`), code comments, commit messages, pull-request titles and
  descriptions, and release notes are written in English. Conversation with the maintainer stays in the
  maintainer's language; this rule governs repository artifacts only.
- Update [`CHANGELOG.md`](./CHANGELOG.md) under `Unreleased` for user-visible changes.
- **Input aliases are evidence-based.** Accepting a vocabulary alias (e.g. `action: "save"` for
  `checkpoint`, `detail: true` for `"full"`) is permanent API surface: it must be paid for by measured
  bench errors, and the count goes in the code comment and in `docs/BENCHMARKS.md`. No alias without
  evidence; don't grow a dialect.

<!-- muninn:rules:start -->
## Muninn project memory

- **Bootstrap once per session.** Call `muninn_bootstrap` at the start. If it lists DSH workspace projects,
  or the working directory is not the project, choose the project with `muninn_project` action `use` and
  its path, then call `muninn_bootstrap` again. A fail-open note (no project, missing database) is not fatal: continue and report it.
- **Consult memory and the graph before designing or re-reading code.** `muninn_search`: decisions, conventions,
  past bugs. `muninn_context`: recent observations by category/topic. `muninn_code_search`: literal code.
  `muninn_explore`/`muninn_graph`: structure, callers/callees, impact, affected tests. `muninn_inspect_symbol`: one symbol. Prefer them to re-reading the repo.
  Pass `maxTokens` (`--max-tokens N`) to `muninn_search`/`muninn memory search` to cap returned evidence at an estimated-token budget.
- **Save what the session settles** with `muninn_save` (valid category): conventions, decisions, constraints,
  discoveries, costly bugs. Use a stable lowercase dot-namespaced `topicKey` like `style.modules` or
  `auth.boundary`; `scope` defaults to `project` and is `global` only for cross-project preferences. Pass `symbols` as `{ name, filePath, type }` or `src/file.ts::name` (bare names resolve only when unique in the indexed graph); add `files`/`agent`/`sessionId`, use `muninn_link_symbol` for one symbol, and search first to avoid duplicate keys.
  Optional `importance` (1-5, default 3; small search ranking boost) and `expiresAt` (ISO UTC; CLI `--ttl 30d|12h|45m`) mark priority and expiry; expired entries are hidden from search/list/brief/kernel and removed with `muninn memory prune --expired`.
- **Supersede explicitly.** If the active key already exists, pass `supersedes: "<key>"`; without it the save
  is rejected. The previous entry stays intact in history with `superseded_by` and is never deleted.
- **Watch for conflicts and expiry.** `muninn memory conflicts` lists active non-expired observations that
  share a `topicKey` and category (project/global or legacy duplicates) without resolving them; `muninn doctor`
  warns about `possible_conflict` and `expired_observations`, and `muninn memory prune --expired` removes expired entries.
- **Scopes: project shadows global.** For the same `topicKey` and category, an active `project` entry
  hides the active `global` entry in search, context and brief. Pass `includeShadowed: true` (`--all-scopes`)
  to see it marked `shadowed by project`, or promote it with `muninn memory promote <key>`.
- **Read history when a decision changed.** Pass `includeSuperseded: true` to `muninn_search` or
  `muninn_context`, and call `muninn_diff` for a read-only unified diff between two versions of a key.
  For humans use `muninn memory history <key>`, `muninn memory diff <key>` / `revert`, `muninn timeline`, or the TUI.
- **Ask what we believed at a date.** Use `--as-of <YYYY-MM-DD|ISO>` on `muninn memory search|brief|list`
  or `asOf` on `muninn_search`/`muninn_bootstrap` to reconstruct the active knowledge state at that time
  (scope precedence included); add `--explain` or `explain: true` to see the ranking components.
- **Inject a budgeted kernel when context is tight.** Call `muninn_kernel` (or `muninn memory kernel
  [--budget N] [--stats] [--project-only] [--json]`) for a deterministic, token-budgeted Markdown
  distillation of the active handoff and memory; `asOf` works like `muninn_bootstrap`.
- **Hand off before finishing.** Call `muninn_handoff` with the goal, current state, next steps and open
  questions. This is required: it lets a later session start without re-reading the project. Use action
  `list` or `search` to recover earlier handoffs after one is superseded or closed. For unattended
  sessions run `muninn handoff auto [--transcript <path>]` or install the Claude SessionEnd hook with
  `muninn hooks install --agent claude --auto-handoff`.
- **Keep the graph fresh.** If the code index is empty or stale, call `muninn_project` action `index`; use
  `muninn_stats` for observation, symbol and edge counts when you need them.
- **Verify contracts before closing code.** Call `muninn_verify_contract`. A diagnostic with `environment: true`
  means missing `@types` or `node_modules`, not a broken contract: install the dependencies or pass
  `--tsconfig`/`configFile`; do not hide it with `@ts-ignore`.
- **Never edit the SQLite database or memory JSONL by hand.** Read and write through the tools or CLI. If a
  tool fails, report the failure; do not bypass it.
<!-- muninn:rules:end -->
