# Spec: Muninn Portable Project Memory and Agent Setup

Muninn is a standalone, local-first memory engine for coding agents and developers. It stores project observations in SQLite, supports lexical search and code-symbol indexing, and exposes memory operations through a library, CLI, and MCP server. It also provides read-only session bootstrap and bounded dependency-neighbor recovery. This specification adds autonomous setup for configuring Muninn in supported agents, including a portable MCP configuration and optional agent rules, without requiring Huginn.

> **Implementation status (0.4.0):** setup is complete as described below. On top of it, 0.4 adds
> portable project identity (`.muninn/project.json` + registry + `muninn project`), storage under
> `$MUNINN_HOME/projects/<uid>/`, non-destructive migration from `.huginn`, session handoffs,
> deterministic seeding, an incremental multi-language code graph (files, symbols, edges, FTS) with
> `muninn_explore`/`muninn_graph`/`muninn_code_search`, MCP `initialize` instructions, and
> `muninn doctor`, global preferences, snapshots/restore, hooks and watch mode. The requirements below
> remain the base contract; the 0.4 additions are documented in [`ROADMAP.md`](./ROADMAP.md), in
> ADR-19 to ADR-27 and in `DESIGN.md` §8. See [`plan.md`](./plan.md) for the completed setup
> iterations. Where a constraint below predates 0.3, it is annotated rather than silently dropped.

## Goals

- Preserve the existing memory, indexing, synchronization, contract-verification, CLI, and MCP functionality.
- Keep decision supersession explicit, auditable, and opt-in.
- Provide bounded, read-only session bootstrap and dependency-neighbor recovery.
- Allow developers to diagnose and install Muninn in supported agents using `muninn setup`.
- Keep setup local, safe for existing configuration files, idempotent, and independent of Huginn.

## Non-goals

- Changing Huginn or requiring an orchestrator integration.
- Ingesting conversations, transcripts, or agent sessions.
- Generating summaries or other memory content with a model.
- Adding embeddings, vector search, network services, telemetry, or runtime dependencies.
- Inferring decisions, symbols, dependencies, or other facts not stored in Muninn.
- Checking whether an agent has started or connected to the configured MCP server.
- Adding schema changes without an idempotent, `PRAGMA user_version`-tracked migration.
- Embeddings, vector search, model-generated summaries, or inferring facts the repository does not state.
- Cleaning up, renaming, or deleting unrelated agent configuration entries or files.

## Users and personas

- **Coding agent:** Searches project memory, inspects symbols, and saves observations through MCP or the library.
- **Developer:** Initializes, searches, indexes, synchronizes, bootstraps, verifies, and sets up project memory using the CLI.
- **Client integrator:** Embeds the standalone library or connects an MCP-capable runtime without depending on Huginn.

## Functional requirements

### Memory storage and lifecycle

**REQ-1 — Store project-scoped observations.** Muninn shall store observations in SQLite scoped to a project. Each observation retains its category, title, content, optional topic key, lifecycle status, replacement link, timestamps, and linked entities. Categories are `decision`, `convention`, `discovery`, `bugfix`, and `architecture`. Project identity includes its name, root path, and optional sanitized Git remote.

**AC-1**
- Saving an observation persists it for the selected project and returns it with linked entities.
- The service rejects invalid categories, empty titles, and missing or non-string content.
- Existing projects and observations remain usable.

**REQ-2 — Initialize and safely migrate the database.** The database schema shall be defined both in `src/db/schema.sql` and the `SCHEMA_SQL` fallback in `src/db/client.ts`. New databases shall define `observations.status` as non-null with default `active`, nullable `observations.superseded_by`, and nullable `observations.supersedes`. Opening a database shall idempotently add any missing column after checking `PRAGMA table_info(observations)`, without recreating tables or removing data, indexes, or triggers. Existing rows keep their lifecycle state; migration never rewrites an active entry to another status.

**AC-2**
- A pre-update database opens with every existing row intact; existing active rows remain current, and existing superseded rows keep their `superseded_by` value.
- Migrated rows whose database predates `supersedes` receive `supersedes = NULL`; no content, title, timestamp or lifecycle value is rewritten.
- Reopening a migrated database does not add existing columns again or alter data.
- A database missing one or more lifecycle columns receives only the missing columns.
- The on-disk and embedded schema definitions agree on observation columns.
- The `idx_observations_topic_status` index is created by the migration after the lifecycle columns exist.
- Existing FTS5 triggers continue to maintain the index on inserts, searches, and updates after migration.

**REQ-3 — Resolve project and database paths safely.** Unless a database path is supplied, Muninn shall resolve a portable project identity (committed marker, then Git remote, then path) and use `$MUNINN_HOME/projects/<uid>/memory.db` (default `~/.muninn`). `MUNINN_LEGACY_STORAGE=1` restores the pre-0.3 `<git-root>/.huginn/muninn.db` / `~/.huginn/muninn.db` layout for migration. The project root and database resolution shall use the same resolved project. Existing path-safety checks shall protect database and JSONL paths.

**AC-3**
- An explicit `--project` root selects both the project record and default database location.
- `:memory:` remains available for isolated use and tests.
- Protected paths reject a symlink on the final path component.
- Project-relative protected paths that resolve outside the project root are rejected.
- Storage and retrieval require no network access.

**REQ-4 — Append-only versioning with explicit supersession.** `saveObservation` shall accept an optional `supersedes` key (aliases `supersedes_key`, `supersedesTopicKey`, `supersedes_topic_key`). A topic key shall be unique among active observations of the same category, project and scope. A write that reuses an active key without a supersession request shall fail with an actionable error that names `--supersedes <key>` and `--history <key>`. When `supersedes` is supplied, it shall validate that the key has an active entry in the same category/project/scope and fail clearly when the key does not exist or its entries are already superseded. The operation shall atomically mark the active entries with that key as `superseded`, set their `superseded_by` to the new observation ID, store the most recent predecessor ID in the new row's `supersedes`, and leave the new row active. The new entry inherits the key when omitted; a different new key is rejected. Previous titles, bodies and timestamps are never deleted or overwritten.

**AC-4**
- A duplicate active key without `supersedes` inserts nothing and returns a clear, actionable error.
- `supersedes` for a missing key or a chain with no active entry fails without writing.
- A replacement records `supersedes` on the new row and `superseded_by` on the old row; a chain of three or more versions remains fully linked.
- The old row keeps its title and content; only lifecycle fields and `updated_at` change.
- Uniqueness and supersession are scoped by category, project and scope, so a decision and a convention may share a key and other projects are untouched.
- A new entry never supersedes itself, and saving the new entry plus every lifecycle update commits or rolls back together.
- Legacy databases with multiple active entries for one key can be retired by one explicit supersession; all of them remain in history.
- `getObservationHistory(key)` returns the chain oldest first with `status`, `is_current`, `supersedes` and `superseded_by`; missing backward links are derived from legacy forward links.
- Default listings expose only active entries and mark them with `is_current: true`; superseded entries require an explicit history request.

**REQ-5 — Filter superseded observations in retrieval and mark current entries.** `search` and `getContext` shall accept optional `includeSuperseded` and `include_superseded`, defaulting to `false`. `listObservations` shall return only active entries by default and expose `is_current`. `getObservationHistory` shall return the complete chain for one key. When superseded observations are included, results expose `status`, `superseded_by` and `supersedes`.

**AC-5**
- Default search, context and listing exclude superseded observations at query time.
- `includeSuperseded: true` includes matching active and superseded observations with lifecycle fields.
- A default listing marks every returned row as current; a history listing marks only the active row as current.
- Existing query, category, project, topic, all-project, ranking, and limit behavior remains available.
- Symbol inspection may return superseded observations linked to a symbol; `getStats` retains its existing output shape.

### Search, indexing, synchronization, and statistics

**REQ-6 — Preserve FTS5 search and recent context.** Search shall use SQLite FTS5 with safely sanitized queries and BM25 ranking. Queries run in tiers: the historical conjunction first, a prefix-expanded disjunction when that page is incomplete, and a trigram substring tier when both are empty; `match` set to `all` keeps the strict conjunction. Results are compact by default with `detail: full` for whole bodies. Context shall return recent observations. Both shall preserve project, category, topic, and all-project filtering and bounded result limits.

**AC-6**
- Search uses FTS5 BM25 ranking, with lower rank values ordered first.
- Empty or unusable sanitized queries return no results without causing an FTS syntax failure.
- Existing filters and bounded limits work with the superseded-observation filter.
- Context is ordered by `updated_at DESC, created_at DESC`.

**REQ-7 — Index code as a graph, and preserve symbol inspection and linking.** The code graph shall index files, symbols (with line spans, signatures and kinds) and `imports`, `calls`, `extends`, `implements`, `references` and `contains` edges (test files
are flagged so affected tests can be reported). TypeScript and JavaScript shall be parsed with the Compiler API; other supported languages shall use optional tree-sitter WASM grammars when installed, with dedicated structural extractors for Terraform/HCL, YAML, Dockerfile and Makefile, falling back to a deterministic heuristic scan otherwise. Edges shall record confidence (`exact`/`heuristic`) and resolution (`resolved`/`ambiguous`/`external`/`unresolved`). Indexing shall be incremental and content-addressed, prune deleted files and dangling edges, and expose bounded graph queries. The legacy `entities` tables, observation-symbol linking and symbol inspection shall remain available.

**AC-7**
- Indexing creates and updates entities and dependency edges and prunes obsolete indexed entities according to existing behavior.
- Symbol normalization and observation linking remain functional.
- Symbol inspection returns the entity, incoming and outgoing dependencies, and linked observations.
- Unsupported, out-of-boundary, oversized (over 2 MB), or unreadable input files are skipped according to indexer validation.
- No call edges are inferred or advertised as extracted by the current indexer.

**REQ-8 — Preserve JSONL synchronization and statistics.** Muninn shall continue to support JSONL export/import and project-scoped or global statistics. Existing JSONL files remain importable.

**AC-8**
- Export/import preserve existing path-safety, atomic-write, permissions, malformed-line handling, and duplicate-skipping behavior.
- Exported observations include `status` and `superseded_by`; imports without those fields default to active and null replacement link.
- Import is idempotent by observation ID.
- Statistics preserve their `projects`, `observations`, `entities`, and `links` shape and meaning; observation counts include superseded observations.

### Session bootstrap and graph recovery

**REQ-9 — Provide a bounded session brief.** Muninn shall expose `MemoryService.getSessionBrief({ paths?, budgetChars? })` and a standalone read-only `readSessionBrief`. The brief contains available project identity, active decisions, recent activity, path-selected indexed symbols, counts, and explanatory notes. It omits empty sections rather than fabricating data.

**AC-9**
- Active decisions are grouped by stored topic key; unkeyed decisions are listed separately.
- Multiple active decisions with the same topic key are not collapsed.
- Recent activity excludes active decisions already listed, labels superseded observations, and counts all observations, including superseded ones.
- Missing, inaccessible, corrupt, or uninitialized databases yield an empty brief with a cause in `notes` and unavailable (`null`) counts, without throwing or creating database state.

**REQ-10 — Select indexed symbols by bounded project paths.** A brief shall accept at most 20 file or directory paths, resolve them relative to the project root, normalize separators, reject paths outside the project, and match only existing indexed `entities.file_path` values without scanning the repository.

**AC-10**
- Inputs beyond the 20-path maximum are rejected or bounded according to the service contract.
- Paths outside the project root are not used to select symbols.
- Symbol selection uses indexed file paths only and does not scan the repository.

**REQ-11 — Render deterministic Markdown within a character budget.** The shared brief renderer shall produce deterministic Markdown and enforce a positive integer `budgetChars`, default 8,000 and maximum 20,000, over the complete output, including headings, notes, and a visible truncation marker. A caller that needs more than the numeric ceiling shall pass `budgetChars: "all"`, which removes the character budget and the per-section row limits and appends a diagnostics footer stating the rendered size and the rows each section contributed.

**AC-11**
- Identical brief data and options produce identical Markdown.
- Invalid, non-positive, or non-integer budgets are rejected with a message that names the `"all"` escape hatch.
- Rendered output does not exceed the selected numeric budget; `"all"` output is never truncated.
- The truncation marker states the rendered and total character counts and a reachable way to obtain the rest (`"all"`, `paths`, or `muninn_explore`).
- Numeric overrides above 20,000 are rejected rather than silently clamped, and every surface (service, MCP, CLI, hook) resolves budgets through the same function.

**REQ-12 — Provide MCP and CLI bootstrap surfaces.** `muninn_bootstrap` and `muninn memory brief [--project <path>] [--paths a,b] [--budget <n>]` shall return the shared renderer output. The default MCP server shall not initialize a writable database merely to serve bootstrap.

**AC-12**
- MCP input validation supports documented camelCase and snake_case aliases.
- CLI and MCP bootstrap use the same brief behavior and renderer.
- Missing or unusable database state during bootstrap does not create files or database rows.

**REQ-13 — Traverse stored dependency neighbors.** `MemoryService.neighbors(identifier, { depth?, limit? })` shall traverse stored `entity_dependencies` edges in both directions, grouped by relation and direction, with deterministic ordering, cycle protection, and no duplicate entities. Depth defaults to 1 and is clamped to at most 2; limit defaults to 20 and is clamped to at most 50. Unknown identifiers return no traversal.

**AC-13**
- Traversal follows only stored dependency edges, not inferred name or path relationships.
- Traversal is deterministic, cycle-safe, deduplicated, and respects depth and result bounds.
- Unknown identifiers return no neighbors.

**REQ-14 — Use graph recovery in briefs and inspection.** Session briefs shall support `expandGraph` (default `true`) and include deduplicated related symbols for path-selected entities within the Markdown budget. Symbol inspection shall include a bounded depth-1 neighbor traversal using the same implementation, while retaining its existing inspection fields.

**AC-14**
- A path-selected entity is not repeated in the related-symbol section.
- Disabling graph expansion adds no related section.
- If expansion finds no stored dependencies, the related section is omitted and a note explains why.
- If all neighbors are already path-selected, the related section is omitted silently.
- `muninn_inspect_symbol` includes bounded neighbors without adding a new MCP tool.

### MCP, CLI, and contract verification

**REQ-15 — Preserve the MCP server contract.** Keep the tools `muninn_save`, `muninn_search`, `muninn_context`, `muninn_link_symbol`, `muninn_stats`, `muninn_inspect_symbol`, `muninn_verify_contract`, and `muninn_bootstrap`. Existing tool names and required arguments remain compatible. Retain Zod validation, supported snake_case aliases, safe argument normalization, structured errors, and bounded stdio transport behavior. The read-only `muninn_diff` tool returns the same JSON diff contract as `muninn memory diff --json`; revert is CLI/service-only and is not exposed through MCP.

**AC-15**
- All eight tools remain callable and the seven pre-existing tool contracts remain compatible.
- Invalid arguments and handler errors produce structured tool errors without crashing the server.
- MCP protocol traffic remains on stdout; diagnostics do not corrupt it.
- A closed parent pipe or stdin EOF shuts the server down cleanly.
- MCP stdio writes have a 5-second deadline and fail the pending request rather than hanging.

**REQ-16 — Preserve the CLI and contract verifier.** Keep `muninn memory init`, `memory search`, `memory sync`, `memory index`, `memory brief`, `muninn check`, and `muninn mcp run`. Contract verification shall use the TypeScript Compiler API without emitting build artifacts and report structured diagnostics for requested project files. Each target shall use the nearest tsconfig that includes it (test files prefer `tsconfig.test.json`/`tsconfig.spec.json`), with an explicit override (`--tsconfig` CLI, `configFile`/`tsconfig` MCP) that always wins. The program shall be built from the selected config roots plus the targets so ambient `.d.ts` declarations are available, while only diagnostics for requested files are reported. Missing `compilerOptions.types` or `node_modules` shall be consolidated into one actionable `environment: true` diagnostic (`valid:false`) instead of an ambient cascade; real contract errors remain per file. Results shall include a summary by code and be capped at 25 returned diagnostics with a `truncated` flag.

**AC-16**
- Existing commands retain their established options and behavior.
- `muninn check` reports contract diagnostics and sets a failing exit code when errors are found.
- A monorepo target uses its nearest including tsconfig, and `--tsconfig`/`configFile` overrides that choice.
- Test targets prefer `tsconfig.test.json`/`tsconfig.spec.json` when those configs include the file.
- Selecting one target still loads the ambient `.d.ts` files declared by its tsconfig.
- Unresolved `types` or a missing `node_modules` environment yields exactly one environment diagnostic with an install/`--tsconfig` hint; `errorsCount` stays small even across 40 files.
- The environment allowlist is exact: TS2688; TS2304/TS2593/TS2580/TS2584/TS2591 for the documented ambient/test/Node/DOM names; and TS2307 for Node builtins or test-runner/type-only modules. Other diagnostics, including a real TS2307 with a healthy `node_modules`, remain contract errors.
- Results expose `summary` (code to count before truncation) and at most 25 diagnostics; the CLI prints the summary and a `+N more` line when truncated.
- Contract verification rejects target files or overrides outside the project root and missing files.
- MCP stdio startup remains silent on stdout and shuts down cleanly when its parent disconnects.

### Agent setup catalog and command

**REQ-17 — Provide a catalog of supported agent destinations.** Muninn shall define the setup catalog under `src/setup/` and integrate it with `src/commands/` and `src/cli.ts`. The catalog shall contain the 9 destinations `cursor`, `claude`, `opencode`, `devin`, `qwen`, `codex`, `commandcode`, `mimo`, and `dsh`. Each destination shall define an ID, label, format, MCP paths, rules file, rules strategy (`dedicated`, `marked-block` or `none`) and, where the agent exposes one, a hooks descriptor. `dsh` is a `manual` destination: it has no mergeable MCP path and setup reports the `dsh-mcp` plugin steps instead.

**AC-17**
- Catalog IDs are unique and exactly cover the 9 listed destinations.
- Catalog routes and formats match the reference definitions; any correction is covered by a test that fixes the intended route.
- MCP paths support `{project}`, `{home}`, and `{opencodeConfigDir}` markers.
- `resolveMcpPaths(target, { projectPath, homeDir, opencodeConfigDir, env })` expands markers using platform path APIs.
- Overrides named `MUNINN_AGENT_<ID>_MCP_PATH`, separated by `:`, are supported and documented as equivalent to `HUGINN_AGENT_<ID>_MCP_PATH`.

**REQ-18 — Support setup selection, listing, and portable installation.** `muninn setup` shall accept `--agent <id|all|id,id>`, `--project <path>`, `--home <path>`, `--force`, `--dry-run`, `--status`, `--portable`, `--no-portable`, and `--no-rules`. Agent selection accepts one ID, `all`, or a comma-separated list of IDs. `muninn setup --list` shall display the catalog without writing.

**AC-18**
- An unknown agent ID is reported with the valid IDs and returns exit code 1.
- With no `--agent`, setup processes only the portable configuration and does not modify any rules file.
- `--portable` is accepted and is equivalent to omitting `--agent`.
- The catalog, selection, `--list`, JSON destinations, Codex TOML destination, and marked rules
  installation are implemented.
- With `--agent`, setup processes the selected destinations and the portable configuration unless `--no-portable` is supplied.
- `--no-portable` without `--agent` is invalid, reports that there is nothing to do, shows usage, and returns exit code 1.
- `--list` prints IDs, labels, formats, resolved or templated paths, and rules files without modifying files or creating directories.

**REQ-19 — Install MCP configurations safely and compatibly.** Setup shall install an MCP entry named `muninn` that invokes the Muninn binary:
- `mcpServers` format: `{"command":"muninn","args":["mcp","run",...]}`.
- OpenCode format: `{"type":"local","command":["muninn","mcp","run",...],"enabled":true}` inside `mcp`.
- Codex format: `[mcp_servers.muninn]` in TOML with `command` and `args`.
- Portable format: `{home}/.muninn/mcp.json`, using the standard `mcpServers` container.

Setup shall include `--project <absolute path>` only for configuration files contained within the selected project. Shared user-level configuration files shall omit `--project`.

**AC-19**
- Generated commands invoke `muninn mcp run`, not `huginn mcp run`.
- Project-level configuration entries include the selected absolute project path only when the config file is within that project.
- User-level and portable configuration entries do not pin a project path.
- Existing unrelated configuration keys, servers, tables, and content are preserved; updates are limited to the Muninn entry and required container.
- Existing correct entries are not duplicated or rewritten; repeated setup is byte-for-byte idempotent and reports `changed: false`.
- Without `--force`, a different existing `muninn` entry is left intact and reported as `skipped`; with `--force`, it is replaced.
- The legacy `{home}/.huginn/mcp.json` file is never modified and is reported by `--status` when present.

**REQ-20 — Parse and write configuration files safely.** JSON and TOML setup files shall be parsed and merged structurally. Writes shall be atomic and preserve appropriate permissions.

**AC-20**
- TOML Codex configuration is merged structurally; existing tables such as `[mcp_servers.otro]` remain alongside `[mcp_servers.muninn]`.
- Malformed JSON or TOML produces an error naming the path and cause; the original remains unchanged.
- Existing destination permissions are preserved; newly created files use mode `0o600`.
- Parent directories are created with mode `0o700` only when a write is required.
- The writer creates a random-suffixed temporary file using exclusive `wx` mode and renames it to the destination.
- A final-component symlink is rejected rather than followed.
- The merge preserves unrelated data and formatting where feasible; a no-op update preserves the original bytes exactly.

### Agent rules

**REQ-21 — Install usage rules for selected agents.** When one or more agents are selected, setup shall install Muninn rules by default unless `--no-rules` is supplied. Shared files receive a block delimited by `<!-- muninn:rules:start -->` and `<!-- muninn:rules:end -->`; destinations whose catalog entry declares a dedicated rules slot receive a file Muninn owns (`.claude/rules/muninn.md` for Claude Code, `.windsurf/rules/muninn.md` for Devin). The rules block and the MCP `initialize` instructions shall derive from one shared source and cover every registered tool: bootstrap once per session with DSH workspace selection and fail-open notes; the memory/graph tool map (`muninn_search`, `muninn_context`, `muninn_code_search`, `muninn_explore`, `muninn_graph`, `muninn_inspect_symbol`) before re-reading code; `muninn_save` with valid categories, stable lowercase dot-namespaced `topicKey`, project/global `scope`, provenance and symbol/file links, searching before saving; explicit `supersedes` and append-only history; history inspection with `includeSuperseded`, the CLI and the TUI; `muninn_handoff` before finishing; `muninn_project` indexing and `muninn_stats`; `muninn_verify_contract` with the `environment: true` distinction; and the prohibition on editing the SQLite database or memory JSONL by hand. They shall not mention Huginn.

**AC-21**
- Installing the same rules twice is idempotent; the second run reports `changed: false`.
- If a rules file exists, the block is appended or the existing Muninn block is replaced without reordering or modifying the rest of the content.
- A rules file is created only when it does not exist and a write is required.
- Multiple selected agents that share a rules file do not cause duplicate Muninn blocks.
- Every registered MCP tool name appears in the shared rules text.
- Normal, session-aware and fallback MCP instructions contain the same shared bullets, including explore, graph, code search, contract verification, `supersedes` and `includeSuperseded`, and add only surface-specific context.
- Without `--agent`, the portable setup does not read or write a rules file.
- `--no-rules` suppresses rule installation.

**REQ-22 — Detect legacy rules and protect rules paths.** A prior block beginning `<!-- huginn:muninn-rules:start -->` shall be diagnosed as `stale`. Without `--force`, setup shall leave it untouched; with `--force`, setup shall replace it with the Muninn block and close the old block. Rules paths shall use the same path-safety checks as MCP configuration paths.

**AC-22**
- A stale block is reported and remains byte-identical without `--force`.
- With `--force`, the stale block is replaced, while unrelated rules-file content is preserved.
- Unmatched, duplicate, unterminated, crossed, or nested managed/legacy markers are fatal and leave the file untouched.
- A rules-file path that fails `assertDocPath` is not read or written.
- Reports identify the rules file associated with each result.
- `--no-portable --no-rules` without `--agent` is rejected with exit code 1.

### Setup diagnostics, reports, and failures

**REQ-23 — Provide read-only status and dry-run modes.** `--status` shall report configuration and rules states without modifying files, creating directories, or creating temporary files. `--dry-run` shall calculate the same intended actions and report them without writing. With `--agent`, `--status` examines only the selected agents; without `--agent`, it examines all agents. The portable is included by default and excluded with `--no-portable`.

**AC-23**
- MCP diagnostic states include `absent`, `registered`, `legacy`, `conflict`, and `malformed`.
- Rules diagnostic states include `absent`, `present`, `outdated`, `stale`, and `malformed`.
- A managed block or dedicated rules file that exists but differs from the current shared text is `outdated`.
- `--status` reports `outdated` without modifying the file; normal setup refreshes it in place with a `written` outcome; `--dry-run` reports the planned write and also leaves the file untouched.
- Status output includes the relevant file path and per-destination MCP and rules results.
- `--dry-run` and `--status` do not change file content or modification times and do not create files, directories, or temporary files.
- The portable appears as a report row when applicable.
- If `{home}/.huginn/mcp.json` exists, status mentions it as legacy without modifying it.

**REQ-24 — Report outcomes per destination and handle errors deterministically.** Setup shall report MCP results per destination as `written`, `present`, `skipped`, or `failed`, and rules results as `written`, `present`, `stale`, or `failed`. Missing agent binaries shall be warnings, not setup failures. Normal and dry-run executions stop at the first fatal error and retain earlier changes. Status continues inspecting all applicable destinations and reports all errors.

**AC-24**
- Each destination report distinguishes MCP and rules outcomes and identifies the relevant file, making partial completion visible.
- If an agent binary is not found in `PATH`, setup still writes or diagnoses its configuration and reports `not installed`.
- Targets without a meaningful local executable (currently `cursor` and `devin`) are not probed and produce no warning.
- Missing binaries do not change the exit code.
- Normal setup and `--dry-run` stop at the first malformed file or protected-path error; changes already made are retained.
- `--status` continues after malformed files or protected-path errors, reports all applicable results and errors, and returns exit code 1 if any such error occurs.
- A `skipped` result caused by lack of `--force` is nonfatal.

**REQ-25 — Define setup exit codes.** For `muninn setup`, exit codes shall be limited to the following cases.

**AC-25**
- Exit code `0` means all applicable entries were written, already present, or skipped for lack of `--force`; it also applies when an agent binary is missing but a `not installed` warning is reported.
- Exit code `1` means a fatal malformed-file or protected-path error in normal setup, `--dry-run`, or `--status`; an unknown agent ID; or invalid usage, including `--no-portable` without `--agent`.
- No additional setup exit codes are introduced for the cases in this specification.

**REQ-26 — Derive a chronological timeline without a new table.** `MemoryService.getTimeline` and `muninn timeline` shall derive events from existing observations, handoffs and supersession links: one creation event per record and one supersession event per superseded record that has an `updated_at` and `superseded_by` (or, for observations, the equivalent stored link). Each event shall carry its timestamp, type (`observation`, `handoff` or `supersession`), scope, a bounded summary and the origin record ID. Results shall be deterministic, newest first by default with `--order asc|desc`, filterable by `--type` and `--scope`, bounded by `--limit`, and support `--json`. The timeline shall not create a table or write data.

**AC-26**
- Observation and handoff creation events use `created_at`; supersession events use `updated_at` and name the replacement ID and title.
- `--type` accepts `observation`, `handoff`, `supersession` or `all`; `--scope` accepts `project`, `global` or `all`.
- Handoffs appear only in project scope; global-scope observations come from the cross-project store.
- Ordering is deterministic, with a stable tie-break when timestamps are equal.
- `--json` returns only the event array; human output names timestamp, type, scope, summary and origin ID.
- No timeline table is created, and the query works on a database created before the feature.

**REQ-27 — Provide an interactive, testable memory TUI.** `muninn tui` shall provide a keyboard-driven terminal UI over the same `MemoryService`, with screens for current memory, one key's history and the derived timeline, plus a help view. It shall use no new runtime dependencies; keep the state/model, reducer and frame renderer pure and separately testable; render every frame at exactly the requested width and height with responsible truncation for narrow terminals and wide Unicode; degrade to no color under `NO_COLOR`, `TERM=dumb` or `--no-color`; sanitize terminal control characters; and restore raw mode, the cursor and the alternate screen on `q`, Ctrl+C, exceptions and SIGTERM. Creating or superseding an entry shall reuse `saveObservation` and its duplicate/supersession rules, surfacing service errors in a status band without crashing. `--script`/`--keys` shall run the real runner without a TTY, render plain frames and exit 0.

**AC-27**
- `Tab`/`Shift+Tab` and `1`..`4` switch Memory, History, Timeline and Help; the footer shows contextual keys.
- Memory lists only active entries, marks each as current and supports category/scope filters, incremental search, scrolling, details, create and supersede forms.
- History shows the complete chain oldest first with superseded/current markers and `supersedes`/`superseded_by` links; keys can be changed with `[`/`]`.
- Timeline shows timestamp, type, scope, summary, origin id and replacement, with type/scope/order filters.
- Frames are exact-width at 40/80/120 columns and do not overflow below 60 columns; CJK/emoji content stays aligned; plain mode contains no escape sequences.
- Duplicate-key and invalid-supersession errors appear as notices and the form remains usable.
- Script mode is covered by a spawned-process E2E and leaves the expected version chain in a temporary database.

## Domain model

| Entity | Meaning | Key fields |
|---|---|---|
| Project | A repository or directory whose memory is isolated | `id`, `name`, `root_path`, sanitized `git_remote` |
| Observation | A durable project lesson or decision | `id`, `project_id`, `category`, `title`, `content`, `topic_key`, `status`, `supersedes`, `superseded_by`, timestamps |
| Entity | An indexed code symbol or file | `id`, `project_id`, `entity_type`, `identifier`, `file_path` |
| ObservationEntity | Link between an observation and an entity | `observation_id`, `entity_id` |
| EntityDependency | Directed relationship between code entities | `source_entity_id`, `target_entity_id`, `relation_type` |
| AgentTarget | A supported agent integration destination | `id`, `label`, format, MCP paths, `rulesFile`, `executable` |

Observation lifecycle is `active` → `superseded`. A superseded observation retains its content and points to the newer observation that replaced it through `superseded_by`; the replacement records its direct predecessor in `supersedes`. A topic key is unique among active observations of the same category in a project, so replacing one requires an explicit supersession. Superseded observations are excluded from default search/context/listing, but remain counted, exported, inspectable, shown by `--history <key>`, and available when explicitly requested.

## Non-functional requirements

### Performance and boundedness

- Search and context limits are clamped to `1..500` (defaults: 10 for search and 20 for context).
- Observation entity hydration is chunked at 500 observation IDs per SQLite query.
- Indexing parses files outside the database transaction, skips files over 2 MB, and writes entities and dependencies in a short-lived transaction.
- Contract verification uses targeted `rootNames` and pre-emit diagnostics rather than emitting files.
- Graph traversal defaults to depth 1 and limit 20, with hard maxima of depth 2 and limit 50.
- Brief path selection accepts at most 20 paths, and rendered output is bounded by the configured character budget.
- MCP stdio writes have a 5-second deadline and fail pending requests rather than hanging.

### Security

- No network calls, embeddings, external services, or telemetry are required.
- Database and JSONL paths retain containment and symlink protections.
- Every setup configuration and rules path that is read or written is validated with `assertDocPath` or `checkDocPath`; do not bypass symlink or containment checks.
- Setup resolves paths with platform path APIs and uses `path.relative` for containment checks; it does not rely on string concatenation or hard-coded path separators.
- Setup does not overwrite a different Muninn entry or stale rules block without `--force`.
- Setup uses exclusive temporary-file creation, atomic rename, and restrictive permissions.
- MCP inputs are validated with Zod and argument normalization protects against prototype-pollution keys.
- Terminal text written to stderr is sanitized so control characters and bidi overrides cannot corrupt logs.
- Git remote credentials are not persisted.

### Reliability and determinism

- Database migration is idempotent and preserves existing rows, indexes, and triggers.
- Decision supersession and observation creation are atomic.
- JSONL export uses a temporary file with `0o600` permissions and atomic rename.
- JSONL import is idempotent by observation ID.
- Search, context, and indexing failures for individual files or queries do not abort unrelated work; fatal SQLite I/O and corruption errors in search are re-thrown.
- Brief and setup outputs are deterministic for the same inputs and filesystem state.
- Setup writes are atomic per file. A fatal error stops normal setup and dry-run at the first failure but does not roll back earlier successful file writes.
- Status is diagnostic and read-only, continues across applicable targets, and aggregates errors before returning its exit code.
- Repeated setup over already-correct files is byte-for-byte idempotent.

### Compatibility and implementation

- Existing MCP tool names and required inputs remain compatible; existing tool additions are optional.
- Maintain TypeScript strict mode, ESM, and `.js` extensions for relative imports.
- Do not add runtime dependencies.
- Do not add database tables or schema changes beyond `observations.status` and
  `observations.superseded_by` **for the 0.2 lifecycle change**. 0.3 adds `handoffs`, the
  `code_*` tables and provenance columns through the `user_version` migration described in ADR-19 to
  ADR-22; any further schema change follows the same idempotent, tracked migration rule.
- Keep the duplicated database schema definitions synchronized.
- Update `README.md`, `DESIGN.md`, `ADR.md`, and `CHANGELOG.md` with the setup feature.
- Record in an ADR that Muninn owns its setup catalog and that Huginn may consume it. The ADR shall explain the distinction between machine-oriented MCP configuration and human-authored rules prose: MCP entries are merged structurally, while rules are managed as marked, appended blocks with legacy-block detection, despite being installed by default for selected agents.

## Out of scope

- Changing Huginn, delegating from `huginn setup`, or removing Huginn’s existing integrator.
- Renaming the MCP entry `muninn`.
- Deleting or cleaning up unrelated servers, configuration keys, rules, or files.
- Rewriting unrelated configuration content or replacing unmarked human-authored rules.
- Probing whether an agent connects or starts the MCP server.
- Conversation/transcript ingestion and session parsing. Session-start/end **hooks** were added in
  0.3 (ADR-26): they print the brief and write a handoff from Git state, and never parse a transcript.
- Model-generated summaries or memory content.
- Embeddings, vector databases, network services, or new runtime dependencies.
- ~~New database tables or observation schema changes beyond the two lifecycle columns.~~ Superseded
  in 0.3 by the `handoffs` and `code_*` tables (ADR-21, ADR-22); facts are still never invented.
- ~~A new graph MCP tool or relationships inferred without stored dependency edges.~~ Superseded in
  0.3 by `muninn_explore`, `muninn_graph` and `muninn_code_search` (ADR-23). Relationships are still
  read only from stored edges.
- Package publication or version changes as part of setup, aside from the required changelog entry.
