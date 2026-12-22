# Muninn — Technical Design

This is the design of the memory engine extracted from the orchestrator's `DESIGN.md` (its sections
13–18). Paths were rewritten to this repository's layout: `src/db/`, `src/service/`, `src/indexer/`,
`src/mcp/`, `src/contracts/` and `src/commands/`, with the tests under `test/`.

Muninn is now an independent package: the `muninn` CLI, the MCP server, and the library all live in
this repository. The MCP server is the integration surface agents use. Huginn can still embed the
package, but no orchestrator code is required to build, test, or run Muninn; there are no
`huginn memory`, `huginn check`, or `huginn mcp run` wrappers in this repository.

> **Reading guide (0.3).** Sections 1–7 document the engine as it stood in 0.2 and remain accurate for
> the memory, MCP, CLI, contract and setup surfaces. Section 8 is authoritative wherever 0.3 changed
> behaviour: portable identity and storage (memory now lives in
> `$MUNINN_HOME/projects/<uid>/`), the handoff record, the multi-language code graph, global memory,
> snapshots, hooks and watch mode. The few passages in §1, §2 and §6 that still describe the legacy
> `.huginn` layout are marked inline.

## 1. Muninn Memory Engine — Database Layer & SQLite FTS5 Schema

The `src/db/` package provides embedded, local-first persistence for project memories, code symbol entity linkages, and BM25 full-text search without external network calls or vector API keys.

### Path Resolution Architecture

`resolveDatabasePath(customPath?, startDir?)` determines the SQLite database location from the
portable project identity (ADR-19, ADR-20; details in §8.1):

```mermaid
flowchart TD
    A["resolveDatabasePath(customPath, startDir)"] --> B{"customPath provided and non-empty?"}
    B -- Yes --> C["Return customPath (:memory: or explicit file)"]
    B -- No --> D["resolveProjectContext(startDir)"]
    D --> E["Return $MUNINN_HOME/projects/<uid>/memory.db"]
    D -. "MUNINN_LEGACY_STORAGE=1" .-> F["Legacy: <git_root>/.huginn/muninn.db or ~/.huginn/muninn.db"]
```

- When `customPath` is passed and not empty (`""`), it is returned directly (enabling `:memory:` for isolated unit tests or explicit file paths).
- `resolveProjectContext(startDir)` resolves the committed `.muninn/project.json` marker, then the Git
  common root, then the registry, then the path itself into a stable uid.
- Memory and the JSONL snapshot live under `$MUNINN_HOME/projects/<uid>/` (default `~/.muninn`), so a
  move, a clone, a worktree or another machine keeps the same memory.
- `MUNINN_LEGACY_STORAGE=1` restores the pre-0.3 `.huginn` resolution for migration work only.
- If the resolved path is not `:memory:`, `getDatabase` ensures the target directory exists by calling `fs.mkdirSync(dir, { recursive: true, mode: 0o700 })`, restricting filesystem permissions to the owner.

#### One root for the database and the project record (ADR-9 / REQ-3)

The database **file** and the project **row** used to be resolved independently — the file from
`process.cwd()`, the row from the caller's `rootPath` — so `muninn mcp run --project X` executed from a
working directory inside `Y` labelled a row in **Y's** database. Both now come from one root:

- **`getDatabase(dbPath?, startDir?)`** forwards `startDir` to `resolveDatabasePath(dbPath, startDir)`.
  `MemoryService` passes `options.projectRoot`, so the file lives at
  `$MUNINN_HOME/projects/<uid>/memory.db` regardless of the process's cwd.
- **`ensureProject(db, options?)`** takes the same `startDir` for its fallback: with no explicit
  `rootPath` it resolves `findGitRoot(resolve(startDir)) ?? resolve(startDir)` instead of an independent
  `findGitRoot()` of the cwd — so a caller cannot pick two different roots for the two halves.
- **Screened writes**: before opening, `getDatabase` runs the resolved path through the shared
  `assertDocPath` (`projectPath` = `$MUNINN_HOME` for the portable store, label
  `"the Muninn database"`, `action: "write"`). The screen always refuses a symlinked final
  component, so a cloned repository or a shared machine cannot redirect the SQLite write through a
  link (SEC-005). Because the database now lives outside the project, the containment root moved from
  the project to `$MUNINN_HOME` (ADR-20). `MemoryService.assertMemoryPath`
  applies the same screen to the durable JSONL export in **both** directions (`syncToDisk` writes,
  `importFromDisk` reads), because a readable foreign `memories.jsonl` would be served to the agent
  through the MCP memory tools (SEC-006).
- **Diagnosis, not repair**: `muninn doctor` reports the resolved project, memory, graph and every
  known agent configuration read-only (§8.6); it never rewrites an existing project record.

### SQLite Connection & PRAGMA Configuration

Every connection initialized via `getDatabase(dbPath?, startDir?)` instantiates a `better-sqlite3` instance with a 5000ms connection timeout and configures four essential pragmas before executing migrations:

```ts
db.pragma("foreign_keys = ON");
db.pragma("journal_mode = WAL");
db.pragma("busy_timeout = 5000");
db.pragma("recursive_triggers = ON");
```

| PRAGMA | Purpose & Operational Impact |
|---|---|
| `foreign_keys = ON` | Enforces referential integrity with `ON DELETE CASCADE`. Deleting a project cascades to its observations, entities, observation_entities join rows, and entity_dependencies links. |
| `journal_mode = WAL` | Enables Write-Ahead Logging. Permits concurrent readers alongside a writer, avoids table locks during read spikes, and protects against crash corruption. |
| `busy_timeout = 5000` | Sets a 5-second wait queue when SQLite encounters database contention rather than throwing an immediate `SQLITE_BUSY` error. |
| `recursive_triggers = ON` | Enables cascading deletes to activate triggers on child tables. **Crucial for FTS5 consistency**: when a project is deleted, cascade deletion removes rows in `observations`; `recursive_triggers = ON` ensures the `obs_ad` trigger fires and deletes the corresponding records from `observations_fts`. |

If pragma initialization or DDL execution throws an exception, `getDatabase` immediately closes the database handle before re-throwing, ensuring no leaked file descriptors or locks.

After the DDL runs, `getDatabase` inspects `PRAGMA table_info(observations)` and adds only the missing lifecycle columns with `ALTER TABLE` (`status` defaulting to `active`, nullable `superseded_by`, and nullable `supersedes`). The migration is idempotent, never recreates tables, changes existing FTS triggers, or rewrites a row's lifecycle state; existing active rows remain current.

### Read-Only Access for Session Bootstrap

`getReadOnlyDatabase(dbPath?, startDir?)` is a separate opener for bootstrap. It resolves the same
default path as `getDatabase` but screens it with the same `assertDocPath` symlink/containment rule
and opens the file with SQLite `readonly` + `fileMustExist` options.
It never creates a directory or database file, never runs schema DDL or migrations, and never inserts
a project record. Missing, inaccessible, corrupt, or uninitialized databases therefore fail at open or
query time; `readSessionBrief` catches that failure and returns an empty brief with an explanatory
note. Normal `MemoryService` construction still uses `getDatabase` + `ensureProject` unchanged.

### Schema & Entity-Relationship Design

The database DDL is defined in `src/db/schema.sql` and mirrored in `src/db/client.ts` (`SCHEMA_SQL` fallback):

```mermaid
erDiagram
    PROJECTS ||--o{ OBSERVATIONS : "contains (CASCADE)"
    PROJECTS ||--o{ ENTITIES : "contains (CASCADE)"
    OBSERVATIONS ||--o{ OBSERVATION_ENTITIES : "links (CASCADE)"
    ENTITIES ||--o{ OBSERVATION_ENTITIES : "links (CASCADE)"
    ENTITIES ||--o{ ENTITY_DEPENDENCIES : "source (CASCADE)"
    ENTITIES ||--o{ ENTITY_DEPENDENCIES : "target (CASCADE)"
    OBSERVATIONS ||--|| OBSERVATIONS_FTS : "triggers sync"

    PROJECTS {
        text id PK
        text name
        text git_remote
        text root_path UK
        datetime created_at
    }
    OBSERVATIONS {
        text id PK
        text project_id FK
        text category
        text title
        text content
        text topic_key
        text status
        text supersedes
        text superseded_by
        datetime created_at
        datetime updated_at
    }
    ENTITIES {
        text id PK
        text project_id FK
        text entity_type
        text identifier
        text file_path
    }
    OBSERVATION_ENTITIES {
        text observation_id PK_FK
        text entity_id PK_FK
    }
    ENTITY_DEPENDENCIES {
        text source_entity_id PK_FK
        text target_entity_id PK_FK
        text relation_type PK
    }
    OBSERVATIONS_FTS {
        text title
        text content
        text topic_key
    }
```

#### Table Specifications

1. **`projects`**:
   - Primary key: `id TEXT PRIMARY KEY`.
   - `root_path TEXT NOT NULL UNIQUE` indexed by `idx_projects_root_path`.
   - `git_remote TEXT`: sanitized origin URL.
   - `name TEXT NOT NULL`, `created_at DATETIME DEFAULT CURRENT_TIMESTAMP`.

2. **`observations`**:
   - Primary key: `id TEXT PRIMARY KEY`.
   - `project_id TEXT NOT NULL` with `FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE CASCADE`.
   - `category TEXT NOT NULL` constrained by `CHECK(category IN ('decision', 'convention', 'discovery', 'bugfix', 'architecture'))`.
   - `title TEXT NOT NULL`, `content TEXT NOT NULL`, `topic_key TEXT`.
   - `status TEXT NOT NULL DEFAULT 'active'` constrained to `active` or `superseded`, nullable `superseded_by TEXT` linking to the replacing observation, and nullable `supersedes TEXT` linking to the direct predecessor. The pair makes every version chain readable in both directions; legacy rows may have only `superseded_by`.
   - Timestamps `created_at` and `updated_at`. The `updated_at` value marks the supersession moment for a retired row.
   - Indexes: `idx_observations_project_id`, `idx_observations_updated_at`, `idx_observations_project_updated ON observations(project_id, updated_at DESC, created_at DESC)`, and `idx_observations_topic_status ON observations(project_id, category, topic_key, status)` for duplicate detection and history lookup. The last index is created by migration after the lifecycle columns exist so pre-v2 databases still open.

3. **`observations_fts` (SQLite FTS5 Virtual Table)**:
   - External-content FTS5 table indexing `title`, `content`, and `topic_key` referencing `observations` via `content='observations', content_rowid='rowid'`.
   - Synchronized by three database triggers:
     - `obs_ai`: `AFTER INSERT ON observations` inserts `new.rowid`, `new.title`, `new.content`, `new.topic_key`.
     - `obs_ad`: `AFTER DELETE ON observations` deletes `old.rowid` entry.
     - `obs_au`: `AFTER UPDATE ON observations` deletes `old.rowid` and inserts updated fields for `new.rowid`.

4. **`entities`**:
   - Represents code symbols (AST functions, classes, interfaces, modules) or files.
   - Primary key: `id TEXT PRIMARY KEY`.
   - `project_id TEXT NOT NULL` with `FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE CASCADE`.
   - `entity_type TEXT NOT NULL` constrained by `CHECK(entity_type IN ('file', 'function', 'class', 'interface', 'module'))`.
   - `identifier TEXT NOT NULL` (e.g. `src/auth.ts::login`), `file_path TEXT NOT NULL`.
   - Unique index `idx_entities_project_identifier ON entities(project_id, identifier)` prevents duplicate symbols per project.

5. **`observation_entities`**:
   - Join table linking observations to code entities.
   - Composite primary key: `PRIMARY KEY(observation_id, entity_id)`.
   - Cascading foreign keys: `FOREIGN KEY(observation_id) REFERENCES observations(id) ON DELETE CASCADE`, `FOREIGN KEY(entity_id) REFERENCES entities(id) ON DELETE CASCADE`.
   - Index: `idx_observation_entities_entity_id ON observation_entities(entity_id)`.

6. **`entity_dependencies`**:
   - Represents topological dependency and structural relationships between code entities (e.g. imports, interface implementations, class/interface extensions, file-to-symbol references). The schema accepts a `calls` value, but the current indexer does not emit call edges.
   - Composite primary key: `PRIMARY KEY(source_entity_id, target_entity_id, relation_type)`.
   - Cascading foreign keys:
     - `FOREIGN KEY(source_entity_id) REFERENCES entities(id) ON DELETE CASCADE`
     - `FOREIGN KEY(target_entity_id) REFERENCES entities(id) ON DELETE CASCADE`
   - `relation_type TEXT NOT NULL` constrained by `CHECK(relation_type IN ('imports', 'calls', 'implements', 'extends', 'references'))`.
   - Indexes:
     - `idx_entity_deps_source ON entity_dependencies(source_entity_id)` for outgoing dependency traversals.
     - `idx_entity_deps_target ON entity_dependencies(target_entity_id)` for incoming impact / caller lookups.

### Project Bootstrapping & Credential Sanitization

- **`ensureProject(db, options?)`**:
  - Resolves `rootPath` from `options.rootPath`, or from the nearest `.git` root of
    `options.startDir` (falling back to `process.cwd()` when no `startDir` is supplied).
  - Performs an idempotent query `SELECT ... FROM projects WHERE root_path = ?`. If found, returns the existing record.
  - If not found, generates a UUID, extracts project name (from directory basename or fallback `"project"`), reads origin URL from `.git/config` using `tryGetGitRemote`, and inserts the new project record.
- **`sanitizeGitRemote(rawUrl)`**:
  - Detects and strips user and password authentication tokens embedded in URLs (e.g. `https://oauth2:token@github.com/...` -> `https://github.com/...`).
  - Supports standard HTTP(S) URLs as well as SSH and SCP-like syntax.
  - Guarantees sensitive personal access tokens or credentials are never leaked into the database.

## 2. Muninn Memory Engine — MemoryService Core & Persistence API

The `MemoryService` (`src/service/memory-service.ts`) sits at the application core of the Muninn subsystem. It encapsulates business rules, SQLite transactions, symbol normalization, FTS5 query sanitization, and portable disk synchronization.

### Architecture & Component Interaction

```mermaid
flowchart TD
    subgraph Consumers["Driving Adapters"]
        CLI["Muninn CLI (muninn memory ...)"]
        MCP["MCP Server (stdio JSON-RPC)"]
        Agent["AI Coding Agents"]
    end

    subgraph ServiceCore["MemoryService (src/service/)"]
        MS["MemoryService"]
        Norm["normalizeSymbol()"]
        Sanitize["sanitizeFtsQuery()"]
        Chunk["_fetchEntitiesForObservations()"]
    end

    subgraph Storage["Persistence Layer (src/db/)"]
        DB[("better-sqlite3 (WAL Mode)")]
        FTS[("observations_fts (FTS5)")]
        Disk[("$MUNINN_HOME/projects/<uid>/memories.jsonl (0o600)")]
    end

    Consumers --> MS
    MS --> Norm
    MS --> Sanitize
    MS --> Chunk
    MS --> DB
    DB -. "Triggers (obs_ai/ad/au)" .-> FTS
    MS <--> Disk
```

### Detailed Method Specifications

#### 1. `saveObservation(input: SaveObservationInput): ObservationWithEntities`

Creates a new observation and links code symbols in a single atomic transaction (`db.transaction`). The memory is append-only: an existing row is never overwritten or deleted. A topic key is unique among active observations of the same category in the same project/scope. Without a supersession request, a duplicate active key is rejected with an error that names `--supersedes <key>` and `--history <key>`. With `supersedes` (aliases `supersedes_key`, `supersedesTopicKey`, `supersedes_topic_key`), the key is validated to have an active entry; missing keys and chains with no active entry fail. The same transaction marks every active row with that key as `superseded`, sets `superseded_by` to the new observation ID, stores the most recent predecessor in the new row's `supersedes`, and inserts the new row as `active`. The new row inherits the key when omitted; a different new key is rejected so one history cannot split into two chains. The new row never supersedes itself.

```mermaid
sequenceDiagram
    participant C as Consumer
    participant S as MemoryService
    participant DB as SQLite DB
    participant T as FTS5 Triggers

    C->>S: saveObservation(category, title, content, topic_key?, supersedes?, symbols)
    Note over S: Validate category against VALID_CATEGORIES
    Note over S: Verify title & content are non-empty strings
    Note over S: resolveSymbolForStorage() validates every symbol before any write
    S->>DB: BEGIN TRANSACTION
    opt topic key supplied
        S->>DB: SELECT active rows WHERE same project, category and topic_key
        alt supersedes supplied
            S->>S: Fail if no active row exists (missing or already superseded)
        else no supersedes supplied
            S->>S: Fail if an active row exists (duplicate key)
        end
    end
    S->>DB: INSERT INTO observations (..., topic_key, supersedes)
    DB-->>T: obs_ai trigger fires to update observations_fts
    opt supersedes supplied
        S->>DB: UPDATE observations SET status = 'superseded', superseded_by = new id WHERE same project, category, topic key, active, id != new id
    end
    loop For each resolved symbol
        Note over S: canonical identifier/filePath/entityType (no placeholder paths)
        S->>DB: SELECT id FROM entities WHERE project_id AND identifier
        alt Entity exists
            Note over S: Reuse existing entity ID
        else Entity does not exist
            S->>DB: INSERT INTO entities (id, project_id, entity_type, identifier, file_path)
        end
        S->>DB: INSERT OR IGNORE INTO observation_entities (observation_id, entity_id)
    end
    S->>DB: COMMIT TRANSACTION
    S-->>C: ObservationWithEntities
```

- **Category Validation**: Must match one of `VALID_CATEGORIES` (`"decision"`, `"convention"`, `"discovery"`, `"bugfix"`, `"architecture"`). Throws an error for invalid categories.
- **Symbol Normalization & Validation (`normalizeSymbol` + `resolveSymbolForStorage`)**: `normalizeSymbol` is the pure syntactic parser for structured objects (`{ name, filePath, type, identifier }`), `file::name` strings (`"src/db.ts::connect"`), and file paths (`"src/config.ts"`, `"package.json"`), assigning entity types (`file`, `function`, `class`, `interface`, `module`). Storage paths (`saveObservation`, `linkSymbol`, CLI and MCP) must use `resolveSymbolForStorage`, which validates every symbol **before** the transaction opens. Objects, file-qualified strings and file paths remain valid as-is; a bare string (or an object without a file path) is accepted only when it resolves to exactly one indexed symbol through the same lookup as `muninn graph` (`code_symbols` via `lookupSymbol`, falling back to one stored entity with a concrete `file_path`), and is stored with the canonical `qualified_name`, `file_path` and mapped entity type. Ambiguous or unresolvable names fail with an error naming the accepted forms (`{ name, filePath, type }` or `file::name`), writing neither the observation nor any entity/link (CLI exit 1, MCP `isError: true`). This path never creates `module` entities with `file_path` equal to `unknown`, empty or NULL; malformed `::` and explicit placeholder `filePath` values are rejected. `normalizeSymbol` keeps its legacy permissive parser for snapshot imports and direct callers, but does not write rows itself.
- **Entity Deduplication**: Identical normalized symbols within the same observation input are deduplicated before insertion.
- **Transaction Safety**: Insertion of the observation row, duplicate validation, any explicit supersession, creation of new entities, and linking in `observation_entities` are completely atomic.
- **Lifecycle Result**: Returned observations expose `status`, `supersedes` and `superseded_by` alongside the existing fields. Legacy databases with several active rows for a key can retire all of them with one explicit supersession; every retired row remains in the database.

#### 2. `search(options: SearchOptions): SearchResult[]`

Executes BM25 full-text keyword searches across observations:

- **Query Sanitization (`sanitizeFtsQuery`)**:
  - Regex tokenization extracts double-quoted phrases and individual words.
  - Alphanumeric words and phrases are wrapped in double quotes (e.g. `"MemoryService::saveObservation"`, `"src/client.ts"`) to treat punctuation, slashes, and colons as literal search terms rather than FTS5 syntax operators.
  - Trailing asterisks are preserved for prefix search (`"token"*`).
  - Standalone syntax operators (e.g. `*`, `///`, `:::`, `---`) and empty whitespace queries are stripped. If no valid terms remain, an empty array `[]` is returned safely without executing the query or throwing syntax errors.
- **Query Planning (`src/service/search-plan.ts`, ADR-29)**: The sanitized conjunction runs first. If
  it cannot fill the page (or returns nothing), the same terms are re-run joined with `OR` and
  prefix-expanded (`"term"*`), and their rows are appended with monotonically worse ranks so a
  weaker match never outranks a complete one. If both tiers are empty, a trigram substring tier
  runs. `match: "all"` keeps the strict conjunction only.
- **Relevance Ranking**: Results are ordered by an explainable deterministic score (higher is
  better) computed in `src/service/search-ranking.ts`:
  `score = BM25_WEIGHT × normalizedBm25 + topicKeyBoost + recencyFactor + entityBoost`.
  `normalizedBm25` maps raw SQLite FTS5 `bm25(observations_fts, …)` ranks (lower is better) onto
  `[0, 1]` per candidate set (best = 1, worst = 0; a single candidate or a tie-set is 1).
  `topicKeyBoost` is `TOPIC_KEY_EXACT_BOOST` (0.5) when the normalized query equals the normalized
  `topic_key`, `TOPIC_KEY_SEGMENT_BOOST` (0.35) when it equals one exact segment of the key (both
  sides canonicalize whitespace and dot/colon/slash/underscore/hyphen separators), and 0 otherwise.
  `recencyFactor` is an exponential decay on the active entry's
  `updated_at` relative to the clock (`now`, injectable as epoch ms, `Date` or ISO string):
  `RECENCY_MAX_BOOST × 2^(-max(0, now - updated_at) / (halfLifeDays × MS_PER_DAY))`, with
  `RECENCY_MAX_BOOST = 0.25`, `DEFAULT_RECENCY_HALF_LIFE_DAYS = 90`, overridable with
  `--recency-half-life <days>` / `recencyHalfLifeDays`. `entityBoost` preserves the existing
  entity-link bonus (`ENTITY_BOOST = 0.25`). All weights, defaults and `MS_PER_DAY` live in that
  one module as exported, documented constants. Ties break by ascending observation id
  (`score DESC, id ASC`) so ordering never depends on SQLite scan order. Observations linked to an
  entity named in the query receive the entity bonus, and rows with identical title and content
  collapse to the best-ranked copy.
- **Explainability**: `explain: true` (CLI `--explain`) adds per result `bm25` (the normalized
  component), `keyBoost`, `recencyFactor` (the scaled recency contribution) and `score`; the
  pre-existing `score` is now always present while `rank` keeps its legacy raw BM25 value and
  ordering direction. MCP `muninn_search` accepts `explain`, `recencyHalfLifeDays` /
  `recency_half_life_days`, and `asOf` / `as_of`. Without `explain`, only `score` is added to the
  existing result shape.
- **Index Tokenizer (ADR-30)**: `observations_fts` uses `porter unicode61 remove_diacritics 2`, so
  `verifying` matches `verify` and `sesion` matches `sesión`; `observations_trigram` provides
  substring recovery for the last tier.
- **MCP Projection (`src/mcp/compact.ts`)**: `muninn_search` and `muninn_context` return identity,
  rank and a bounded excerpt with at most five entity identifiers; `detail: "full"` returns whole
  bodies.
- **Project Scoping**: Searches default to `currentProject.id`. Scoping can be overridden with an explicit `projectId` / `project_id`, or expanded globally with `allProjects: true`.
- **Scope Precedence**: For the same `(topicKey, category)`, an active `project` entry shadows the active `global` entry from the cross-project store. Shadowed globals are omitted by default; `includeShadowed: true` (which implies `includeGlobal`) returns them annotated with `shadowed: true` and `shadowedBy: <project observation id>`. Resolution lives in one shared service helper (`src/service/scope-precedence.ts`) reused by search, context and the session brief.
- **Entity Attachment**: Hydrates linked entities for all matching observations via `_fetchEntitiesForObservations`.
- **Lifecycle Filter**: Excludes `superseded` observations at query time by default. `includeSuperseded: true` includes both statuses and results expose `status` and `superseded_by`.
- **Limit Clamping**: Limits are clamped between `1` and `500` (default: `10`).
- **As-of (`asOf` / `--as-of`)**: When supplied (`YYYY-MM-DD` or ISO 8601; date-only means
  `00:00:00 UTC`), search filters to the temporal active state at T before ranking, and recency is
  computed relative to T (future T clamps the recency clock to `now`, so it yields the current
  state and ordering). See §3d.

#### 3. `getContext(options?: ContextOptions): ObservationWithEntities[]`

Retrieves recent observations for context window injection:

- **Chronological Ordering**: Ordered by `updated_at DESC, created_at DESC`.
- **Performance Optimization**: Accelerated by the compound index `idx_observations_project_updated ON observations(project_id, updated_at DESC, created_at DESC)`.
- **Filters**: Supports filtering by `category`, `topicKey` / `topic_key`, and `projectId` / `project_id` (or `allProjects: true`).
- **Scope Precedence**: Global entries included through `includeGlobal` are resolved through the same shared helper: a global with the same `(topicKey, category)` as an active project entry is hidden unless `includeShadowed: true`, in which case it carries `shadowed: true` and `shadowedBy: <project id>`.
- **Lifecycle Filter**: Excludes `superseded` observations at query time by default. `includeSuperseded: true` includes both statuses and exposes `status` and `superseded_by`.
- **Chunked Entity Fetching (`_fetchEntitiesForObservations`)**:
  - Joins between observations and entities are loaded in batches of at most 500 observation IDs at a time (`WHERE oe.observation_id IN (?, ?, ...)`).
  - This avoids exceeding SQLite host parameter limits (`SQLITE_LIMIT_VARIABLE_NUMBER`) even when requesting up to 500 observations.
- **Limit Clamping**: Limits are clamped between `1` and `500` (default: `20`).

#### 3a. `listObservations(options?: ListObservationsOptions): ObservationListItem[]`

Lists observations across the project store and, when requested, the global store.

- **Scope**: `project` (default), `global`, or `all`. The project query filters `scope = 'project'`; global rows are read from the cross-project database read-only. A missing or corrupt global store yields no global rows.
- **Filters**: optional `key` (`topic_key`), `category`, and a bounded limit (default 20, maximum 500).
- **Lifecycle**: active rows only by default; `includeSuperseded: true` includes both statuses. Every result carries `is_current = (status === 'active')` so a CLI/JSON consumer can label the current entry without re-deriving it.
- **As-of**: `asOf` / `as_of` reconstructs the rows active at T (or all rows existing at T with
  `includeSuperseded`), marks the temporal status/is_current, and applies project-over-global
  precedence as it stood at T when both scopes are listed. Results/entries carry `asOf` in the
  service and JSON; `--history` filters the chain to rows created at or before T with temporal
  status and `is_current`. Raw listings without `asOf` keep their existing no-precedence contract.
- **Ordering**: `updated_at DESC, created_at DESC` with a stable id tie-break across the two stores. Project rows have their linked entities hydrated; global rows carry an empty entity list.
- **Raw Listing**: `listObservations` is intentionally raw (including `scope: "all"`) without `asOf`: it does not apply project-over-global shadowing, and neither does `getObservationHistory`; effective views do. With `asOf`, temporal precedence applies as described in §3c.

#### 3b. `getObservationHistory(key, options?): ObservationHistory`

Returns the complete chain for one topic key, oldest first.

- **Collect**: seed rows with the key (optionally filtered by category) in `project`, `global`, or both scopes; then follow `supersedes` backwards, `superseded_by` forwards, and reverse links (`WHERE superseded_by = current.id`) to include rows written before the `supersedes` column existed. The walk is bounded at 200 rows.
- **Links**: each entry returns `supersedes` and `superseded_by`; a missing backward link is derived from the forward link of the predecessor, so legacy chains print completely.
- **Status**: `is_current` is true only for the active row; previous rows keep `status = 'superseded'` and their original title, body and timestamp.
- **Order**: `created_at ASC`, then row id, then observation id. An unknown key returns an empty `entries` array.
- **As-of**: with `asOf`/`as_of`, entries are limited to rows created at or before T, `status`/`is_current` reflect temporal state at T, and the returned object plus each entry carry `asOf`.

#### 3c. As-of temporal reconstruction (`asOf` / `--as-of`)

An as-of request reconstructs the effective knowledge state at instant T without writing anything.
Linear temporal filters apply to `search`, `listObservations`/`getObservationHistory`,
`getSessionBrief`/`readSessionBrief`, CLI `memory search|brief|list`, and MCP
`muninn_search`/`muninn_bootstrap`:

- **Visibility**: a row exists at T when `created_at <= T`. It is active at T when it existed and
  either has no `superseded_by`, or its successor's `created_at > T`. Stored `status` is not used
  as the temporal truth (a row now marked `superseded` was active before its successor was
  created); returned results are projected to `status = "active"` and `superseded_by = null` when
  active at T. Legacy rows with no successor link fall back to their stored status.
- **Scope precedence at T**: the project-over-global shadow index is rebuilt from rows active at T,
  and global rows are filtered/annotated against that temporal index. Briefs rebuild decisions,
  recent activity, counts of existing observations/links, and global preferences from the same
  temporal state.
- **Recency**: search recency is computed relative to T. If T is in the future, the recency clock
  is clamped to `now` and the state equals the current state.
- **Validation**: invalid dates (including impossible calendar dates such as `2026-02-30`) throw a
  clear error naming the invalid value; CLI commands exit 1 and MCP tools return an error payload.
- **Granularity limitation**: SQLite stores `created_at`/`updated_at` as UTC second-resolution
  timestamps (`YYYY-MM-DD HH:MM:SS`, or imported ISO 8601). Sub-second ordering cannot be
  reconstructed; when two rows in a chain share the same second, append order (`rowid`) is the
  tie-break, and a successor created in the same second as T is considered present (so the
  predecessor is already superseded at T). Date-only T means `00:00:00 UTC`.

#### 3d. `getTimeline(options?: TimelineOptions): TimelineEvent[]`

Derives a chronological activity feed without a table of its own.

- **Sources**: project observations (`created_at`), project handoffs (`created_at`), and supersession events (`updated_at` + `superseded_by`) for both record types. Global observations contribute when `scope` is `global` or `all`; handoffs are project-only.
- **Event**: `{ id, type, source_type, timestamp, scope, summary, title, category, status, key, replaces_id, replaces_title, project_id }`. Summaries are bounded to 160 characters; the origin `id` is always the source record.
- **Filters**: `type` (`observation`, `handoff`, `supersession`, `all`), `scope` (`project`, `global`, `all`), `order` (`desc` default, `asc`), and `limit` (default 50, maximum 500).
- **Determinism**: timestamps parse SQLite and ISO forms to epoch milliseconds; equal timestamps fall back to the raw timestamp, id and type. No timeline table or row is written.

#### 4. `linkSymbol(inputOrObsId, symbolArg)`

Associates an entity with an existing observation:

- **Flexible Signatures**: Supports object input `{ observationId, symbol, projectId? }` (with `observation_id` alias) or positional arguments `(observationId: string, symbol: SymbolInput | string)`.
- **Existence Verification**: Verifies the observation exists; throws if not found.
- **Symbol Validation**: Uses the same `resolveSymbolForStorage` rule as `saveObservation`; ambiguous or unresolvable bare names fail before creating an entity or link.
- **Idempotency**: Executes inside `db.transaction()` using `INSERT OR IGNORE INTO observation_entities`, ensuring duplicate calls do not throw or duplicate join records.

#### 5. `getStats(projectId?: string): MemoryStats`

Returns aggregate system metrics:

- Returns `{ projects: number, observations: number, entities: number, links: number }`.
- When `projectId` is passed, metrics are scoped to that project; when omitted, counts are aggregated across all workspaces.

#### 6. `syncToDisk(targetPath?, options?): { path: string; count: number }`

Exports observations and linked entities to a portable JSON Lines (`.jsonl`) file:

- **Path Resolution**: Defaults to `$MUNINN_HOME/projects/<uid>/memories.jsonl`. Relative paths resolve against the resolved project root (with fallback to `process.cwd()`).
- **Atomic File Writing**:
  - Content is formatted as newline-delimited JSON (`.jsonl`).
  - Writes to a temporary file `<resolvedPath>.tmp` with mode `0o600` (`rw-------`).
  - Enforces `0o600` file permissions via `fs.chmodSync`.
  - Atomically replaces the target file via `fs.renameSync(tmpPath, resolvedPath)`.
  - In the event of an error, cleans up the `.tmp` file to prevent lingering temporary files.
- **Project Filtering**: Exports the current project by default (or explicit `options.projectId`), or all projects when `allProjects: true`.

#### 7. `importFromDisk(sourcePath?): { imported: number; skipped: number }`

Idempotently imports observations and entities from `.jsonl` files into the database:

- **Path Resolution**: Defaults to `$MUNINN_HOME/projects/<uid>/memories.jsonl` (or custom path).
- **Line-by-Line Streaming**: Parses each JSON line independently; malformed lines or non-object entries are skipped without aborting valid lines.
- **Type Integrity**: Strictly verifies that `id`, `title`, and `content` are non-empty strings.
- **Idempotency**: Checks `SELECT id FROM observations WHERE id = ?`. If an observation with the given UUID already exists, it is counted as `skipped` and not re-inserted.
- **Project & Category Fallbacks**:
  - If the record's `project_id` does not exist in `projects`, falls back to `currentProject.id`.
  - If the record's `category` is not in `VALID_CATEGORIES`, defaults to `'decision'`.
- **Entity Resolution**:
  - Reuses existing entities matching `(project_id, identifier)` or creates new entities, preserving custom entity IDs from the file when present.
  - Links observations and entities via `INSERT OR IGNORE`.
- **Automatic FTS Synchronization**: As records are inserted, SQLite triggers (`obs_ai`) automatically index each observation in `observations_fts`.
- **Single Transaction**: The entire import executes within a single `db.transaction()` block for speed and all-or-nothing consistency.

#### 8. `getSessionBrief(options?: SessionBriefOptions): SessionBrief`

Builds the typed, bounded session-start view from the service database. The same assembly and
renderer are used by the standalone `readSessionBrief` entry point (CLI and default MCP server), which
opens an existing database read-only and closes it when the reader owns the connection. The brief contains:

- `--as-of <YYYY-MM-DD|ISO>` (or MCP `asOf`/`as_of`) reconstructs the temporal state at T:
  decisions/activity/counts/global preferences come from rows created at or before T that were
  active at T, and scope precedence is evaluated at T. The brief exposes `asOf`, renders
  `- As of: <value>`, and fails clearly on invalid dates. See §3c for the exact rule and the
  second-granularity/`rowid` limitation.
- project identity (stored project row when available, otherwise name/root/Git metadata derived from
  the selected root);
- active decisions grouped by stored `topic_key`, with unkeyed decisions kept in a separate list and
  duplicate active keys shown as separate decisions rather than collapsed;
- recent activity ordered by `updated_at DESC, created_at DESC, rowid DESC`, excluding active decisions
  already listed, with superseded entries labelled and linked to their replacement;
- indexed symbols selected by up to 20 normalized project-relative file/directory paths (absolute
  in-project paths are accepted); selection queries existing `entities.file_path` values only and
  never walks the filesystem;
- deduplicated related symbols from the stored dependency graph when `expandGraph` is enabled
  (default `true`), using the same bounded traversal as `MemoryService.neighbors`; a neighbor that is
  itself path-selected is excluded, because it is already listed under indexed symbols, and the
  related section is omitted when expansion is disabled, when no stored edges exist, or when every
  neighbor was already listed — the "no neighbors" note is reserved for a graph that truly offered
  none;
- counts of all observations (including superseded), entities, and links for the project, using
  `null` rather than zero when the database could not be read;
- explanatory notes for omitted or unavailable data.

`renderSessionBrief` converts the brief to deterministic Markdown. The complete rendered output,
including headings, notes, related symbols, and truncation markers, is measured against `budgetChars`
(positive integer, default 8,000, maximum 20,000); oversized output is visibly truncated, including
for very small budgets. Paths escaping the project root and invalid budgets are rejected. All
read-only failures are converted to an empty brief with unavailable counts and a cause note instead
of being thrown.

`budgetChars: "all"` is the escape hatch for projects whose brief genuinely exceeds the numeric
ceiling. It lifts the character budget and the per-section row limits (recent activity,
related symbols, global preferences) and appends a deterministic `_Full brief: …_` footer with the
rendered size and the row count of each section, so an uncapped render stays auditable. The
truncation marker never advises raising `budgetChars` past a ceiling it cannot pass; it names the
`"all"` value, `paths`, and `muninn_explore`. `resolveSessionBriefBudget` is the single resolver
used by the service, the MCP schema, the CLI and the session-start hook — the hook no longer clamps
a requested budget silently, and it defaults to the same 8,000 characters as every other surface.

#### 9. `neighbors(identifier, { depth?, limit? }): SymbolNeighbors | null`

Traverses the existing `entity_dependencies` graph from an entity resolved through the same exact,
suffix, and prefix/path lookup tiers as `inspectSymbol`. The traversal is breadth-first and follows
stored edges in both directions:

- `depth` defaults to 1 and is clamped to at most 2; values below 1 fall back to the default.
- `limit` defaults to 20 and is clamped to at most 50; it caps the total number of distinct
  neighboring entities, excluding the starting entity.
- A visited set prevents cycles, self-loops, and duplicate entities even when several relation types
  or paths reach the same node.
- Results are ordered deterministically: outgoing before incoming, then a fixed relation order
  (`imports`, `calls`, `implements`, `extends`, `references`), then entity identifier and ID.
- `groups` groups the neighbors by direction and relation; `neighbors` is the flat ordered view;
  `truncated` reports that the limit stopped traversal early.

No relation is inferred from names, paths, or proximity: an entity appears only when a stored edge
reaches it. The traversal is shared by session-brief expansion and symbol inspection.

#### 10. `getKernel(options?: KernelOptions): KernelResult`

Builds the budgeted, deterministic memory kernel ready to paste into an agent prompt. It reads the
same active state as the brief without writing rows: active project observations, non-shadowed
global observations (project-over-global precedence is applied with the shared scope helper), and
an optional as-of instant (`asOf`/`as_of`, using the same temporal-active and shadow rules as the
brief). `--project-only`/`projectOnly` skips the global store. Superseded chain rows are excluded
and only the active head is selected.

The kernel is measured in estimated tokens: `ceil(characters / 4)`, with
`DEFAULT_KERNEL_BUDGET_TOKENS = 2,000`; non-positive, fractional or non-numeric budgets fail with a
clear error. Without a query BM25 does not apply, so candidates are ranked in
`src/service/kernel.ts` by importance (category weight, keyed vs unkeyed and project vs global
scope) plus the existing recency-decay component, with a stable ascending observation-id tie-break;
the recency clock is the latest candidate timestamp (or the as-of instant) so repeated calls are
identical. Entries are appended while they fit; the first that does not fit is cut at a word
boundary and marked `[truncated]`, and the rest are reported as omitted. The complete rendered
Markdown — header, stats comment, handoff and entries — never exceeds the token budget.

Markdown begins with the exact header
`<!-- muninn kernel v1 project=<name> entries=N tokens=T/B -->` followed by a stats comment with
`omitted`, `truncated`, `savedTokens` and `fullTokens` (savings against the complete session brief
when rendered by the service, or the complete unbudgeted kernel content for the pure builder), then
the active handoff summarized like the brief and each selected entry with its category, `topicKey`,
scope and content. `--json` prints `{ budget, usedTokens, entries: [{ id, topicKey, category,
scope, text, tokens }], truncated, omitted }` (plus `asOf` when requested and `fullTokens`/
`savedTokens` with `--stats`); `usedTokens` always equals `ceil(markdown.length / 4)` and each
entry's `tokens` equals `ceil(text.length / 4)`. `muninn_kernel` exposes the same Markdown over MCP
with `budget` and optional `asOf`/`as_of`, and the shared agent rules list it.

## 3. Muninn Memory Engine — Model Context Protocol (MCP) Server Architecture

The `src/mcp/` module implements a Model Context Protocol (MCP) server exposing Muninn memory operations directly to AI coding agents (Claude Code, Cursor, OpenCode, Windsurf) over standard input/output (`stdio`) using standard JSON-RPC 2.0.

### Architectural Component Diagram & Request Flow

```mermaid
flowchart TD
    subgraph AgentClient["AI Coding Agent (Claude Code / Cursor / OpenCode)"]
        Agent["Agent Process"]
    end

    subgraph MCPTransport["MCP Transport Layer"]
        Stdio["StdioServerTransport (JSON-RPC 2.0 over stdio)"]
    end

    subgraph MCPServerCore["Muninn MCP Server (src/mcp/server.ts)"]
        Server["Server (@modelcontextprotocol/sdk)"]
        Registry["TOOL_REGISTRY (Declarative Tool Map)"]
        Norm["normalizeArgs() (Security & Alias Filter)"]
        Zod["Zod Validation (Muninn*Schema)"]
        ErrFormat["formatZodErrors()"]
    end

    subgraph ServiceLayer["Service Core (src/service/)"]
        Port["IMemoryService (Port Interface)"]
        ConcreteService["MemoryService"]
    end

    subgraph DatabaseLayer["Persistence Layer (src/db/)"]
        SQLite[("better-sqlite3 (WAL Mode)")]
        FTS[("observations_fts (BM25)")]
    end

    Agent <-->|"stdin / stdout (JSON-RPC)"| Stdio
    Stdio <--> Server
    Server --> Registry
    Server --> Norm
    Norm --> Zod
    Zod -- "Invalid Args" --> ErrFormat --> Server
    Zod -- "Valid (parsed.data)" --> Registry
    Registry -->|"handler(service, data)"| Port
    Port -. "implements" .-> ConcreteService
    ConcreteService --> SQLite
    SQLite -. "triggers" .-> FTS
```

### Request Lifecycle & Sequence

Every tool invocation follows a strict, defensive pipeline ensuring the stdio connection never crashes:

```mermaid
sequenceDiagram
    participant A as Agent (Client)
    participant T as StdioServerTransport
    participant S as MuninnServer
    participant R as TOOL_REGISTRY
    participant V as Zod Validator
    participant M as IMemoryService

    A->>T: JSON-RPC CallToolRequest (name, arguments)
    T->>S: requestHandler(CallToolRequestSchema)
    alt Unknown Tool Name
        S-->>T: { isError: true, content: ["Error: Unknown tool ..."] }
    else Known Tool
        Note over S: normalizeArgs(arguments)
        Note over S: Strip __proto__, constructor, prototype
        Note over S: Prune null / undefined
        Note over S: Map snake_case aliases
        S->>V: tool.schema.safeParse(normalizedArgs)
        alt Validation Failed
            Note over S: formatZodErrors(error)
            S-->>T: { isError: true, content: ["Validation error: ..."] }
        else Validation Passed
            S->>R: tool.handler(service, parsed.data)
            R->>M: service[method](data)
            alt Handler Throws
                M-->>S: exception
                S-->>T: { isError: true, content: ["Error: <message>"] }
            else Handler Succeeds
                M-->>S: result
                S-->>T: { content: [{ type: "text", text: JSON.stringify(result) }] }
                Note over S: muninn_bootstrap returns the shared Markdown text directly
            end
        end
    end
    T-->>A: JSON-RPC Response
```

### Port Decoupling (`IMemoryService`)

To maintain clean architectural boundaries and facilitate unit testing with mock implementations, the MCP server depends on the `IMemoryService` port interface rather than the concrete `MemoryService` class:

```ts
export interface IMemoryService {
  readonly currentProject: Project;
  readonly db: Database.Database;
  saveObservation(input: SaveObservationInput): ObservationWithEntities;
  search(options: SearchOptions): SearchResult[];
  getContext(options?: ContextOptions): ObservationWithEntities[];
  diffObservation(key: string, options?: ObservationDiffOptions): ObservationDiffResult;
  revertObservation(key: string, options: RevertObservationOptions): RevertObservationResult;
  linkSymbol(
    inputOrObsId: LinkSymbolInput | string,
    symbol?: SymbolInput | string
  ): { observation: Observation; entity: Entity };
  inspectSymbol(symbol: string, projectId?: string): SymbolInspection | null;
  neighbors(identifier: string, options?: NeighborOptions): SymbolNeighbors | null;
  getStats(projectId?: string): MemoryStats;
  getSessionBrief(options?: SessionBriefOptions): SessionBrief;
  getKernel(options?: KernelOptions): KernelResult;
  syncToDisk(
    targetPath?: string,
    options?: { projectId?: string; allProjects?: boolean }
  ): { path: string; count: number };
  importFromDisk(sourcePath?: string): { imported: number; skipped: number };
  close?(force?: boolean): void;
}
```

- `isMemoryService(obj)`: Runtime type guard verifying that an object satisfies the service interface.
- `createMcpServer(serviceOrOptions?)`: Accepts an instance of `IMemoryService` directly. With options (or no argument), the writable `MemoryService` is created lazily on the first non-bootstrap tool call; `muninn_bootstrap` uses the read-only entry point and does not initialize a database. The service is exposed as `server.service` / `server.memoryService` and can be closed with `server.closeService()`.
- `startMcpServer(options?)`: Returns a lazy handle with the same read-only bootstrap behavior. Accessing the handle's `service` creates the writable service; `closeService()` closes it only if it was created.

### Declarative Tool Registry (`TOOL_REGISTRY`)

Instead of imperative `switch/case` routing, tools are declared in a centralized dictionary adhering to `ToolDefinition`:

```ts
export interface ToolDefinition<
  TSchema extends z.ZodTypeAny = any,
  TOutput = unknown
> {
  name: string;
  description: string;
  schema: TSchema;
  handler: (
    service: IMemoryService,
    input: z.infer<TSchema>
  ) => TOutput | Promise<TOutput>;
}
```

The exported `MUNINN_TOOLS: Tool[]` array is dynamically generated from `TOOL_REGISTRY` using `z.toJSONSchema(tool.schema)`.

### Tool Inventory & Payload Bound Specifications

| Tool | Schema | Bounds & Validation Constraints | Handler Action |
|---|---|---|---|
| `muninn_save` | `MuninnSaveSchema` | - `category`: Enum (`decision`, `convention`, `discovery`, `bugfix`, `architecture`)<br>- `title`: Trimmed string, 1–1,000 chars<br>- `content`: Trimmed string, 1–1,000,000 chars<br>- `topicKey`: Optional trimmed string, max 256 chars<br>- `supersedes` / `supersedes_key`: Optional active key this entry replaces, max 256 chars<br>- `supersedesTopicKey` / `supersedes_topic_key`: Backwards-compatible aliases<br>- `symbols`: Optional array, max 500 items (string or `SymbolSchema`) | `service.saveObservation(input)` |
| `muninn_search` | `MuninnSearchSchema` | - `query`: Trimmed string, 1–2,000 chars<br>- `category`: Optional category enum<br>- `limit`: Optional integer, 1–500, default: 10<br>- `allProjects`: Optional boolean<br>- `includeSuperseded` / `include_superseded`: Optional boolean, default `false`<br>- `includeShadowed` / `include_shadowed`: Optional boolean, default `false` (shows shadowed globals marked with `shadowed: true` + `shadowedBy`; implies `includeGlobal`)<br>- `asOf` / `as_of`: Optional `YYYY-MM-DD` or ISO 8601 timestamp reconstructing the active state and recency clock at T<br>- `recencyHalfLifeDays` / `recency_half_life_days`: Optional positive number (default 90)<br>- `explain`: Optional boolean adding `bm25`, `keyBoost`, `recencyFactor` per result (score always returned) | `service.search(input)` |
| `muninn_context` | `MuninnContextSchema` | - `limit`: Optional integer, 1–500, default: 20<br>- `category`: Optional category enum<br>- `topicKey`: Optional trimmed string, max 256 chars<br>- `allProjects`: Optional boolean<br>- `includeSuperseded` / `include_superseded`: Optional boolean, default `false`<br>- `includeShadowed` / `include_shadowed`: Optional boolean, default `false`; implies `includeGlobal` | `service.getContext(input)` |
| `muninn_link_symbol` | `MuninnLinkSymbolSchema` | - `observationId`: Trimmed string, min 1 char<br>- `symbol`: String (min 1 char) or `SymbolSchema` object | `service.linkSymbol(input.observationId, input.symbol)` |
| `muninn_stats` | `MuninnStatsSchema` | - `allProjects`: Optional boolean (default: false) | `service.getStats(allProjects ? undefined : currentProject.id)` |
| `muninn_inspect_symbol` | `MuninnInspectSymbolSchema` | - `symbol`: Trimmed string, 1–2,000 chars<br>- `projectId` / `project_id`: Optional trimmed string | `service.inspectSymbol(symbol, projectId)` returning symbol definition, file location, incoming/outgoing dependencies, a bounded depth-1 neighbor traversal, and linked observations |
| `muninn_bootstrap` | `MuninnBootstrapSchema` | - `paths`: Optional array of 1–20 trimmed path strings (max 4,096 chars each)<br>- `budgetChars` / `budget_chars`: Optional positive integer, max 20,000, default 8,000, or `"all"` for the complete brief<br>- `all`: Optional boolean shorthand for `budgetChars: "all"`<br>- `expandGraph` / `expand_graph`: Optional boolean, default `true`<br>- `includeShadowed` / `include_shadowed`: Optional boolean, default `false` (shows shadowed global preferences marked `shadowed by project`)<br>- `asOf` / `as_of`: Optional `YYYY-MM-DD` or ISO 8601 timestamp reconstructing the brief at T | Read-only `readSessionBrief` (default server) or `service.getSessionBrief` (injected service); returns the shared Markdown directly rather than JSON |
| `muninn_kernel` | `MuninnKernelSchema` | - `budget`: Optional positive integer tokens (`ceil(chars/4)`), default 2,000<br>- `asOf` / `as_of`: Optional `YYYY-MM-DD` or ISO 8601 timestamp reconstructing the active state at T | `service.getKernel({ budget, asOf }).markdown`; returns the budgeted, deterministic Markdown kernel directly rather than JSON |
| `muninn_handoff` | `MuninnHandoffSchema` | `action`: `checkpoint` | `end` | `status` | `close` | `list` | `history` | `search` | `show`; goal and state validated when writing | `service.saveHandoff` / `getActiveHandoff` / `listHandoffs` / `searchHandoffs`; renders or searches the continuity record (§8.3) |
| `muninn_project` | `MuninnProjectSchema` | `action`: `status` | `list` | `use` | `index`; optional `path`, `full` | Server-level handler: `use` pins the project and reopens the service, `index` refreshes the graph (§8.5) |
| `muninn_explore` | `MuninnExploreSchema` | `question`, optional `paths`, `budget`, `limit` | `buildExplore`: budgeted Markdown with source, callers, callees and related decisions (ADR-23) |
| `muninn_graph` | `MuninnGraphSchema` | `query`: node | callers | callees | impact | implementations | imports | cycles | tests | files; `target`, `depth`, `limit` | Bounded graph queries over the `code_*` tables |
| `muninn_code_search` | `MuninnCodeSearchSchema` | `query`, optional `language`, `kind`, `limit` | FTS5 symbol search |
| `muninn_diff` | `MuninnDiffSchema` | - `key`: Trimmed string, 1–256 chars<br>- `from` / `to`: Optional trimmed string (`vN`, full id or unique id prefix)<br>- `category`: Optional category enum<br>- `scope`: Optional `project` or `global` | Read-only `service.diffObservation(key, { from, to, category, scope })`, returning the same JSON diff object as `muninn memory diff --json` |
| `muninn_verify_contract` | `MuninnVerifyContractSchema` | - `files`: Optional array of strings or single string (transformed to array), max 500 items, 1–1,000 chars per path<br>- `projectRoot` / `project_root`: Optional trimmed string (enforced inside permitted project root)<br>- `configFile` / `tsconfig` / `config_file`: Optional explicit tsconfig path, contained to the project root | `verifyTypeScriptContracts(targetRoot, files, { configFile })` returning `{ valid, errorsCount, diagnostics, summary, truncated, environment, configFiles }` with line/column locations and visual code snippets |

#### Symbol Schema Refinement (`SymbolSchema`)

Entity symbols accept string shorthands or structured objects. `SymbolSchema` enforces `.refine()`:

```ts
export const SymbolSchema = z
  .object({
    name: z.string().trim().nullish(),
    filePath: z.string().trim().nullish(),
    file_path: z.string().trim().nullish(),
    identifier: z.string().trim().nullish(),
    type: z.enum(["file", "function", "class", "interface", "module"]).nullish(),
    entity_type: z.enum(["file", "function", "class", "interface", "module"]).nullish(),
    id: z.string().trim().nullish(),
  })
  .passthrough()
  .refine(
    (s) => Boolean(s.name || s.identifier || s.filePath || s.file_path),
    { message: "Symbol must provide at least one of name, identifier, or filePath" }
  );
```

Zod only validates the shape. `saveObservation` / `linkSymbol` then resolve every symbol through
`resolveSymbolForStorage` (§2.1): objects, `file::name` strings and file paths are accepted, while a
bare name (or an object without `filePath`) must resolve to exactly one indexed symbol or the call
fails with a tool error (`isError: true`) naming `{ name, filePath, type }` and `file::name`. This
prevents MCP saves from creating ghost `module` entities with `file_path = 'unknown'`.

### Security Hardening & Robustness

1. **Prototype Pollution Hardening**:
   - `normalizeArgs` explicitly filters out `__proto__`, `constructor`, and `prototype` keys during object iteration.
   - Prevents untrusted model payloads from mutating JavaScript runtime prototypes.
2. **Nullish Argument Pruning & Serialization Normalization**:
   - LLMs frequently serialize optional omitted tool fields as explicit `null` or `undefined`.
   - `normalizeArgs` strips nullish entries before passing to Zod schemas, preventing unintended validation rejections.
3. **Snake_Case Alias Translation**:
   - Seamlessly remaps `topic_key` -> `topicKey`, `observation_id` -> `observationId`, `all_projects` -> `allProjects`, `project_id` -> `projectId`, `project_root` -> `projectRoot`, `supersedes_topic_key` -> `supersedesTopicKey`, `include_superseded` -> `includeSuperseded`, and `file` -> `files`.
4. **Defensive Argument Extraction**:
   - Argument access and normalization are wrapped in `try...catch` within the tool call request handler, ensuring malformed non-object JSON payloads cannot throw unhandled exceptions.
5. **Human-Readable Error Formatting (`formatZodErrors`)**:
   - Recursively maps Zod validation issues to path-prefixed messages (`category: Invalid enum value`, `title: Observation title is required`).
6. **Graceful Transport Isolation**:
   - All tool errors return `{ isError: true, content: [{ type: "text", text: ... }] }` without dropping or terminating the JSON-RPC stdio transport stream.
7. **Fatal Error Safety Net**:
   - In `MemoryService.search()`, unexpected database disk I/O or corruption errors (`SQLITE_CORRUPT`, `SQLITE_IOERR`, `SQLITE_FULL`, `SQLITE_CANTOPEN`) are logged with `console.error` and rethrown, while non-fatal search query failures log warnings and return empty results.

### Server Lifecycle & Entrypoints

- **`createMcpServer(serviceOrOptions?)`**: Instantiates `@modelcontextprotocol/sdk` `Server`, registers `ListToolsRequestSchema` and `CallToolRequestSchema` handlers, and binds the `IMemoryService` instance.
- **`startMcpServer(options?)`**: Instantiates `BoundedStdioServerTransport` — a `StdioServerTransport` subclass whose `send()` races the SDK write against a 5 s deadline (`MCP_WRITE_TIMEOUT_MS`) and an output-stream error, so a broken pipe **rejects** the pending request instead of awaiting a `'drain'` that never arrives (REQ-30 / AC-30.3) — creates the server, and establishes the stdio connection. Used by the CLI runner (`muninn mcp run`).

## 4. Muninn Memory Engine — CLI Commands & Stdio Runner Architecture

The CLI interface for Muninn memory (`src/commands/memory.ts`) connects human developers and terminal workflows to `MemoryService` and the `startMcpServer` runner without requiring agent tooling or MCP client configurations.

### Command Routing & CLI Parsing Architecture

CLI routing in `src/cli.ts` dispatches top-level commands to their respective subsystems. The
0.3 commands (`seed`, `index`, `graph`, `project`, `migrate`, `handoff`, `end-session`, `doctor`,
`snapshot`, `restore`, `hook`, `hooks`) live in their own modules under `src/commands/` and follow the
same pattern; `muninn --help` prints the authoritative list.

```mermaid
flowchart TD
    CLI["cli.ts parseArgs(argv)"] --> DISPATCH{"_command"}
    DISPATCH -- "memory" --> MEM["handleMemoryCommand(subcommand, args, positionals)"]
    DISPATCH -- "mcp" --> MCP["handleMcpCommand(subcommand, args)"]
    DISPATCH -- "check" --> CHK["handleCheckCommand(files, args)"]
    DISPATCH -- "setup" --> SETUP["handleSetupCommand(args)"]
    DISPATCH -- "index / graph / seed" --> GRAPH["graph.ts / seed.ts"]
    DISPATCH -- "project / migrate" --> PROJ["project.ts"]
    DISPATCH -- "handoff / end-session" --> HO["handoff.ts"]
    DISPATCH -- "doctor / snapshot / restore / hook(s)" --> AUX["doctor.ts / snapshot.ts / hook.ts / hooks.ts"]

    MEM --> SUBCMD{"subcommand"}
    SUBCMD -- "init" --> INIT["new MemoryService / ensureProject"]
    SUBCMD -- "search" --> SRCH["MemoryService.search() (BM25)"]
    SUBCMD -- "diff / revert" --> VER["MemoryService.diffObservation() / revertObservation()"]
    SUBCMD -- "sync" --> SYNC["MemoryService.syncToDisk() / importFromDisk()"]
    SUBCMD -- "index" --> IDX["indexFilesIntoMuninn()"]
    SUBCMD -- "brief" --> BRIEF["readSessionBrief() (read-only Markdown)"]
    SUBCMD -- "kernel" --> KERNEL["MemoryService.getKernel() (token-budgeted Markdown)"]
    SUBCMD -- "help / unknown" --> USAGE["printMemoryUsage()"]

    MCP --> MCPSUBCMD{"subcommand"}
    MCPSUBCMD -- "run" --> RUN["startMcpServer() + Stdio Keepalive"]
    MCPSUBCMD -- "help / unknown" --> MCPUSAGE["printMcpUsage()"]

    CHK --> CHKRUN["verifyTypeScriptContracts(projectRoot, files)"]

    SETUP --> SETUPAGENTS["resolveMcpPaths() / getJsonTargetStatus() / setupJsonTarget()"]
    SETUP --> SETUPTOML["getTomlTargetStatus() / setupTomlTarget()"]
    SETUP --> SETUPRULES["getRulesTargetStatus() / setupRulesTarget()"]
    SETUP --> SETUPPORTABLE["getPortableStatus() / setupPortable()"]
```

### Argument Parser Enhancements (`parseArgs`)

1. **Multi-Positional Capture (`_positionals`)**:
   - Rather than retaining only the first non-command token in `_positional`, `parseArgs` populates `_positionals: string[]`.
   - The first positional argument after the command name determines the subcommand (`init`, `search`, `sync`, `index`, `run`), while remaining entries (`positionals.slice(1)`) are forwarded as positional arguments (such as search queries or file paths).
2. **Boolean Flag Protection (`BOOLEAN_FLAGS`)**:
   - A dedicated `Set` flags boolean parameters: `-h`, `--help`, `-v`, `--version`, `--import`,
     `--json`, `--quiet`, `--force`, `--dry-run`, `--status`, `--portable`, `--no-portable`,
     `--no-rules`, `--list`, `--no-marker`, `--purge`, `--close`, `--full`, `--global`, `--watch`,
     `--no-treesitter`, `--unknown` and `--orphans`.
   - For any flag in `BOOLEAN_FLAGS`, the parser assigns `true` immediately without consuming the next token, preventing flags like `--import` from consuming subsequent positional file paths. Flags outside the set (`--db`, `--project`, `--home`, `--agent`, etc.) consume the next non-flag token as their value.
   - `--json` is honored by `seed`, `index`, `graph`, `project`, `migrate`, `doctor`, `hook` and `hooks`; `--quiet` is accepted by the parser but has no behavior yet. `--list`, `--agent`, `--project`, `--portable`, `--no-portable`, `--no-rules`, `--status`, and `--dry-run` are handled by `handleSetupCommand`.
3. **Keyword Disambiguation & Anti-Shadowing**:
   - By partitioning command arguments through `_positionals`, user search queries matching subcommands (e.g. `muninn memory search search`) and filenames matching subcommands (e.g. `muninn memory sync sync`) are parsed without routing ambiguity or argument swallowing.
4. **Numeric-Looking Values**:
   - A token beginning with `-` is still accepted as a flag value when it is a number (for example `--limit -1`), while other `-`-prefixed tokens remain flags.

### Subcommand Implementations (`src/commands/memory.ts`)

#### 1. `muninn memory init`
- **Purpose**: Creates the SQLite database file and verifies that tables and triggers are ready.
- **Workflow**:
  - Accepts `--db <path>` and `--project <path>` (or `--root <path>`).
  - Instantiates `MemoryService({ dbPath, projectRoot })`.
  - Verifies project association via `service.currentProject`.
  - Outputs formatted green status badge and summary:
    ```
    ✔ Muninn memory database initialized
      Database: /path/to/.muninn/projects/<uid>/memory.db
      Project:  example-project (/path/to/project)
      Status:   Tables ready
    ```
  - Calls `service.close?.()` in a mandatory `finally` block to release file locks.

#### 2. `muninn memory search <query>`
- **Purpose**: Searches stored observations with the explainable BM25 + topic-key + recency ranking
  over FTS5 (§2).
- **Workflow**:
  - Resolves query from `positionals[0]` or `--query <text>`.
  - If query is absent or empty whitespace: prints `chalk.red("Error: Search query is required.")` and sets `process.exitCode = 1`.
  - Filters by `--category` and `--limit` (floors fractional numbers via `Math.floor`, falling back to `10` on negative or invalid limits).
  - `--global` includes the global store; `--all-scopes` implies `--global` and also shows global entries shadowed by a project entry, marked `(shadowed by project)`.
  - `--as-of <YYYY-MM-DD|ISO>` reconstructs the temporal state and recency clock at T (see §3c);
    `--recency-half-life <days>` overrides the 90-day default; `--explain` adds `bm25`, `keyBoost`,
    `recencyFactor` and `score` per result. `--json` always includes `score` and `asOf` when
    requested, plus the explanation fields with `--explain`.
  - Queries `service.search({ query, category, limit, includeGlobal, includeShadowed, asOf, recencyHalfLifeDays, explain })`.
  - Formats output with ANSI styling:
    - Bold category badge: `[DECISION]`, `[CONVENTION]`, `[BUGFIX]`, `[ARCHITECTURE]`, `[DISCOVERY]`
    - Observation title and final score: `(score: 0.123)`
    - With `--explain`: a dim line with `bm25:`, `keyBoost:`, `recencyFactor:` and `score:`
    - Topic key (when present): `Topic: <key>`
    - Flattened content snippet clamped to 150 characters with trailing `...`
    - Code symbol linkages: `Symbols: <path1>, <path2>`
  - Invalid dates or recency half-lives print a clear error and set `process.exitCode = 1`.
  - Guarantees database closure in `finally`.

#### 2a. `muninn memory save`
- **Purpose**: Appends an observation from the terminal, including an explicit supersession.
- **Workflow**:
  - Requires `--category`, `--title` and `--content`; accepts `--key`, `--supersedes`,
    `--scope project|global`, `--symbols a,b|<json>`, `--agent`, `--session`, `--tags a,b`,
    `--files a,b` and `--json`.
  - `--symbols` accepts a comma-separated list of `file::name`/file-path/bare names or a JSON
    array/object of symbol inputs; both go through the same strict `resolveSymbolForStorage`
    validation as MCP (§2.1).
  - Calls `service.saveObservation({ category, title, content, topicKey, supersedes, scope, symbols, ... })`.
  - A bare value flag (`--supersedes` followed by no value) is a usage error rather than a silently
    ignored option. Duplicate active keys, invalid supersessions and unresolved/ambiguous symbols
    surface the service error and set `process.exitCode = 1`; nothing is written.
  - Human output prints the new id and key and, when present, the predecessor id; `--json` prints the
    complete returned observation.

#### 2b. `muninn memory list`
- **Purpose**: Reads current memory or one key's complete version chain.
- **Workflow**:
  - Default: `service.listObservations({ key?, category?, scope, limit? })` returns active rows only,
    each marked `is_current`; the CLI prints a visible `(current)` marker.
  - `--history <key>`: `service.getObservationHistory(key, { category?, scope? })` returns the chain
    oldest first; the CLI prints each entry's timestamp, category, title, id, scope, status, and the
    `supersedes` / `superseded_by` links. Only the active row is marked `(current)`.
  - `--scope` accepts `project` (default), `global`, or `all`; `--limit` is a positive integer.
  - `--as-of <YYYY-MM-DD|ISO>` lists the rows active at T (including temporal scope precedence and,
    for `--history`, the chain up to T). Human headers mention the as-of value; `--json` results
    carry `asOf` per item (and top-level/entries for history).
  - `--json` prints the service result (an array for the default listing, `{ key, category, entries }`
    for history). Unknown keys print an explanatory message instead of failing.

#### 2c. `muninn memory diff <key>`
- **Purpose**: Read-only unified diff between two versions of one key.
- **Workflow**:
  - Resolves the chronological chain for `(key, category, scope)` from `supersedes` and
    `superseded_by` (the category is inferred when the key belongs to one category; a key shared by
    several categories requires `--category`). Entries are numbered `v1...vN` oldest first.
  - Defaults to `from = v(N-1)` and `to = vN`; `--from` and `--to` accept `vN`, a full id or a
    unique id prefix. A missing key, missing version, ambiguous prefix, single-element chain or
    contradictory selector fails with exit code 1.
  - Prints the change summary (only title, only content, both, or nothing) and a unified diff with
    `--- v2 (id)` / `+++ v3 (id)` headers; title and content hunks are labelled separately.
  - `--json` returns `{ key, category, scope, from: { id, version, created_at, title, content }, to:
    { ... }, titleChanged, contentChanged, diff }`; `diff` is an empty string when nothing changed.

#### 2d. `muninn memory revert <key> --to <id|vN>`
- **Purpose**: Restore an earlier version append-only.
- **Workflow**:
  - Since `MemoryService.revertObservation` resolves the same chain and fails when the chain has
    zero or multiple active observations, direct `supersedes` chains stay unambiguous.
  - When the destination is already active, or when the single active entry already has the
    destination title and content, the command is an informative no-op with exit code 0, which makes
    repeated reverts idempotent.
  - Otherwise it saves a new active observation with the destination title, content, category,
    scope and tags, sets `supersedes` to the current active version, and retires the previous active
    row through the normal supersession path. Nothing is deleted or rewritten.
  - `--reason` is stored as a visible `revert-reason: <text>` tag on the new observation (with
    `agent: "muninn-revert"` provenance) and printed in the CLI; the restored title and content stay
    byte-identical to the destination version. Human `muninn memory list --history <key>` prints an
    `agent:` / `tags:` line when either is present, and human `muninn memory diff` prints
    `Revert reason: ...` when the destination version carries the tag. `--json` prints the service
    result object.

#### 2e. `muninn memory promote <key> [--category <cat>] [--reason <text>] [--json]`
- **Purpose**: Copies the active project entry for `(key, category)` to the global store.
- **Workflow**:
  - Resolves the single active project entry for the key; multiple project categories require
    `--category`; zero or more than one active project entry in the chosen category is an error.
  - Copies title, content and tags unchanged (without rewriting the text) and keeps the project
    entry active. The global entry records `promoted-from: project:<project id>` and
    `agent: "muninn-promote"`; `--reason` adds a `promote-reason: <text>` tag.
  - When an active global entry exists for `(key, category)`, it is superseded append-only through
    the normal save path (global chain `v1 → v2`); if its title, content and tags already match the
    promoted payload, the command is an informative no-op. Ambiguous global categories (for the
    same key in another category) also require `--category` instead of mixing chains; multiple
    active global entries in the same category are a conflict.
  - `--json` prints the service result (`key`, `category`, `source`, `changed`, `observation`,
    `superseded`, `reason`, `message`); human output prints a green success line or the no-op
    message.

#### 2f. `muninn memory entity prune [--unknown] [--dry-run] [--json]` and `entity list [--orphans] [--json]`

- **Purpose**: Inspect and safely remove ghost entities left by older bare-symbol saves.
- **Candidate rule (`src/service/entity-maintenance.ts`)**: `findGhostEntities(db, projectId)` selects
  entities of the current project whose `file_path` is `unknown`, empty/whitespace or NULL, and that
  have no counterpart in the indexed graph (`code_symbols.qualified_name` or `code_files.path`) for
  that project. Entities with a concrete `file_path`, and placeholder-path entities whose identifier
  exists in the indexed graph, are never candidates.
- **Prune workflow**: `MemoryService.pruneGhostEntities({ dryRun? })` runs transactionally, deletes
  the candidate entities, and explicitly removes their `observation_entities` rows and
  `entity_dependencies` edges (counting each deletion). `--dry-run` reports the same candidates and
  would-delete counts without writing; repeated runs are idempotent (`matched: 0`). `--unknown` is
  accepted as the explicit form of the default filter.
- **Output**: `--json` returns `{ dryRun, projectId, matched, deleted, observationLinksDeleted,
  dependencyLinksDeleted, entities: [{ id, project_id, entity_type, identifier, file_path,
  observation_links, dependency_links }] }`; human output lists identifiers, types, file paths, ids
  and link counts with a dry-run reminder.
- **List**: `muninn memory entity list [--orphans] [--json]` prints all project entities, or only the
  ghost candidates with `--orphans`/`--unknown`.

#### 3. `muninn memory sync [--import]`
- **Purpose**: Exports observations to the portable `memories.jsonl` or imports them from an existing `.jsonl` file.
- **Workflow**:
  - Resolves target path from `--file <path>` or positional argument; defaults to `$MUNINN_HOME/projects/<uid>/memories.jsonl`.
  - **Export Mode** (default):
    - Invokes `service.syncToDisk(filePath)`.
    - Outputs `Synced N memories to <path>.`
  - **Import Mode** (`--import`):
    - Invokes `service.importFromDisk(filePath)`.
    - Outputs `Imported N memories (skipped M duplicates) from <path>.`
  - Guarantees database closure in `finally`.

#### 4. `muninn memory index [files...]`
- **Purpose**: Extracts AST symbols and topological dependencies from TypeScript/JavaScript files and indexes them into Muninn's `entities` and `entity_dependencies` database tables.
- **Workflow**:
  - Accepts optional list of target files or recursively discovers all source files in the project via `findSourceFiles(root)`.
  - Accepts `--project <path>` and `--db <path>` options.
  - Instantiates `MemoryService({ dbPath, projectRoot })`.
  - Invokes `indexFilesIntoMuninn(service, targetFiles, { projectRoot: root })`.
  - Validates paths against path traversal, checks supported extensions, enforces 2MB size limit, parses ASTs in-memory, and writes symbols and dependencies in a single atomic SQLite transaction with zombie entity pruning.
  - Outputs formatted green status badge and summary:
    ```
    ✔ Indexed N file(s) (X symbol(s), Y dependency link(s)) into Muninn memory.
    ```
  - Calls `service.close?.()` in a mandatory `finally` block to release file locks.

#### 5. `muninn memory brief [--project <path>] [--paths a,b] [--budget <n>|all] [--all] [--as-of <YYYY-MM-DD|ISO>]`

- **Purpose**: Prints the same bounded, deterministic session brief as the library and MCP tool.
- **Workflow**:
  - Parses comma-separated `--paths` (at most 20) and an optional `--budget`: a positive integer
    (maximum 20,000; the service default is 8,000) or `all`. `--all` is the boolean shorthand for
    `--budget all`. `--all-scopes` includes shadowed global preferences marked `(shadowed by
    project)`. `--as-of` reconstructs the brief at T (see §3c); `--json` prints the structured
    brief with top-level `asOf`.
  - Calls `readSessionBrief({ dbPath, projectRoot, paths, budgetChars, asOf })` directly, without
    constructing a writable `MemoryService`.
  - Prints exactly `brief.markdown` to stdout. Missing/corrupt databases produce an empty,
    explanatory brief instead of an error; path escapes, excessive paths, invalid budgets and
    invalid as-of values set `process.exitCode = 1`.

#### 5a. `muninn memory kernel [--budget <n>] [--project-only] [--stats] [--as-of <YYYY-MM-DD|ISO>] [--json]`

- **Purpose**: Prints the deterministic, token-budgeted memory kernel for prompt injection (§2.10).
- **Workflow**:
  - `--budget` is a positive integer number of estimated tokens (`ceil(chars/4)`), default 2,000;
    zero, negative, fractional or non-numeric values print a clear error and set exit code 1.
    `--project-only` excludes the global store, `--as-of` reconstructs the active state at T, and
    `--stats` adds `fullTokens`/`savedTokens` to `--json`.
  - Prints the kernel Markdown (`<!-- muninn kernel v1 ... -->` header, stats comment, summarized
    handoff, selected entries with `[truncated]` word-boundary cuts) or with `--json` the exact
    payload `{ budget, usedTokens, entries, truncated, omitted }` (plus `asOf` when requested and
    stats fields with `--stats`). Output tokens never exceed the budget.

#### 6. `muninn mcp run`
- **Purpose**: Spawns and manages the long-running Model Context Protocol stdio server process.
- **Workflow**:
  - Accepts optional `--db <path>` and `--project <path>`.
  - Invokes `startMcpServer({ dbPath, projectRoot })`.
  - **Stdout Silence Guarantee**: Emits zero startup logs or banners to `stdout` to avoid corrupting MCP JSON-RPC frames.
  - **Lifecycle Management** (REQ-30 / AC-30.3):
    - Keeps the Node/Bun process alive via an unresolved `Promise<void>`.
    - Monitors `transport.onclose`, bridges `process.stdin` `'end'`/`'close'` to the same `done()` shutdown path — the SDK transport only observes `'data'`/`'error'`, so without this a parent disconnect is invisible and the server would run forever — and registers signal listeners for `SIGINT` and `SIGTERM`.
    - Installs a `process.stdout` `'error'` handler that logs the EPIPE to `stderr` and turns it into a clean shutdown instead of an unhandled crash mid-response, a no-op `process.stderr` `'error'` handler, and a `server.onerror` logger for protocol failures.
    - On termination, safely shuts down `MemoryService` and closes `MuninnServer` in a `finally` block before exiting.

#### 7. `muninn setup [--list] [--agent <id|all|id,id>] [--project <path>] [--home <path>] [--portable|--no-portable] [--no-rules] [--force] [--dry-run] [--status] [--init]`

- **Purpose**: List, install, or diagnose Muninn's portable configuration, the JSON-format
  destinations, the Codex TOML destination, and per-agent rules in the 9-destination catalog:
  a marked block for shared files and a dedicated file where the catalog declares a native slot
  (`.claude/rules/muninn.md`, `.windsurf/rules/muninn.md`). See §7
  and [`plan.md`](./plan.md).
- **Workflow**:
  - `--home <path>` overrides the OS home directory (useful for tests); a missing value is a usage
    error. `--project <path>` supplies the project root and defaults to the current directory for
    status/setup.
  - `--list` prints IDs, labels, formats, resolved/templated MCP paths, and rules paths, then returns
    before any writer or inspection. It rejects combinations with `--status`, `--dry-run`, `--force`,
    `--agent`, and `--no-portable`.
  - `--components mcp,rules,portable|all` selects what is installed (default all); `--no-rules` and
    `--no-portable` narrow the same selection, an empty or unknown selection is a usage error, and
    hooks are never installed by `setup`. Status reports exactly the selected components.
  - `--agent` parses one ID, `all`, or a comma-separated list, deduplicates in catalog order, and reports
    unknown IDs with the valid list and exit code 1. Without `--agent`, normal setup handles only the
    portable destination and leaves rules files unread and unwritten. With a selection, setup processes
    the selected JSON and Codex TOML targets, installs rules unless `--no-rules` is supplied, and
    includes the portable unless `--no-portable` is supplied; `--no-portable` without a selection, or
    `--no-portable --no-rules` without a selection, is invalid.
  - `--status` inspects the selected agents, or all agents without a selection, plus the portable by
    default. It continues after per-target errors, reports every state/path, and exits 1 if any
    destination is malformed or protected. It never writes or creates directories/temporaries.
  - `--init` initializes project memory before any MCP/rules write through the shared
    `initializeProjectMemory` path used by `memory init`: default `MUNINN_HOME` (or `--home`), the
    project registry entry and the `.muninn/project.json` marker for a real project directory.
    Existing memory and markers are preserved, and `--dry-run --init` reports the intended
    initialization without creating files.
  - Normal/dry-run execution calls `setupJsonTarget` or `setupTomlTarget` per config file, then
    `setupRulesTarget` once per unique resolved rules path, then `setupPortable` for the portable row.
    It stops at the first fatal file error while retaining earlier writes. `--dry-run` reports the same
    intended outcomes without touching the filesystem; `--force` replaces conflicting entries or stale
    legacy rules blocks.
  - Codex uses `setupTomlTarget`: it structurally merges `[mcp_servers.muninn]`, preserves unrelated
    TOML tables, keys, comments, and formatting where feasible, and reports malformed documents with
    their path and cause without writing. `--status` reports the same TOML states and continues
    inspecting the remaining destinations after an error.
  - Status reports selected rules files after the MCP destinations and before the portable row,
    aggregates rules path/marker errors across all applicable files, and exits 1 if any are fatal.
  - Selected agent binaries are probed in `PATH`; a missing binary emits a sanitized `not installed`
    warning but never changes the exit code or prevents configuration. Installation is not inferred
    from the presence of a config file.
  - Prints a per-file MCP report (`Path`, `Format`, `State`, `Outcome`, `Changed`, dry-run note), a
    separate per-file rules report identifying all agents sharing that file, and sets exit code 1 on
    `Outcome: failed`.

### Timeline Command (`src/commands/timeline.ts`)

#### `muninn timeline [--type ...] [--scope ...] [--order ...] [--limit ...] [--json]`

- **Purpose**: Prints the derived chronological feed from observations, handoffs and supersessions.
- **Workflow**:
  - Validates `--type` (`observation`, `handoff`, `supersession`, `all`) and `--scope` (`project`,
    `global`, `all`), `--order` (`asc`, `desc`) and a positive `--limit`.
  - Calls `service.getTimeline({ type, scope, order, limit })`; the service reads the project store
    and, for global/all scope, the global store read-only.
  - Human output prints one line per event: timestamp, type, scope, sanitized summary and the origin
    id plus `replaces` when the event is a supersession. `--json` prints only the event array.
  - Creates no table and writes no rows.

### TypeScript Contract Verification Command (`src/commands/check.ts`)

#### `muninn check [files...] [--project <path>] [--tsconfig <path>]`
- **Purpose**: Static verification of TypeScript execution contracts and type consistency via the TypeScript Compiler API without compiling or emitting JavaScript files.
- **Workflow**:
  - Parses target files from positionals or checks the entire project root.
  - Resolves project root via `--project <path>`, `--root <path>`, or `process.cwd()`.
  - Passes `--tsconfig` as the explicit `configFile` override; without it each target selects its
    nearest including config (test files prefer `tsconfig.test.json`/`tsconfig.spec.json`).
  - Invokes `verifyTypeScriptContracts(projectRoot, targetFiles, { configFile })`.
  - Prints `Summary: TSxxxx ×N, ...` from `result.summary` before the diagnostics. The service caps
    the returned diagnostics at 25; the CLI prints `+N more diagnostic(s) omitted` when
    `result.truncated`. Environment diagnostics print as `[ENV] ERROR · ENVIRONMENT`.
  - **Pass Path** (`result.valid === true`):
    - Prints green status: `✔ TypeScript contracts verified: 0 errors (N diagnostic(s)).`
    - If non-error diagnostics (warnings or suggestions) exist, prints the summary, formatted
      location details and visual code snippets.
  - **Fail Path** (`result.valid === false`):
    - Prints bold red header: `✖ TypeScript contracts check failed with N error(s):` followed by the
      code summary.
    - Prints each returned diagnostic with file path, line, character, error code (e.g. `[TS2322]`),
      category, message, and visual caret underline snippet.
    - Sets `process.exitCode = 1` for terminal automation and CI pipelines. An environment-only
      failure still exits 1 (soft fail-closed), but reports one actionable `ENV` diagnostic.

### Error Handling & Process Exit Protocol

To avoid truncating output and to keep the module importable by tests:
- Validation errors and unknown subcommands set `process.exitCode = 1` rather than invoking immediate `process.exit(1)`.
- `src/cli.ts` only runs `main()` when the module is the process entry point, detected by comparing `realpathSync(process.argv[1])` with `realpathSync(fileURLToPath(import.meta.url))`. Importing the module never parses arguments or exits.
- A rejected `main()` is reported on stderr as `muninn: <message>` and sets `process.exitCode = 1`; the process is allowed to exit naturally.

## 5. Verified Execution Contracts via TypeScript Compiler API

Static verification of code contracts is implemented in `src/contracts/compiler.ts`. Instead of shelling out to `tsc` or `bun build` as a child process, Muninn embeds the TypeScript Compiler API directly within the Node/Bun runtime. This provides low-latency, in-process diagnostic extraction, structured error objects, and deterministic report formatting.

### Architectural Motivation & Core Principles

1. **Zero Subprocess Overhead**: Spawning external CLI processes introduces process startup latency, terminal stream parsing fragility, and IPC overhead. In-process compilation via `ts.createProgram` evaluates ASTs directly in the caller's Node/Bun runtime.
2. **Deterministic Pre-Emit Diagnostics**: Uses `ts.getPreEmitDiagnostics(program, sourceFile)` to intercept semantic, syntactic, and structural errors before any emission stage.
3. **No Artifact Side-Effects**: Always enforces `noEmit: true` so that verifying contracts never touches the disk, generates build artifacts, or invalidates git working trees.
4. **Sandboxed & Fail-Closed**: Target files and configuration files are strictly bounded within `projectRoot`. Missing target files or invalid configuration files fail closed immediately.
5. **Report Formatting for Orchestrators**: `formatDiagnosticsReport` produces machine-parsable Markdown with verdict markers (`### Overall gate: 🔴\n🛑 BLOCKED: ...`). An embedding orchestrator can feed that report into its own fix loop; this package only exports the formatter and the CLI output.

### Configuration Discovery & Containment (`loadConfigFile`)

Configuration discovery is per target and never leaves the project root:

- **Root-only compatibility helper**: `loadProjectConfig(projectRoot)` keeps the historical
  `tsconfig.json`-at-the-root behavior for API consumers.
- **Per-target selection**: the new `loadConfigFile(configPath)` parses one config (with
  `configFileName` passed so `extends` resolves correctly) and sets `options.configFilePath`, which
  makes type-library resolution follow the config directory instead of the process cwd.
- **Candidate chain**: starting at the target's directory and walking up to the project root, a test
  file (`.test.`, `.spec.`, `__tests__/`) considers `tsconfig.test.json`/`tsconfig.spec.json` before
  `tsconfig.json`; every other file considers only `tsconfig.json`.
- **The config that actually includes the target wins**: candidates are parsed (cached per run) and
  `parsed.fileNames` is checked. This makes solution references/monorepos choose the package config
  that owns the file even when the root config is a solution stub. A test config that includes the
  target wins over the standard config; otherwise the nearest including config wins; the nearest
  candidate is the fallback. A malformed nearest config stays selected so its error is reported.
- **Override**: `verifyTypeScriptContracts(..., { configFile })` (CLI `--tsconfig`, MCP
  `configFile`/`tsconfig`/`config_file`) always wins. Overrides outside the project root fail with
  `TS6054`; missing overrides fail with `TS6053`.
- **Safe fallback**: without a config, `DEFAULT_COMPILER_OPTIONS` applies (ES2022, NodeNext, strict,
  `esModuleInterop`, `skipLibCheck`, `allowJs`, `noEmit`).
- **Fail-closed parse errors**: malformed configs return their diagnostics instead of compiling.
  `TS18003` ("no inputs") is ignored because a solution-style config is completed by the targets.

### Target File Resolution & Traversal Containment (`resolveTargetFiles`)

Path validation protects against directory traversal and non-existent targets:

- **Path Traversal Guard (`SEC-001`)**: `TS6054` when the target or an override is outside the root.
- **File Existence Guard (`REV-003`)**: `TS6053` for a missing target or override file.

### Compilation, Environment Classification and Output Caps

```mermaid
flowchart TD
    A["verifyTypeScriptContracts(projectRoot, files?, {configFile?})"] --> B["resolveTargetFiles()"]
    B -- invalid --> ERR["TS6053/TS6054 failure"]
    B -- valid --> C["selectConfigForTarget() or override"]
    C --> D["Group targets by config"]
    D --> E["rootNames = config.fileNames + targets"]
    E --> F["resolve types; remove unresolved entries"]
    F --> G["ts.createProgram(rootNames, effective options)"]
    G --> H["options/global + per-target syntactic/semantic diagnostics"]
    H --> I{"environment degraded?"}
    I -- yes --> J["remove ambient candidates; add one ENV diagnostic"]
    I -- no --> K["keep every diagnostic"]
    J & K --> L["dedupe, sort, summarize by code"]
    L --> M["cap at 25, set truncated"]
```

- **Ambient declarations stay visible**: the program includes the selected config's `rootNames`
  (including `.d.ts` files) plus every target. This fixes the false `TS2304` when one target was
  checked alone; only diagnostics belonging to the requested targets are reported.
- **Type resolution**: `compilerOptions.types` is resolved with
  `ts.resolveTypeReferenceDirective` against the config directory. Unresolved names are removed from
  the effective options and recorded. `node_modules` absence is detected from the config directory
  up to the project root.
- **Exact environment allowlist**: `TS2688`; `TS2304`/`TS2593`/`TS2580`/`TS2584`/`TS2591` for the
  documented test-runner/Node/DOM global names in `AMBIENT_GLOBAL_NAMES`; and `TS2307` for Node
  builtins or test-runner/type-only module roots in `TEST_RUNNER_MODULE_ROOTS`. Everything else is a
  contract error. With healthy `node_modules` and resolved `types`, even an allowlisted `TS2307`
  remains a contract error.
- **Soft fail-closed**: when `types` are unresolved, `node_modules` is absent and ambient candidates
  exist, or an explicit environment code appears, the ambient candidates are replaced by one
  `ENV` diagnostic (`environment: true`) with install and `--tsconfig` guidance. The result stays
  `valid: false`; real non-environment diagnostics are still reported alongside it.
- **Bounded output**: diagnostics are deduped and sorted (environment first, then file/line/code), the
  full count per code is stored in `summary`, at most `MAX_CONTRACT_DIAGNOSTICS` (25) are returned,
  and `truncated` reports the remainder.
- **Return shape** (new fields are additive):
  ```ts
  export interface ContractVerificationResult {
    valid: boolean;
    errorsCount: number;
    diagnostics: FormattedDiagnostic[];
    summary?: Record<string, number>;
    truncated?: boolean;
    environment?: ContractEnvironmentReport;
    configFiles?: string[];
  }
  ```

### Visual Caret Snippet Generation (`createVisualSnippet`)

To provide high-fidelity diagnostic feedback to LLMs and terminal users, `createVisualSnippet` formats source code snippets with aligned caret indicators (`^`):

```ts
export function createVisualSnippet(
  sourceFile: ts.SourceFile,
  start: number,
  length: number = 1
): string
```

- **Line Extraction**: Identifies line starts via `sourceFile.getLineStarts()` and extracts the exact source line containing the error.
- **Resource & Memory Bounds (`SEC-006`, `REV-008`)**:
  - Clamps source line length to a maximum of 300 characters to prevent memory exhaustion on minified or bundled single-line files.
  - Clamps character indentation to a maximum of 300 spaces.
  - Clamps caret underline span between 1 and 200 characters, bounded by the remaining line length.
- **Visual Gutter Output**:
  ```typescript
  12 | const count: number = "not-a-number";
     |                       ^^^^^^^^^^^^^^
  ```

### Markdown Gate Report Formatting (`formatDiagnosticsReport`)

`formatDiagnosticsReport(result)` converts `ContractVerificationResult` into a Markdown document suitable for a CI gate, an orchestrator prompt, or a local report:

- **Pass Output**:
  ```markdown
  ### TypeScript Compiler Contract: 🟢 PASSED

  No compilation type errors detected.
  ```
- **Fail Output**:
  ```markdown
  ### TypeScript Compiler Contract: 🔴 BLOCKED
  Found 1 type compilation error(s):
  Summary: TS2322 ×1

  - **src/app.ts:12:7** [TS2322] (ERROR): Type 'string' is not assignable to type 'number'.
  ```typescript
  12 | const count: number = "not-a-number";
     |       ^^^^^
  ```

  ### Overall gate: 🔴
  🛑 BLOCKED: TypeScript compilation contract errors found (1 error(s)).
  ```

### Exported Namespace (`TypeValidator`)

`src/contracts/compiler.ts` exports the unified `TypeValidator` object:
```ts
export const TypeValidator = {
  check: verifyTypeScriptContracts,
  formatReport: formatDiagnosticsReport,
  DEFAULT_COMPILER_OPTIONS,
};
```

---

## 6. Topological AST Symbol & Dependency Indexer

> **Status in 0.3.** The indexer described in this section (`src/indexer/ast-indexer.ts`) still backs
> the legacy `entities` / `entity_dependencies` tables and `muninn memory index`, for compatibility.
> Current indexing goes through the code graph in `src/graph/`, which adds line spans, signatures,
> call edges, confidence labels, multi-language extraction and pruning. See §8.4 and ADR-22/ADR-25;
> where this section and §8.4 disagree, §8.4 is authoritative.

Codebase intelligence and semantic memory in Muninn are powered by the AST indexer in `src/indexer/ast-indexer.ts`. It parses TypeScript and JavaScript source files into an entity-relationship graph representing code symbols (functions, classes, interfaces, methods) and their structural dependencies (imports, extends, implements, references). The legacy schema reserves `calls` as a relation type; the legacy indexer does not emit call edges, while the 0.3 graph indexer does.

### Architectural Motivation & Knowledge Graph Role

LLM agents operating on source code often suffer from "context blindness" regarding symbol hierarchies, type implementations, and impact radius. The AST indexer builds an in-database dependency graph in SQLite (`entities` and `entity_dependencies` tables) that allows agents to:
- Instantly locate symbol declarations and their containing files.
- Inspect incoming and outgoing dependencies (who imports/extends/implements/references this symbol).
- Associate Muninn memory observations (architectural decisions, bug fixes, conventions) with exact code symbols via `observation_entities`.

### AST Parsing Engine & Memory Optimization (`extractAstData`)

```ts
export function extractAstData(
  filePath: string,
  sourceText: string
): AstExtractionResult
```

- **Lightweight Source Parser (`REV-010`)**: Calls `ts.createSourceFile(normalizedFilePath, sourceText, ts.ScriptTarget.Latest, false)`. Setting `setParentNodes = false` significantly reduces memory overhead and garbage collection pressure when processing large codebases.
- **Line & Column Resolution**: Uses `sourceFile.getLineAndCharacterOfPosition(pos).line + 1` for accurate 1-indexed line spans (`startLine`, `endLine`).
- **Export Modifier Detection**: Evaluates `ts.getCombinedModifierFlags(node)` and `ts.canHaveModifiers(node)` to classify public API symbols (`isExported: true`).

### Extracted Symbol Taxonomy & Canonical Identifiers

Symbols are uniquely identified across the project using canonical format `<relPath>::<symbolName>`:

| Entity Type | Source AST Node | Canonical Identifier Format | Scope & Access Rules |
|---|---|---|---|
| `file` | Source file itself | `src/app.ts` | Base container for all symbols |
| `function` | `ts.isFunctionDeclaration` | `src/utils/math.ts::add` | Top-level function declarations |
| `function` | `ts.isVariableStatement` | `src/api/client.ts::fetchData` | Arrow functions and function expressions |
| `class` | `ts.isClassDeclaration` | `src/auth/service.ts::AuthService` | Top-level class declarations |
| `function` | `ts.isMethodDeclaration` | `src/auth/service.ts::AuthService.login` | Public class methods (skips `private`, `protected`, `#`) |
| `interface` | `ts.isInterfaceDeclaration` | `src/types/user.ts::User` | Interface declarations |
| `interface` | `ts.isTypeAliasDeclaration` | `src/types/user.ts::UserID` | Type alias declarations |

### Dependency Extraction & Module Specifier Normalization

The indexer extracts four topological relationship types, plus module-specifier normalization:

```mermaid
flowchart LR
    FILE["File Entity (src/app.ts)"] -- references --> SYM["Symbol (AuthService)"]
    SYM -- extends --> BASE["BaseService"]
    SYM -- implements --> INTF["IAuth"]
    FILE -- imports --> MOD["Module (./utils.js → ./utils.ts)"]
    FILE -- imports --> NAMED["Named Symbol (./utils.ts::formatDate)"]
```

1. **`imports`**: Extracted from `ts.ImportDeclaration` and `ts.ExportDeclaration` (re-exports). Records both module-level dependencies and named imported symbols.
2. **`extends`**: Extracted from class and interface `heritageClauses` (`clause.token === ts.SyntaxKind.ExtendsKeyword`).
3. **`implements`**: Extracted from class `heritageClauses` (`clause.token === ts.SyntaxKind.ImplementsKeyword`).
4. **`references`**: Created automatically between the file entity and every symbol declared within that file.

Relative specifiers are normalized with **`normalizeModuleSpecifier`**: `./foo.js` -> `./foo.ts`,
`.mjs`/`.cjs` -> `.ts`, and `.jsx` -> `.tsx`, resolved against the importing file's directory;
non-relative package specifiers (e.g. `chalk`, `@opencode-ai/sdk`) are preserved.

### Two-Stage Non-Blocking Batch Indexing Architecture (`indexFilesIntoMuninn`)

To ensure database concurrency, WAL performance, and stability, indexing separates file I/O from database transactions (`REV-001`):

```ts
export function indexFilesIntoMuninn(
  memoryService: IMemoryService,
  filePaths: string[],
  options?: { projectRoot?: string }
): IndexSummary
```

```mermaid
sequenceDiagram
    participant CLI as CLI / MCP Caller
    participant FS as File System (In-Memory)
    participant AST as TypeScript AST Parser
    participant DB as SQLite WAL Transaction

    Note over FS,AST: Stage 1: In-Memory File I/O & Parsing (Zero DB Lock)
    CLI->>FS: Check path traversal (SEC-001) & 2MB limit
    FS->>AST: Read content & extractAstData()
    AST-->>FS: Extracted symbols & dependencies

    Note over DB: Stage 2: Short-Lived Database Transaction
    CLI->>DB: db.transaction()
    DB->>DB: getOrCreateEntity(fileEntity)
    DB->>DB: Prune zombie/ghost entities for file (REV-003, SEC-003)
    DB->>DB: Batch upsert active symbol entities
    DB->>DB: Purge stale outgoing dependencies & insert new edges
    DB-->>CLI: Return IndexSummary
```

#### Stage 1: In-Memory Parsing (Outside DB Transaction)
- **Path Traversal Containment (`SEC-001`)**: Target paths must resolve strictly within `projectRoot`. Escaping paths are silently skipped.
- **Extension Filtering**: Only supported extensions (`.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.jsx`, `.mjs`, `.cjs`) are processed.
- **Size Bounds**: Files exceeding `MAX_FILE_SIZE_BYTES = 2MB` are skipped to protect system memory.
- **Fault Tolerance (`REV-007`)**: Unreadable files or syntax errors in individual files do not abort the indexing of remaining files.

#### Stage 2: Short-Lived Atomic SQLite Transaction
- Executed inside `db.transaction(...)` for minimal WAL lock duration.
- **`getOrCreateEntity`**: Upserts entity records, authoritatively updating `entity_type` and `file_path` if already present.

### Zombie / Ghost Entity Pruning & Cascading Integrity (`REV-003`, `SEC-003`)

When a source file is edited, symbols may be renamed, removed, or moved. If stale entities remained in the database, agents would navigate to obsolete ghost symbols:

1. **Active Identifier Gathering**: During Stage 1 AST extraction, the indexer collects all currently valid identifiers in the file (`activeIdentifiers: Set<string>`).
2. **Zombie Detection**: Queries all existing entities for the file:
   ```sql
   SELECT id, identifier FROM entities WHERE project_id = ? AND file_path = ?;
   ```
3. **Cascading Pruning**: Any database entity for that file whose identifier is *not* in `activeIdentifiers` is deleted:
   ```sql
   DELETE FROM entities WHERE id = ?;
   ```
4. **Referential Cascade**: SQLite's `FOREIGN KEY ... ON DELETE CASCADE` automatically and atomically cleans up all associated records in `entity_dependencies` (both incoming and outgoing links) and `observation_entities`.

Entities created by older bare-symbol saves have placeholder `file_path` values (`unknown`, empty or
NULL), so the file-scoped zombie pruning above never reaches them. `src/service/entity-maintenance.ts`
provides `findGhostEntities` / `pruneGhostEntities` for that derived-state cleanup (graph-backed
entities, `code_files` paths, and entities with a concrete `file_path` are never touched), exposed as
`MemoryService.findGhostEntities` / `pruneGhostEntities`, the `muninn memory entity prune|list` CLI
and the `muninn doctor` ghost report. New saves cannot create such rows because symbol validation runs
before the write transaction (`resolveSymbolForStorage`).

### Symbol Inspection API (`MemoryService.inspectSymbol`)

`MemoryService` exposes `inspectSymbol(symbol: string, projectId?: string): SymbolInspection | null` to serve both MCP agent queries (`muninn_inspect_symbol`) and developer inspection:

```ts
export interface SymbolInspection {
  entity: Entity;
  dependencies: {
    outgoing: SymbolInspectionDependency[];
    incoming: SymbolInspectionDependency[];
  };
  neighbors: SymbolNeighbors; // bounded depth-1 traversal
  observations: Observation[];
}
```

- **Multi-Tier Matching Strategy**:
  1. **Exact Match**: Queries `WHERE project_id = ? AND identifier = ?`.
  2. **Suffix Match (`REV-005`, `REV-008`, `SEC-004`)**: If exact match fails, searches for symbol names or method names across files using suffix patterns:
     ```sql
     identifier LIKE '%::' || ? ESCAPE '\' OR identifier LIKE '%.' || ? ESCAPE '\'
     ```
     Enables queries like `"login"` to find `"src/auth.ts::AuthManager.login"`.
  3. **Prefix / Path Match**: Matches namespaces or file paths (`identifier LIKE ? || '%' ESCAPE '\' OR file_path = ?`).
- **SQL Injection Prevention (`escapeLikePattern`)**: The module-level helper escapes `%`, `_`, and `\` before binding to LIKE clauses; `neighbors` reuses the same entity-resolution tiers through `resolveEntityByIdentifier`.
- **Graph & Observation Aggregation**: Fetches outgoing dependencies, incoming dependents, a bounded depth-1 neighbor traversal from the same implementation as `neighbors`, and all linked memory observations, returning a complete 360-degree topological view of the symbol.

## 7. Agent Setup — Catalog, JSON/TOML Destinations, Rules, and Portable MCP Configuration

`src/setup/registry.ts` holds the 9-destination catalog (8 writable destinations plus the manual
`dsh` destination), path resolver, and explicit per-target
executable mapping used for `not installed` warnings (`null` for IDE/web targets such as `cursor` and
`devin`, which are never probed); `src/setup/json-target.ts` shares JSON inspection, merging,
and atomic writing for `mcpServers` and OpenCode `mcp` targets; `src/setup/toml-target.ts` provides a
dependency-free TOML parser, structural Codex merge, and diagnostics; `src/setup/rules-target.ts` owns
marked rules inspection, legacy detection, deduplication, and safe writing; `src/setup/portable.ts` owns
`{home}/.muninn/mcp.json` and the legacy diagnostic. `src/commands/setup.ts` orchestrates listing,
selection, portable-by-default setup, rules installation, status, dry-run, warnings, and per-destination
reporting, and `src/cli.ts` routes `muninn setup`. The authoritative behavior is in [`SPEC.md`](./SPEC.md).

### Catalog and path resolution

The catalog IDs are `cursor`, `claude`, `opencode`, `devin`, `qwen`, `codex`, `commandcode`, `mimo`,
and `dsh`, with the labels, formats, MCP path templates, and rules-file
paths from the Huginn integrator reference. `dsh` is `manual`: setup prints the `dsh-mcp` plugin steps
instead of writing a file DSH does not have. `{project}`, `{home}`, and `{opencodeConfigDir}` expand
with platform path APIs. `MUNINN_AGENT_<ID>_MCP_PATH` replaces a target's paths with a colon-separated
list (empty segments ignored; an all-empty override is rejected), with
`HUGINN_AGENT_<ID>_MCP_PATH` accepted as an equivalent fallback. Selection accepts one ID, `all`, or a
comma-separated list, deduplicates, processes IDs in catalog order, and reports unknown IDs with the
valid list and exit code 1.

### JSON targets

Standard targets merge `mcpServers.muninn = { command: "muninn", args: ["mcp", "run", ...] }`.
OpenCode and MiMo merge `mcp.muninn = { type: "local", command: ["muninn", "mcp", "run", ...],
enabled: true }`. The project pin is added only when the resolved config file is contained in the
selected project, decided with `path.relative` rather than string prefixes; shared user-level files and
the portable file never pin a project. The same `absent` / `registered` / `legacy` / `conflict` /
`malformed` classification and `written` / `present` / `skipped` / `failed` outcomes apply. A legacy
entry (a Muninn entry whose command is `huginn`) is skipped without `--force` and replaced with it.

### Rules targets

Rules are managed per resolved project-contained path, not per agent: selected agents that share a
rules file (most notably the `AGENTS.md` destinations) are grouped before inspection or writing, so one
file receives at most one block and one report. The text lives in one dependency-free module,
`src/agent-rules.ts`, and every surface derives from `MUNINN_RULES_BULLETS`: the marked block, the
dedicated-file content, and the MCP `initialize` instructions. The bullets cover all fifteen
registered tools and the memory conventions (bootstrap/workspace selection, tool map, `topicKey` and
`scope`, provenance, explicit `supersedes`, history with `includeSuperseded` and `muninn_diff`,
the budgeted `muninn_kernel` distillation, handoff, graph
freshness/indexing, contract verification with `environment: true`, and the no-manual-SQLite/JSONL
boundary). No surface keeps a second tool list.

The managed block is delimited by `<!-- muninn:rules:start -->` and `<!-- muninn:rules:end -->` and
never mentions Huginn. A missing file is created only on a real write. Existing content is preserved;
the block is appended with a stable separator or only the managed range is replaced. A block whose
bytes equal `MUNINN_RULES_BLOCK` is `present`; a managed block that exists but differs is `outdated`.
Dedicated files are `present` when their trimmed content equals `MUNINN_DEDICATED_RULES`, `outdated`
when they exist with the ownership heading but drift, and otherwise `malformed` (refused without a
safe ownership signal). Normal setup refreshes both `outdated` forms in place and reports `written`;
a second run reports `present` with `changed: false`. `--status` reports `outdated` without writing,
and `--dry-run` reports the planned `written` outcome without touching the file.

A complete `<!-- huginn:muninn-rules:start -->` block is diagnosed as `stale`. Without `--force` it is
left byte-identical and reported as `stale`; with `--force` it is replaced by the managed block while
surrounding content remains. Unmatched, duplicate, end-before-start, crossed, or nested markers,
including an unterminated legacy block, are fatal because the safe replacement boundary is ambiguous.
Like MCP configuration, a rules path is screened with `checkDocPath` for inspection and
`assertDocPath` immediately before writing, a final symlink or non-regular file is refused, and writes
reuse `safeWriteAtomic` with existing-mode preservation or `0o600` for new files. Status is read-only
and reports `absent` / `present` / `outdated` / `stale` / `malformed`; normal and dry-run report
`written` / `present` / `stale` / `failed`.

### Codex TOML target

`src/setup/toml-target.ts` parses and validates the complete TOML document before merging, so malformed
input is never written. It classifies `mcp_servers.muninn` with the same `absent` / `registered` /
`legacy` / `conflict` / `malformed` states and reports the same `written` / `present` / `skipped` /
`failed` outcomes. The canonical table is `command = "muninn"` and `args = ["mcp", "run", ...]`, with
`--project` added only for a project-contained file. Unrelated tables, keys, comments, and formatting
are preserved where feasible; a correct entry is a byte-for-byte no-op. Changed writes remove only the
old Muninn definitions, append or replace the canonical table, and reuse `checkDocPath`,
`safeWriteAtomic`, exclusive temporary files, atomic rename, existing-mode preservation or `0o600` for
new files, `0o700` parents, and final-component symlink refusal. A forced replacement may discard
comments and formatting inside the replaced Muninn region; unrelated content outside it is preserved
where feasible. Duplicate table definitions are malformed and are never written.

### Portable path, classification, and write flow

```mermaid
flowchart TD
    CLI["muninn setup"] --> HOME["resolvePortablePaths(homeDir?)"]
    HOME --> CONFIG["{home}/.muninn/mcp.json"]
    HOME --> LEGACY["{home}/.huginn/mcp.json (read-only)"]
    CONFIG --> CHECK["checkDocPath + lstat + JSON.parse"]
    LEGACY --> CHECK
    CHECK --> CLASSIFY{"state"}
    CLASSIFY -- absent / legacy --> WRITE["merge mcpServers.muninn"]
    CLASSIFY -- registered --> PRESENT["present (no write)"]
    CLASSIFY -- conflict --> FORCE{"--force?"}
    FORCE -- no --> SKIP["skipped (no write)"]
    FORCE -- yes --> WRITE
    CLASSIFY -- malformed --> FAIL["failed, exit 1"]
    WRITE --> ATOMIC["exclusive temp file + fsync + rename"]
```

`resolvePortablePaths` resolves the selected home (default `os.homedir()`) with platform path APIs and
derives `configPath = {home}/.muninn/mcp.json` and `legacyPath = {home}/.huginn/mcp.json`. The legacy
file is only inspected for diagnostics; setup never reads its content into the result and never writes
to it. The canonical entry is:

```json
{ "command": "muninn", "args": ["mcp", "run"] }
```

It deliberately contains no `--project`, because the portable file is shared by every project using
that home directory.

### State classification

| State | Condition | Normal outcome |
|---|---|---|
| `absent` | Config file missing and no legacy file, or JSON has no `mcpServers.muninn` | `written` |
| `legacy` | Config file missing but `{home}/.huginn/mcp.json` exists | `written`, legacy reported |
| `registered` | `mcpServers.muninn` is exactly the canonical entry (only `command` and `args` keys) | `present`, no write |
| `conflict` | Entry is usable but not exactly canonical (different command/args or extra keys such as `env`) | `skipped` unless `--force`, then `written` |
| `malformed` | Invalid JSON, non-object root/`mcpServers`/entry, non-string `command`, non-string-array `args`, non-regular file, symlink, or path-check failure | `failed`, exit 1 |

The root must be a JSON object. `mcpServers`, when present, must be an object; a missing `muninn` key is
`absent`, not malformed. An entry with a string `command` and string-array `args` is usable; extra keys
make it a conflict rather than malformed. A final-component symlink is reported as malformed/unsafe by
the path check before its content is read.

### Write behavior and safety

- `setupPortable` builds the next document by shallow-copying the parsed root, preserving all unrelated
  top-level keys and all other `mcpServers` entries, then replacing only `mcpServers.muninn`.
- A `registered` entry produces no write and keeps the file byte-identical. A `conflict` without
  `--force` also produces no write. With `--force`, the canonical entry replaces the conflicting one,
  so extra keys on that entry are discarded.
- The writer detects the existing indentation from the first nested JSON property and otherwise uses
  two spaces. It preserves the original trailing-newline convention; a new file ends with a newline.
- The config path is screened with `checkDocPath` for the read and again immediately before writing.
  A final-component symlink is always refused, and the re-check closes the inspection-to-write window.
  The legacy path is screened before it is `lstat`ed, so a symlinked legacy path is a fatal setup error
  rather than a followed link.
- Writes go to `.{basename}.{pid}.{random}.tmp` opened with exclusive `wx`, are `fchmod`ed, `fsync`ed,
  and renamed into place. Parent directories are created with `0o700`; new files use `0o600`; existing
  file permissions are preserved. A failed write removes the temporary file and reports `failed`.
- `--status` uses `getPortableStatus` and `--dry-run` uses the same inspection logic with `dryRun: true`.
  Neither creates directories, files, or temporary files, and neither changes an existing file's bytes
  or modification time.

### Reporting and exit codes

Reports include the config path, state, outcome (`written`, `present`, `skipped`, `failed`), `changed`,
whether the legacy file was present, whether it was a dry run, and an optional sanitized error. The CLI
prints the same fields; sanitization prevents terminal control characters from corrupting output.

Exit code is `0` for `written`, `present`, nonfatal `skipped`, `--status` on a conflict, a dry run that
plans a write or reports present/skipped, and a successful `--list`. It is `1` for `failed` (including a
malformed file during `--dry-run` or `--status`), an invalid `--home` or `--project` value, a non-string
or unknown `--agent`, `--no-portable` without `--agent`, an incompatible `--list` combination, or an
unknown top-level command. Normal setup and dry-run stop at the first fatal file error and retain earlier
successful writes; status continues through all applicable destinations and reports every error. Rules
states include `outdated` in addition to `absent`/`present`/`stale`/`malformed`; outcomes remain
`written`/`present`/`stale`/`failed`, and a report names the shared rules path and its selected agents.
The rules operation never changes the MCP outcome or exit code unless it fails itself; `outdated` is a
warning in `doctor` and status, not a fatal status error.

## 8. Portable Identity, Handoff Memory and the Code Graph (0.3)

### 8.1 Resolution and storage

`src/project/identity.ts` owns identity. Resolution order is: explicit root (normalised), nearest
`.muninn/project.json`, Git **common** root (`git rev-parse --git-common-dir` semantics, implemented
by parsing `.git` / `commondir` without spawning Git), a registry entry that owns the directory, then
the directory itself. The uid is the marker uid, else the normalised Git remote, else the resolved
path. `muninnHome()` resolves `MUNINN_HOME` or `~/.muninn`; memory is
`projects/<uid>/memory.db` and the JSONL snapshot `projects/<uid>/memories.jsonl`. The registry is
`registry.json`, merged atomically and never authoritative.

`resolveDatabasePath` keeps its name but returns the portable path; `MUNINN_LEGACY_STORAGE=1`
restores the old resolution for migration. `getDatabase` still screens the final path with
`assertDocPath`; because the database now lives outside the project, only the symlink rule applies
to it, which is the intended containment change (ADR-20).

### 8.2 Schema v6 and migrations

`PRAGMA user_version` tracks the schema (`SCHEMA_VERSION = 6`). `migrateDatabase` applies guarded,
idempotent steps in one transaction: v2 adds the project identity columns and backfills uids; v3
adds observation provenance (`scope`, `agent`, `session_id`, `tags`, `files`); v4's tables are
created by `schema.sql` with `IF NOT EXISTS`, so older databases gain them on open; v5 rebuilds the
lexical index; v6 adds nullable `observations.supersedes` and creates
`idx_observations_topic_status` after the lifecycle columns exist. Existing rows keep their status,
content and timestamps: active entries remain current and legacy superseded rows keep their
`superseded_by`, with `supersedes = NULL` until the history view derives it. The handoffs table has
its own FTS5 index and triggers.

### 8.3 Handoffs

`saveHandoff` validates goal and state, marks the project's active handoff `superseded` and inserts
the new one in one transaction. `getActiveHandoff` is used by the brief; `saveHandoff({ closed: true })`
and `closeHandoff` retire the record. The brief renders the handoff immediately after project
identity, before decisions, so budget truncation protects continuity first. When no handoff is
active but a closed or superseded one exists, the brief renders `## Last handoff (closed)` with its
goal, state, next steps (when present) and update time; the active record always wins, and with no
handoff at all the section is omitted.

`listHandoffs` keeps the active-only default and exposes superseded/closed history through
`includeSuperseded`, `includeClosed`, `all` or a `status` filter. `searchHandoffs` queries
`handoffs_fts` (goal, state, open questions, next steps) with BM25 ranking, including superseded and
closed records by default so closing a handoff never erases the thread; a prefix disjunction and a
bounded substring scan recover partial terms. Every record carries `superseded_by` so the chain stays
traversable. The CLI exposes the same contract as `muninn memory handoff list|history|search|show`
and `muninn_handoff` exposes `action: "list" | "history" | "search" | "show"`; both keep `--json`
(or JSON tool output) structured and bounded (200 records).

### 8.4 Code graph pipeline

1. **Discovery** (`graph/languages.ts`): `git ls-files -co --exclude-standard` in a work tree,
   otherwise a walker that skips default build directories and applies root `.gitignore` globs.
2. **Change detection** (`graph/indexer.ts`, ADR-30): `mtime_ms` + `ctime_ms` + `bytes` plus a
   matching `INDEXER_VERSION` skip unchanged files without reading them. When the fingerprint moved,
   the content is hashed and compared with `content_hash`: identical bytes refresh only the
   fingerprint, different bytes are parsed. `code_index_roots` stores the worktree HEAD, indexer
   version and file count for cheap freshness checks.
3. **Extraction** (`graph/extractor.ts`, `graph/treesitter.ts`): Tier A uses `ts.createSourceFile`
   with spans, imports, heritage and call sites; it also tracks local bindings for calls in variable
   initializers, function aliases, callbacks passed as arguments, object-literal properties and
   renamed destructuring, and emits `exports` edges for re-export aliases. Tier B lazily loads
   `web-tree-sitter` and a WASM grammar from `@vscode/tree-sitter-wasm` for Python, Go, Rust, Java,
   C/C++, C#, Ruby, PHP and Bash, extracting definitions, imports and calls from the AST; Tier C
   runs per-language regex tables when the pack is missing or `MUNINN_TREESITTER=0`. Configuration
   formats have their own dependency-free structural Tier C extractors (`graph/structures.ts`): HCL
   keeps brace/comment/heredoc state, YAML classifies GitHub Actions, Kubernetes, Docker Compose and
   generic documents by content, Dockerfile joins continuations and Makefile joins rule lines. The
   indexer is async so the WASM parser initialises once and every file reuses it.
   Every symbol gets a canonical `<file>::<Class.method>` qualified name (duplicates get a line
   suffix); every edge carries confidence.
4. **Write and resolve** (one transaction): replace the changed file's rows, insert symbol ids,
   rebuild name/qualified/file maps, resolve edges (import specifiers to files, names to same-file
   then project-unique symbols, imported calls inside their target module through `exports` aliases),
   mark `ambiguous`/`external`/`unresolved`, prune deleted files and dangling edges.
5. **Queries** (`graph/queries.ts`): FTS5 symbol search, node with a line-numbered source slice,
   callers/callees, bounded impact BFS, implementations, file imports, import cycles, affected
   tests, file tree, and `buildExplore`, which assembles a budgeted Markdown answer.

**Extraction fidelity and the heuristic fallback.** Tier C exists so that an install without the
optional pack still produces a useful graph, and its limits are deliberate rather than accidental:

- A symbol is a line match from a per-language pattern table, so its span is the declaration line
  (`startLine === endLine`), its signature is the trimmed line, and its doc comes from the
  preceding comment block. Python docstrings below a `def` are therefore not captured.
- Imports use a shared pattern list plus `resolveHeuristicImport`, which resolves Python absolute
  and relative module paths and Ruby `require_relative`; other specifiers keep the raw name, and the
  resolution pass marks them `external` unless a file matches.
- Calls match `\b<identifier>\s*\(` on lines that do not declare a symbol, skip a keyword denylist
  (`if`, `for`, `return`, common print/definition keywords), and are attributed to the last
  declaration at a shallower indentation. Resolution is name-only: same file first, then a
  project-unique name; duplicates become `ambiguous` and unknown names `unresolved`.
- Configuration formats use structural parsers instead of the regex table: Terraform/HCL yields
  `resource`, `data`, `variable`, `output`, `module` and `locals` symbols plus `source` imports and
  cross-resource references; YAML yields workflow/job/step (`needs`, `uses`), namespaced Kubernetes
  resources, Compose services (`depends_on`) or generic top-level fields; Dockerfile yields stages
  and `--from` references; Makefile yields targets, prerequisites and `include` imports. The
  relations the format declares become edges, but name resolution is still project-wide, so every
  edge keeps `confidence: "heuristic"` and unresolved targets stay name-only.
- Work is bounded at 4,000 symbols and 4,000 edges per file, and the scan is deterministic
  (identical bytes produce identical rows).
- Every fallback edge keeps `confidence: "heuristic"`; consumers must not present it as a verified
  call graph. Tier B keeps AST spans and definitions but still resolves calls by name, so the same
  caution applies to call edges there.

The README carries the user-facing expectation table ("How precise is each extraction tier?"); this
section is the contract a contributor implements and tests.

### 8.5 MCP surface

`muninn_explore` returns Markdown directly (like `muninn_bootstrap`); `muninn_kernel` also returns the
budgeted MCP Markdown directly (the same renderer as `muninn memory kernel`); `muninn_graph` and
`muninn_code_search` return JSON. `muninn_diff` is read-only and returns the same JSON diff object as
`muninn memory diff --json`; revert is deliberately not exposed over MCP. `muninn_project` is handled
by the server itself because
`action: "use"` switches the active project and reopens the service, and `action: "index"` refreshes
the graph. The `initialize` response carries `buildServerInstructions()`, which derives from the same
`MUNINN_RULES_BULLETS` as the setup rules. It keeps only the surface-specific context: the project
name/root and the "working directory is not the project → `muninn_project` action `use`" line for the
normal variant, the DSH session/workspace header for the session-aware variant (chosen when session
autodetection is enabled), and a project-independent fallback that still carries every shared rule.
No tool list is duplicated in the server module.

### 8.6 Diagnostics

`muninn doctor` reads the registry, opens the project database read-only, reports memory and graph
counts, probes the known agent configuration files (portable, Claude, OpenCode, Codex TOML, Pi,
Cursor), classifying each entry as `registered`, `missing`, `legacy` (huginn binary), `pinned`
(`--project`) or `malformed`.

It also runs the read-only supersession-chain integrity check (`integrity` in `--json`): it groups
keyed active observations by `(key, category, scope)`, reports more than one active entry, checks
every `supersedes` target exists, detects cycles in `supersedes`/`superseded_by` links, and reports
incoherent `superseded_by` links (missing target, or a successor whose `supersedes` disagrees; a
NULL `supersedes` is treated as legacy data because `getObservationHistory` derives it). Each issue
carries its type, message and sorted affected ids, which the text output lists under `Memory
integrity`. Doctor stays read-only: pre-existing configuration warnings keep exit code 0, while any
integrity issue makes the command exit 1 (the convention is documented in `src/commands/doctor.ts`).

Doctor also reads ghost entities with the same `findGhostEntities` rule used by
`muninn memory entity prune` and reports them as `ghost_entity` issues (identifier, entity type,
`file_path`, id, observation/dependency link counts) under the `ghosts` JSON object
(`{ ok, issues, hint }`), as one warning per ghost, and in a `Ghost entities` text section with the
prune hint. Ghost entities are warnings and keep exit code 0: unlike broken supersession chains they
do not make memory unreadable or logically inconsistent, they are removable derived-link clutter, and
`muninn memory entity prune` is the explicit repair (consistent with missing config, stale graph and
outdated rules warnings).

### 8.7 Global memory

Observations with scope = global are routed to a separate store at
$MUNINN_HOME/global/memory.db. MemoryService.saveObservation detects the scope and delegates to a
service bound to that store, so the project database never mixes scopes. The brief reads the global
store read-only and renders a "Global preferences" section after identity and handoff; search and
context include it only when includeGlobal is requested. A missing or corrupt global database is
treated as "no global memory" and never breaks a project brief.

**Scope precedence.** Valid scopes are `project` and `global`; chain identity remains
`(key, category, scope)` and storage does not change. For the same `(topicKey, category)`, an active
`project` entry shadows the active `global` entry. One service-level helper
(`src/service/scope-precedence.ts`: `buildScopeShadowIndex` + `applyScopePrecedence`) implements
the rule and is reused by `search`, `getContext`, `getSessionBrief` and the read-only
`readSessionBrief` assembly. Effective views omit shadowed globals by default; `includeShadowed`
(which implies `includeGlobal` in search/context) keeps them annotated with `shadowed: true` and
`shadowedBy: <project observation id>`. Human CLI/brief output marks them `shadowed by project`.
Raw `listObservations` and `getObservationHistory` do not resolve precedence and keep showing
every entry. `MemoryService.promoteObservation` (CLI `muninn memory promote`) copies the single
active project entry for `(key, category)` to global without touching the project entry, keeps
title/content/tags unchanged, adds `promoted-from: project:<id>`, `agent: muninn-promote` and an
optional `promote-reason:` tag, supersedes the active global entry when present, treats an
already-identical global entry as an informative no-op, and rejects zero/multiple active project
entries, ambiguous project categories, conflicting global entries and an active global entry for
the same key in another category (asking for `--category`).

### 8.8 Snapshots and portability

The primary store is per machine and per user. muninn snapshot writes a deterministic JSONL file at
<project>/.muninn/memory.jsonl through the existing sync path (atomic temp file, 0600, path-screened),
and muninn restore merges it back with the existing id-based import. Export and import carry the new
provenance columns (scope, agent, session_id, tags, files) and the version links (`supersedes`,
`superseded_by`), so a restored chain keeps its current entry and history. Because the file is inside
the repository it can be committed and travel with a clone.

### 8.9 Hooks and watch mode

muninn hook session-start prints the read-only brief (shared 8,000-character default, `--budget`
or `--all` accepted; an oversized numeric budget is rejected with the `"all"` remedy instead of
being clamped) and muninn hook session-end writes a handoff from the current branch, changed files
and last commit. The contract is a command, so any agent with
a hook mechanism can use it without Muninn knowing that mechanism; MCP initialize instructions remain
the default path. muninn index --watch debounces filesystem events (1.2 s quiet window), ignores
dependency and cache directories, and runs the same incremental indexer, so the graph stays fresh
while an agent edits.

### 8.10 Versioned memory and timeline

Memory is append-only. A topic key is unique among active observations of one category in a
project/scope; a duplicate active key is rejected unless the caller explicitly supersedes it. A
supersession adds a new active row, records the predecessor in `supersedes`, and retires the previous
row with `superseded_by` and a fresh `updated_at`. Titles, bodies and creation times are never
rewritten. `listObservations` returns only current rows by default and exposes `is_current`;
`getObservationHistory` walks both links (and reverse links from legacy rows) to return the complete
chain oldest first. The CLI exposes the same contract as `muninn memory save`, `muninn memory list`
and `muninn memory list --history <key>`.

`diffObservation` resolves that chain chronologically (`v1...vN`) and computes a dependency-free
unified diff of title and content, returning the source and destination version metadata plus
`titleChanged`, `contentChanged` and `diff` (`""` when unchanged); the MCP `muninn_diff` tool is the
read-only JSON projection of the same method. `revertObservation` appends a new active row copying
the destination version's title, content, category, scope and tags, supersedes the single active
entry and treats an already-active destination or identical active title/content as a no-op;
multiple or zero active entries are conflicts. `--reason` is preserved as a `revert-reason:` tag on
the new row without modifying title or content. `analyzeObservationIntegrity` is the read-only
analysis behind `muninn doctor`; it reports multiple active entries per `(key, category, scope)`,
dangling `supersedes`, cycles and incoherent `superseded_by` links with the affected ids.

`getTimeline` is a pure derivation: observation and handoff creation events come from `created_at`;
supersession events come from `updated_at` plus `superseded_by`, for both record types. The event
carries timestamp, type, scope, summary and origin id, and the query filters by type/scope, orders
ascending or descending, and is bounded. No timeline table exists, so the feature works on every
database version that has the underlying records.

As-of views (`asOf` / `--as-of`, see §3c) reuse the same append-only records to reconstruct what
was active at any T: `created_at <= T` and not superseded by a successor created at or before T,
with project-over-global shadowing recalculated at T. Search recency uses T as its clock. The
reconstruction is read-only and limited by SQLite's second-resolution timestamps; rows sharing a
second are ordered by `rowid`.

## 9. Terminal UI (TUI)

`muninn tui` is a dependency-free, keyboard-driven inspector over the same `MemoryService` the CLI
and MCP server use. It is split so the interesting logic is testable without a terminal:

1. **`src/tui/model.ts` — pure state and view models.** `TuiState` holds the active screen, project
   identity (name, root, real Git branch when available), fixed clock, loaded memory/history/timeline
   data, filters, selections, search, overlay and notice. Selectors (`visibleMemory`,
   `visibleTimeline`, `historyKeys`, `formatAge`, `formValidation`) are deterministic and perform no
   IO. Memory filtering (category, scope, incremental query over title/key/content) and timeline
   filtering/order happen in the model; the runner loads a bounded superset from the service
   (`listObservations({ scope: "all", limit: 500 })`, `getTimeline({ scope: "all", limit: 500 })`)
   and does not issue per-keystroke SQL. History is loaded on demand for one key.
2. **`src/tui/reducer.ts` — pure transitions.** `reduce(state, key)` returns
   `{ state, effects }`: a fresh state and a serializable list of `refresh`, `loadHistory`, `save`
   or `quit` effects. The input state is never mutated. Forms emit a `save` effect with the exact
   `SaveObservationInput`; the runner applies the service result through pure `applySaveSuccess` /
   `applySaveError` helpers. Duplicate-key and invalid-supersession errors become the status band,
   not an exception. `parseScriptKeys` translates the `--script` grammar into the same key strings
   stdin produces (`enter`, `tab`, `esc`, arrows, editing keys, single characters and `type:` payloads).
3. **`src/tui/render.ts` — pure frames.** `render(state, width, height, theme)` returns exactly
   `height` lines, each exactly `width` display columns. A small ANSI-aware cell/fit/wrap layer
   (`src/tui/text.ts`) measures CJK/emoji width conservatively, strips terminal controls with the
   shared `sanitizeTerminalText`, and truncates with `…` only when content does not fit. Columns are
   dropped progressively below 110/90/70/60/40 columns; the memory marker (`● current`), selection
   marker (`>`) and textual `(current)`/`(superseded)` labels remain visible without color. The
   screens are Memory, History, Timeline and Help, with detail, form and history-prompt overlays
   rendered as full-content panels under the same header/tabs/footer chrome.
4. **`src/tui/theme.ts` — color degradation.** `COLORTERM=truecolor|24bit` selects truecolor;
   otherwise `TERM=*256color` selects 256; otherwise a TTY selects basic ANSI. `NO_COLOR` (any
   value), `TERM=dumb`, `FORCE_COLOR=0` and non-TTY output select the plain theme, which emits no
   escape sequences at all. Script mode always renders plain frames.
5. **`src/tui/app.ts` — IO runner.** Interactive mode owns raw mode, the alternate screen, hidden
   cursor, stdin parsing and SIGWINCH; a single idempotent `restore()` runs on `q`, Ctrl+C, stdin
   EOF, SIGTERM, SIGINT and exceptions. `--script` uses the same runner, reducer and renderer but
   skips raw mode/alt-screen, writes plain frames to stdout and exits 0, so the real process can be
   spawned in Vitest without a TTY.
6. **`src/commands/tui.ts` and `src/cli.ts` — wiring.** `muninn tui` builds the service, resolves
   the project and real branch, passes `--no-color`, and requires a TTY unless `--script`/`--keys`
   is present.

Script grammar: comma-separated tokens. Named keys are `enter`, `tab`, `shift+tab`, `esc`, `up`,
`down`, `left`, `right`, `pgup`, `pgdn`, `home`, `end`, `backspace`, `space`, `ctrl+s` and `ctrl+c`;
single characters are themselves; `type:text` feeds literal characters (with `\n`, `\t` and `\,`
escapes). The E2E test builds the package, spawns `dist/cli.js`, creates an observation, observes a
duplicate-key error, supersedes it, opens History and Timeline, and verifies the persisted links.
