import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import Database from "better-sqlite3";
import { assertDocPath } from "../util/path-safety.js";
import { plural } from "../util/plural.js";
import { MAX_SEARCH_TERMS, planSearchQuery } from "./search-plan.js";
import { ObservationBm25Scorer } from "./observation-bm25.js";
import {
  applySearchBudget,
  resolveSearchMaxTokens,
} from "./search-budget.js";
import {
  asOfActiveClause,
  asOfExistsClause,
  observationExistsAt,
  resolveAsOf,
  resolveNow,
  successorCreatedAtExpr,
  temporalStatusAt,
  timestampMillis,
  type ResolvedAsOf,
} from "./as-of.js";
import {
  rankSearchCandidates,
  resolveRecencyHalfLifeDays,
  type RankingCandidate,
} from "./search-ranking.js";
import {
  buildObservationChain,
  chainVersionAt,
  computeObservationDiff,
  resolveChainSelector,
  type ChainScope,
  type ObservationChain,
  type ObservationDiffOptions,
  type ObservationDiffResult,
  type RevertObservationOptions,
  type RevertObservationResult,
} from "./memory-versioning.js";
import {
  DEFAULT_OBSERVATION_IMPORTANCE,
  isObservationExpired,
  observationNotExpiredClause,
  resolveExpiresAt,
  resolveObservationImportance,
} from "./observation-metadata.js";
import {
  findExpiredObservations as findExpiredObservationsInDatabase,
  pruneExpiredObservations as pruneExpiredObservationsInDatabase,
  type ExpiredObservation,
  type PruneExpiredObservationsOptions,
  type PruneExpiredObservationsReport,
} from "./expired-maintenance.js";
import {
  findConflictsInDatabase,
  type MemoryConflict,
} from "./conflict-detection.js";
import { checkIndexFreshness } from "../graph/indexer.js";
import { lookupSymbol } from "../graph/queries.js";
import {
  findGhostEntities as findGhostEntitiesInDatabase,
  pruneGhostEntities as pruneGhostEntitiesInDatabase,
  type GhostEntity,
  type GhostEntityOptions,
  type PruneGhostEntitiesReport,
} from "./entity-maintenance.js";
import {
  applyScopePrecedence,
  buildScopeShadowIndex,
  type ScopeShadowable,
} from "./scope-precedence.js";
import {
  buildKernelResult,
  estimateKernelTokens,
  resolveKernelBudget,
  type KernelCandidate,
  type KernelOptions,
  type KernelResult,
} from "./kernel.js";
import {
  deriveProjectUid,
  globalMemoryDbPath,
  globalMemoryDir,
  memoryJsonlPath,
  registerProjectContext,
  resolveProjectContext,
  type ProjectContext,
} from "../project/identity.js";
import {
  getDatabase,
  getReadOnlyDatabase,
  ensureProject,
  findGitRoot,
  tryGetGitRemote,
  type Project,
  type Observation,
  type Entity,
  type ObservationCategory,
  type EntityType,
  type ObservationEntity,
  type DependencyRelationType,
  type EntityDependency,
} from "../db/client.js";

export {
  type Project,
  type Observation,
  type Entity,
  type ObservationCategory,
  type EntityType,
  type ObservationEntity,
  type DependencyRelationType,
  type EntityDependency,
};

export const VALID_CATEGORIES: ReadonlyArray<ObservationCategory> = [
  "decision",
  "convention",
  "discovery",
  "bugfix",
  "architecture",
  "note",
] as const;

export const VALID_ENTITY_TYPES: ReadonlyArray<EntityType> = [
  "file",
  "function",
  "class",
  "interface",
  "module",
] as const;

export interface SymbolInput {
  name?: string | null;
  filePath?: string | null;
  file_path?: string | null;
  identifier?: string | null;
  type?: EntityType | null;
  entity_type?: EntityType | null;
  id?: string | null;
}

export interface ObservationWithEntities extends Observation {
  entities: Entity[];
  /** Set only when a shadowed global entry is returned with `includeShadowed`. */
  shadowed?: boolean;
  /** Active project entry that shadows this global entry. */
  shadowedBy?: string | null;
}

export type ObservationScope = "project" | "global";

export interface ListObservationsOptions {
  key?: string | null;
  category?: ObservationCategory | string | null;
  /** `project` (default), `global`, or both. */
  scope?: ObservationScope | "all" | null;
  includeSuperseded?: boolean | null;
  /** Include observations whose `expires_at` is at or before now. */
  includeExpired?: boolean | null;
  include_expired?: boolean | null;
  limit?: number | null;
  /** Reconstruct the listing as it was at this date/instant. */
  asOf?: string | Date | number | null;
  as_of?: string | Date | number | null;
  /** Injected clock for expiry filtering (epoch ms, Date or ISO). */
  now?: number | Date | string | null;
}

export interface ObservationListItem extends ObservationWithEntities {
  /** `status === "active"` as of the requested time (now by default). */
  is_current: boolean;
  asOf?: string;
}

export interface ObservationHistoryOptions {
  category?: ObservationCategory | string | null;
  scope?: ObservationScope | "all" | null;
  asOf?: string | Date | number | null;
  as_of?: string | Date | number | null;
}

export interface ObservationHistoryEntry extends ObservationWithEntities {
  is_current: boolean;
  asOf?: string;
}

export interface ObservationHistory {
  key: string;
  category: string | null;
  entries: ObservationHistoryEntry[];
  asOf?: string;
}

export type TimelineEventType = "observation" | "handoff" | "supersession";
export type TimelineOrder = "asc" | "desc";

export interface TimelineOptions {
  type?: TimelineEventType | "all" | null;
  scope?: ObservationScope | "all" | null;
  order?: TimelineOrder | null;
  limit?: number | null;
  projectId?: string | null;
}

export interface TimelineEvent {
  /** Id of the record the event derives from. */
  id: string;
  type: TimelineEventType;
  source_type: "observation" | "handoff";
  timestamp: string;
  scope: ObservationScope;
  summary: string;
  title?: string;
  category?: string | null;
  status?: string;
  key?: string | null;
  replaces_id?: string | null;
  replaces_title?: string | null;
  project_id?: string;
}

export interface SaveObservationInput {
  category: ObservationCategory | string;
  title: string;
  content: string;
  topicKey?: string | null;
  topic_key?: string | null;
  /**
   * Key of the active entry this new observation replaces. The previous entry
   * stays in the database as `superseded`; the new one becomes current and
   * records the predecessor id in its `supersedes` column.
   */
  supersedes?: string | null;
  supersedes_key?: string | null;
  /** Backwards-compatible alias of `supersedes`. */
  supersedesTopicKey?: string | null;
  /** Backwards-compatible alias of `supersedes` (snake_case). */
  supersedes_topic_key?: string | null;
  projectId?: string;
  project_id?: string;
  symbols?: Array<SymbolInput | string> | null;
  /** Agent that produced the observation (provenance, never required). */
  agent?: string | null;
  sessionId?: string | null;
  session_id?: string | null;
  /** `project` (default) or `global`. */
  scope?: "project" | "global" | null;
  tags?: string[] | null;
  files?: string[] | null;
  /** Importance from 1 (low) to 5 (high); defaults to 3. */
  importance?: number | string | null;
  /** Expiry timestamp (ISO 8601 or YYYY-MM-DD), stored as ISO UTC. */
  expiresAt?: string | null;
  expires_at?: string | null;
  /** Relative lifetime (e.g. `30d`, `12h`, `45m`); exclusive with expiresAt. */
  ttl?: string | null;
  /** Injected clock for TTL resolution (epoch ms, Date or ISO). */
  now?: number | Date | string | null;
  /** Explicit id, used by deterministic seed/upsert flows. */
  id?: string;
}

export type HandoffStatus = "active" | "superseded" | "closed";

/**
 * A session handoff: the structured "where we left off" record a new session
 * reads before doing anything else. One handoff is active per project; saving a
 * new one supersedes the previous active handoff.
 */
export interface HandoffInput {
  goal: string;
  state: string;
  projectId?: string;
  project_id?: string;
  agent?: string | null;
  sessionId?: string | null;
  session_id?: string | null;
  branch?: string | null;
  filesTouched?: string[] | null;
  files_touched?: string[] | null;
  openQuestions?: string[] | null;
  open_questions?: string[] | null;
  nextSteps?: string[] | null;
  next_steps?: string[] | null;
  decisions?: string[] | null;
  blockers?: string[] | null;
  tags?: string[] | null;
  /** Mark the handoff closed instead of active (it is no longer "current"). */
  closed?: boolean;
}

export interface Handoff {
  id: string;
  project_id: string;
  goal: string;
  state: string;
  status: HandoffStatus;
  agent: string | null;
  session_id: string | null;
  branch: string | null;
  files_touched: string[];
  open_questions: string[];
  next_steps: string[];
  decisions: string[];
  blockers: string[];
  tags: string[];
  /** The handoff that replaced this one when it was superseded. */
  superseded_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface ListHandoffsOptions {
  projectId?: string | null;
  project_id?: string | null;
  allProjects?: boolean | null;
  all_projects?: boolean | null;
  limit?: number | null;
  includeSuperseded?: boolean | null;
  include_superseded?: boolean | null;
  includeClosed?: boolean | null;
  include_closed?: boolean | null;
  includeAll?: boolean | null;
  include_all?: boolean | null;
  all?: boolean | null;
  activeOnly?: boolean | null;
  active_only?: boolean | null;
  status?: HandoffStatus | "all" | string | null;
}

export interface HandoffSearchOptions extends ListHandoffsOptions {
  query: string;
}

export interface HandoffSearchResult extends Handoff {
  rank: number;
}

export interface SearchOptions {
  query: string;
  category?: ObservationCategory | string | null;
  projectId?: string | null;
  project_id?: string | null;
  allProjects?: boolean | null;
  includeSuperseded?: boolean | null;
  include_superseded?: boolean | null;
  /** Include observations whose `expires_at` is at or before now. */
  includeExpired?: boolean | null;
  include_expired?: boolean | null;
  /** Include `scope = global` observations from the cross-project store. */
  includeGlobal?: boolean | null;
  include_global?: boolean | null;
  /**
   * Include global observations shadowed by an active project entry with the
   * same `(topicKey, category)`. Implies `includeGlobal`.
   */
  includeShadowed?: boolean | null;
  include_shadowed?: boolean | null;
  limit?: number | null;
  /**
   * `smart` (default) runs the exact tier and falls back to prefix and substring
   * tiers. `all` keeps the strict conjunction only.
   */
  match?: "smart" | "all" | null;
  /** Reconstruct the active knowledge state as it was at this date/instant. */
  asOf?: string | Date | number | null;
  as_of?: string | Date | number | null;
  /** Injected clock for deterministic recency ranking (epoch ms, Date or ISO). */
  now?: number | Date | string | null;
  /** Recency half-life in days; defaults to DEFAULT_RECENCY_HALF_LIFE_DAYS (90). */
  recencyHalfLifeDays?: number | null;
  recency_half_life_days?: number | null;
  /** Include bm25, keyBoost, recencyFactor, importanceBoost fields per result. */
  explain?: boolean | null;
  /** Override the importance weight (default 0.15). */
  importanceWeight?: number | null;
  importance_weight?: number | null;
  /** Cap returned evidence to this many estimated tokens (`chars/4`). */
  maxTokens?: number | null;
  max_tokens?: number | null;
}

export interface SearchResult extends ObservationWithEntities {
  rank: number;
  /** Final explainable score: higher is better; ordering is score DESC, id ASC. */
  score: number;
  /** Present when `explain` is requested: normalized BM25 in [0, 1]. */
  bm25?: number;
  /** Present when `explain` is requested: exact/segment topic-key boost. */
  keyBoost?: number;
  /** Present when `explain` is requested: recency boost contribution. */
  recencyFactor?: number;
  /** Present when `explain` is requested: importance boost contribution. */
  importanceBoost?: number;
  /** Present only when the entity-link bonus applied. */
  entityBoost?: number;
  /** Present when `asOf` was requested: canonical as-of value. */
  asOf?: string;
  /** Present when `maxTokens` was requested: whether evidence was truncated. */
  truncated?: boolean;
}

export interface DedupEntry {
  kept: string;
  superseded: string;
  title: string;
  reason: "seeded-copy" | "identical-content";
}

export interface DedupReport {
  dryRun: boolean;
  groups: number;
  superseded: number;
  entries: DedupEntry[];
}

export interface DedupOptions {
  projectId?: string | null;
  project_id?: string | null;
  dryRun?: boolean | null;
}

export interface ContextOptions {
  limit?: number | null;
  category?: ObservationCategory | string | null;
  topicKey?: string | null;
  topic_key?: string | null;
  projectId?: string | null;
  project_id?: string | null;
  allProjects?: boolean | null;
  includeSuperseded?: boolean | null;
  include_superseded?: boolean | null;
  /** Include observations whose `expires_at` is at or before now. */
  includeExpired?: boolean | null;
  include_expired?: boolean | null;
  /** Injected clock for expiry filtering (epoch ms, Date or ISO). */
  now?: number | Date | string | null;
  /** Include `scope = global` observations from the cross-project store. */
  includeGlobal?: boolean | null;
  include_global?: boolean | null;
  /**
   * Include global observations shadowed by an active project entry with the
   * same `(topicKey, category)`. Implies `includeGlobal`.
   */
  includeShadowed?: boolean | null;
  include_shadowed?: boolean | null;
}

export interface PromoteObservationOptions {
  category?: string | null;
  reason?: string | null;
}

export interface PromoteObservationResult {
  key: string;
  category: string;
  source: ObservationWithEntities;
  changed: boolean;
  observation: ObservationWithEntities | null;
  superseded: Observation | null;
  reason: string | null;
  message: string;
}

export interface SyncToDiskOptions {
  projectId?: string;
  allProjects?: boolean;
}

export interface LinkSymbolInput {
  observationId?: string;
  observation_id?: string;
  symbol: SymbolInput | string;
  projectId?: string;
}

export interface MemoryStats {
  projects: number;
  observations: number;
  entities: number;
  links: number;
}

export interface MemoryServiceOptions {
  db?: Database.Database;
  dbPath?: string;
  projectRoot?: string;
  /** Environment used for portable storage paths (defaults to `process.env`). */
  env?: NodeJS.ProcessEnv;
}

export const DEFAULT_SESSION_BRIEF_BUDGET = 8_000;
export const MAX_SESSION_BRIEF_BUDGET = 20_000;
export const MAX_SESSION_BRIEF_PATHS = 20;
export const SESSION_BRIEF_RECENT_ACTIVITY_LIMIT = 20;
/**
 * Opt-in escape hatch past every brief cap.
 *
 * `MAX_SESSION_BRIEF_BUDGET` keeps the default brief small, but a large project
 * can legitimately hold more than 20,000 characters of decisions and history.
 * Without this value the ceiling would be a dead end: the truncation marker told
 * callers to raise `budgetChars`, and raising it failed. "all" removes the
 * character budget and the per-section row limits, and appends a diagnostics
 * footer so the full render stays auditable.
 */
export const SESSION_BRIEF_ALL_BUDGET = "all";
export type SessionBriefBudget = number | typeof SESSION_BRIEF_ALL_BUDGET;
/**
 * The user-facing rule for a brief budget, shared by the CLI and the hook so
 * their flag errors cannot drift from the service or MCP schema.
 */
export const SESSION_BRIEF_BUDGET_RULE =
  `a positive integer no greater than ${MAX_SESSION_BRIEF_BUDGET}, or "${SESSION_BRIEF_ALL_BUDGET}" for the complete brief`;

export const DEFAULT_NEIGHBOR_DEPTH = 1;
export const MAX_NEIGHBOR_DEPTH = 2;
export const DEFAULT_NEIGHBOR_LIMIT = 20;
export const MAX_NEIGHBOR_LIMIT = 50;
export const SESSION_BRIEF_RELATED_LIMIT = MAX_NEIGHBOR_LIMIT;

export type NeighborDirection = "outgoing" | "incoming";

export interface NeighborOptions {
  depth?: number | null;
  limit?: number | null;
}

export interface SymbolNeighbor {
  entity: Entity;
  relationType: DependencyRelationType;
  direction: NeighborDirection;
  /** BFS distance from the inspected entity, starting at 1. */
  depth: number;
}

export interface SymbolNeighborGroup {
  direction: NeighborDirection;
  relationType: DependencyRelationType;
  neighbors: SymbolNeighbor[];
}

export interface SymbolNeighbors {
  entity: Entity;
  depth: number;
  limit: number;
  groups: SymbolNeighborGroup[];
  /** Flat, deterministically ordered view of `groups` without duplicate entities. */
  neighbors: SymbolNeighbor[];
  truncated: boolean;
}

export type SessionBriefDetail = "summary" | "full";

export interface SessionBriefOptions {
  paths?: string[] | null;
  /** A character limit, or `"all"` for the complete, uncapped brief. */
  budgetChars?: SessionBriefBudget | null;
  expandGraph?: boolean | null;
  /** "summary" (default) keeps the first 240 characters of each body. */
  detail?: SessionBriefDetail | null;
  /** Show global preferences shadowed by a project entry, marked as shadowed. */
  includeShadowed?: boolean | null;
  include_shadowed?: boolean | null;
  /** Include observations whose `expires_at` is at or before now. */
  includeExpired?: boolean | null;
  include_expired?: boolean | null;
  /** Injected clock for expiry filtering (epoch ms, Date or ISO). */
  now?: number | Date | string | null;
  /** Reconstruct the brief as it was at this date/instant. */
  asOf?: string | Date | number | null;
  as_of?: string | Date | number | null;
}

export interface SessionBriefRequest extends SessionBriefOptions {
  dbPath?: string;
  projectRoot?: string;
  /** An already-open connection, used by the service method and test adapters. */
  db?: Database.Database;
}

export interface SessionBriefProject {
  id: string | null;
  name: string;
  rootPath: string;
  gitRemote: string | null;
}

export interface SessionBriefDecisionGroup {
  topicKey: string;
  decisions: Observation[];
}

export interface SessionBriefCounts {
  /** `null` means the count could not be read; zero is a real, successful count. */
  observations: number | null;
  entities: number | null;
  links: number | null;
}

export interface BriefGlobalObservation extends Observation {
  shadowed?: boolean;
  shadowedBy?: string | null;
}

export interface SessionBriefContent {
  project: SessionBriefProject;
  activeDecisions: {
    keyed: SessionBriefDecisionGroup[];
    unkeyed: Observation[];
  };
  recentActivity: Observation[];
  symbols: Entity[];
  /** Deduplicated graph neighbors of the path-selected symbols. */
  related: SymbolNeighbor[];
  /** The project's active session handoff, when one exists. */
  handoff?: Handoff | null;
  /** Most recent closed/superseded handoff, used only when no handoff is active. */
  lastHandoff?: Handoff | null;
  /** Cross-project `scope = global` observations, when the store exists. */
  globalObservations?: BriefGlobalObservation[];
  /** Derived code-graph fingerprint and freshness, when an index exists. */
  codeGraph?: SessionBriefCodeGraph | null;
  counts: SessionBriefCounts;
  notes: string[];
  budgetChars: SessionBriefBudget;
  detail: SessionBriefDetail;
  /** Canonical as-of value when the brief reconstructs an earlier state. */
  asOf?: string;
}

export interface SessionBriefCodeGraph {
  files: number;
  symbols: number;
  edges: number;
  indexedAt: string | null;
  ageSeconds: number | null;
  staleFiles: number;
  fresh: boolean;
  reason: string;
}

export interface SessionBrief extends SessionBriefContent {
  truncated: boolean;
  markdown: string;
}

export interface SymbolInspectionDependency {
  entity: Entity;
  relationType: DependencyRelationType;
}

export interface SymbolInspection {
  entity: Entity;
  dependencies: {
    outgoing: SymbolInspectionDependency[];
    incoming: SymbolInspectionDependency[];
  };
  /** Bounded depth-1 traversal over the same dependency graph as `neighbors`. */
  neighbors: SymbolNeighbors;
  observations: Observation[];
}

export interface IMemoryService {
  readonly currentProject: Project;
  readonly db: Database.Database;
  saveObservation(input: SaveObservationInput): ObservationWithEntities;
  search(options: SearchOptions): SearchResult[];
  getContext(options?: ContextOptions): ObservationWithEntities[];
  listObservations(options?: ListObservationsOptions): ObservationListItem[];
  getObservationHistory(
    key: string,
    options?: ObservationHistoryOptions
  ): ObservationHistory;
  diffObservation(key: string, options?: ObservationDiffOptions): ObservationDiffResult;
  revertObservation(key: string, options: RevertObservationOptions): RevertObservationResult;
  promoteObservation(
    key: string,
    options?: PromoteObservationOptions
  ): PromoteObservationResult;
  getTimeline(options?: TimelineOptions): TimelineEvent[];
  dedupObservations(options?: DedupOptions): DedupReport;
  findExpiredObservations(options?: {
    projectId?: string | null;
    project_id?: string | null;
    now?: number | Date | string | null;
  }): ExpiredObservation[];
  pruneExpiredObservations(
    options?: PruneExpiredObservationsOptions
  ): PruneExpiredObservationsReport;
  findConflicts(options?: {
    projectId?: string | null;
    project_id?: string | null;
    now?: number | Date | string | null;
  }): MemoryConflict[];
  linkSymbol(
    inputOrObsId: LinkSymbolInput | string,
    symbol?: SymbolInput | string
  ): { observation: Observation; entity: Entity };
  inspectSymbol(
    symbol: string,
    projectId?: string
  ): SymbolInspection | null;
  neighbors(
    identifier: string,
    options?: NeighborOptions
  ): SymbolNeighbors | null;
  getStats(projectId?: string): MemoryStats;
  saveHandoff(input: HandoffInput): Handoff;
  getActiveHandoff(projectId?: string): Handoff | null;
  getHandoff(id: string): Handoff | null;
  listHandoffs(options?: ListHandoffsOptions): Handoff[];
  searchHandoffs(options: HandoffSearchOptions): HandoffSearchResult[];
  searchHandoffs(
    query: string,
    options?: Omit<HandoffSearchOptions, "query">
  ): HandoffSearchResult[];
  closeHandoff(projectId?: string): boolean;
  getSessionBrief(options?: SessionBriefOptions): SessionBrief;
  getKernel(options?: KernelOptions): KernelResult;
  syncToDisk(
    targetPath?: string,
    options?: { projectId?: string; allProjects?: boolean }
  ): { path: string; count: number; handoffs?: number };
  importFromDisk(sourcePath?: string): { imported: number; skipped: number };
  close?(force?: boolean): void;
}

/**
 * Normalizes input symbols into canonical identifier, filePath, and entityType.
 *
 * This is the pure syntactic parser. Storage paths must use
 * {@link resolveSymbolForStorage}, which rejects placeholder file paths and
 * resolves bare names against the indexed graph.
 */
export function normalizeSymbol(symbol: SymbolInput | string): {
  identifier: string;
  filePath: string;
  entityType: EntityType;
} {
  if (!symbol || (typeof symbol !== "string" && typeof symbol !== "object")) {
    return { identifier: "unknown", filePath: "unknown", entityType: "module" };
  }

  if (typeof symbol === "string") {
    const raw = symbol.trim();
    if (!raw) {
      return { identifier: "unknown", filePath: "unknown", entityType: "module" };
    }
    if (raw.includes("::")) {
      const parts = raw.split("::");
      const filePath = parts[0] || "unknown";
      return {
        identifier: raw,
        filePath,
        entityType: "module",
      };
    }
    if (
      raw.includes("/") ||
      raw.endsWith(".ts") ||
      raw.endsWith(".js") ||
      raw.endsWith(".json")
    ) {
      return {
        identifier: raw,
        filePath: raw,
        entityType: "file",
      };
    }
    return {
      identifier: raw,
      filePath: "unknown",
      entityType: "module",
    };
  }

  const rawName = symbol.name?.trim();
  const rawFilePath = (symbol.filePath ?? symbol.file_path)?.trim();
  const rawIdentifier = symbol.identifier?.trim();
  const rawType = (symbol.type ?? symbol.entity_type) as EntityType | undefined;

  let identifier: string;
  if (rawIdentifier) {
    identifier = rawIdentifier;
  } else if (rawFilePath) {
    identifier =
      rawName && rawName !== "default"
        ? `${rawFilePath}::${rawName}`
        : rawFilePath;
  } else if (rawName) {
    identifier = rawName;
  } else {
    identifier = "unknown";
  }

  let filePath: string;
  if (rawFilePath) {
    filePath = rawFilePath;
  } else if (rawIdentifier && rawIdentifier.includes("::")) {
    filePath = rawIdentifier.split("::")[0] || "unknown";
  } else if (
    rawIdentifier &&
    (rawIdentifier.includes("/") ||
      rawIdentifier.endsWith(".ts") ||
      rawIdentifier.endsWith(".js") ||
      rawIdentifier.endsWith(".json"))
  ) {
    filePath = rawIdentifier;
  } else {
    filePath = "unknown";
  }

  let entityType: EntityType = "module";
  if (rawType && (VALID_ENTITY_TYPES as readonly string[]).includes(rawType)) {
    entityType = rawType;
  } else if (rawFilePath && (!rawName || rawName === "default")) {
    entityType = "file";
  }

  return {
    identifier,
    filePath,
    entityType,
  };
}

export interface ResolvedSymbol {
  identifier: string;
  filePath: string;
  entityType: EntityType;
}

function isConcreteFilePath(filePath: string | null | undefined): boolean {
  if (typeof filePath !== "string") return false;
  const trimmed = filePath.trim();
  return trimmed.length > 0 && trimmed.toLowerCase() !== "unknown";
}

function symbolFormatHint(): string {
  return 'Use an object like { name, filePath, type } or a file-qualified string like "src/file.ts::name".';
}

function entityTypeForCodeKind(kind: string): EntityType {
  switch (kind) {
    case "file":
      return "file";
    case "class":
    case "struct":
    case "trait":
    case "enum":
      return "class";
    case "interface":
    case "type":
      return "interface";
    case "function":
    case "method":
      return "function";
    default:
      return "module";
  }
}

function invalidSymbolError(symbol: unknown, detail: string): Error {
  const label =
    typeof symbol === "string" ? `symbol ${JSON.stringify(symbol)}` : "symbol";
  return new Error(`Invalid ${label}: ${detail} ${symbolFormatHint()}`);
}

function validateFileQualifiedIdentifier(identifier: string): void {
  if (!identifier.includes("::")) return;
  const separator = identifier.indexOf("::");
  const filePart = identifier.slice(0, separator).trim();
  const namePart = identifier.slice(separator + 2).trim();
  if (!filePart || !namePart) {
    throw new Error(
      `Invalid symbol "${identifier}": "file::name" requires a non-empty file path and name. ${symbolFormatHint()}`
    );
  }
  if (!isConcreteFilePath(filePart)) {
    throw new Error(
      `Invalid symbol "${identifier}": the file path cannot be empty or "unknown". ${symbolFormatHint()}`
    );
  }
}

function resolveUnanchoredSymbol(
  db: Database.Database,
  projectId: string,
  name: string,
  original: SymbolInput | string
): ResolvedSymbol {
  const lookup = lookupSymbol(db, projectId, name);
  if (lookup.symbol) {
    const filePath = lookup.symbol.file_path?.trim() ?? "";
    if (!isConcreteFilePath(filePath)) {
      throw invalidSymbolError(
        original,
        `the indexed symbol "${lookup.symbol.qualified_name}" has no concrete file path.`
      );
    }
    return {
      identifier:
        lookup.symbol.qualified_name || `${filePath}::${lookup.symbol.name}`,
      filePath,
      entityType: entityTypeForCodeKind(lookup.symbol.kind),
    };
  }
  if (lookup.ambiguous.length > 0) {
    const matches = lookup.ambiguous
      .map((entry) => `${entry.qualified_name} (${entry.file_path})`)
      .join(", ");
    throw new Error(
      `Symbol "${name}" is ambiguous in the indexed graph: ${matches}. ` +
        `Use { name, filePath, type } or a "file::name" string like "${lookup.ambiguous[0]!.qualified_name}" to disambiguate.`
    );
  }

  const escaped = escapeLikePattern(name);
  const entities = db
    .prepare<[string, string, string, string], Entity>(
      `SELECT id, project_id, entity_type, identifier, file_path
       FROM entities
       WHERE project_id = ?
         AND file_path IS NOT NULL
         AND trim(file_path) <> ''
         AND lower(trim(file_path)) <> 'unknown'
         AND (identifier = ?
              OR identifier LIKE '%::' || ? ESCAPE '\\'
              OR identifier LIKE '%.' || ? ESCAPE '\\')
       ORDER BY identifier ASC, id ASC`
    )
    .all(projectId, name, escaped, escaped);
  if (entities.length === 1) {
    const entity = entities[0]!;
    return {
      identifier: entity.identifier,
      filePath: entity.file_path,
      entityType: entity.entity_type,
    };
  }
  if (entities.length > 1) {
    const matches = entities
      .map((entry) => `${entry.identifier} (${entry.file_path})`)
      .join(", ");
    throw new Error(
      `Symbol "${name}" is ambiguous in stored entities: ${matches}. ` +
        `Use { name, filePath, type } or a "file::name" string like "${entities[0]!.identifier}" to disambiguate.`
    );
  }

  const suggestions =
    lookup.suggestions.length > 0
      ? ` Did you mean: ${lookup.suggestions
          .map((entry) => `${entry.qualified_name} (${entry.file_path})`)
          .join(", ")}?`
      : "";
  throw new Error(
    `Symbol "${name}" does not resolve to a unique indexed symbol and is not a file path or "file::name". ` +
      `${symbolFormatHint()}${suggestions} If the code graph is empty, run 'muninn index' first.`
  );
}

/**
 * Resolves a symbol input for storage. Objects with a concrete `filePath`,
 * `file::name` strings, and file-path strings are accepted as-is. A bare name
 * (or an object without a file path) is accepted only when it resolves to
 * exactly one indexed symbol in the code graph (or one concrete stored entity);
 * ambiguous or missing names are rejected before anything is written.
 */
export function resolveSymbolForStorage(
  db: Database.Database,
  projectId: string,
  symbol: SymbolInput | string
): ResolvedSymbol {
  if (!symbol || (typeof symbol !== "string" && typeof symbol !== "object")) {
    throw invalidSymbolError(symbol, "the symbol must be a string or an object.");
  }
  if (typeof symbol === "string") {
    const raw = symbol.trim();
    if (!raw) {
      throw invalidSymbolError(symbol, "the symbol cannot be empty.");
    }
    validateFileQualifiedIdentifier(raw);
  } else {
    const identifier = symbol.identifier?.trim();
    if (identifier) {
      validateFileQualifiedIdentifier(identifier);
    }
    const rawFilePath = symbol.filePath ?? symbol.file_path;
    if (typeof rawFilePath === "string") {
      const trimmed = rawFilePath.trim();
      if (!trimmed) {
        throw invalidSymbolError(symbol, "filePath cannot be empty.");
      }
      if (!isConcreteFilePath(trimmed)) {
        throw new Error(
          `Invalid symbol filePath "${rawFilePath}": use a real file path. ${symbolFormatHint()}`
        );
      }
    }
  }

  const normalized = normalizeSymbol(symbol);
  if (!normalized.identifier.trim() || normalized.identifier === "unknown") {
    throw invalidSymbolError(
      symbol,
      "provide a symbol name, identifier, or file path."
    );
  }
  if (isConcreteFilePath(normalized.filePath)) {
    return {
      identifier: normalized.identifier,
      filePath: normalized.filePath,
      entityType: normalized.entityType,
    };
  }

  const lookupName =
    typeof symbol === "string"
      ? symbol.trim()
      : (symbol.identifier ?? symbol.name ?? "").trim();
  if (
    !lookupName ||
    lookupName.toLowerCase() === "unknown" ||
    lookupName.includes("::")
  ) {
    throw invalidSymbolError(symbol, "file path is missing.");
  }
  return resolveUnanchoredSymbol(db, projectId, lookupName, symbol);
}

/**
 * Safely format query terms for SQLite FTS5 syntax.
 * Escapes special characters, wraps terms in quotes, and safely supports prefix queries.
 * Returns an empty string if no valid search terms remain.
 */
export function sanitizeFtsQuery(query: string): string {
  if (!query || typeof query !== "string") {
    return "";
  }

  const trimmed = query.trim();
  if (!trimmed) {
    return "";
  }

  // Regex to extract double-quoted phrases OR non-whitespace words
  const tokenRegex = /"([^"]*)"|(\S+)/g;
  const terms: string[] = [];
  let match: RegExpExecArray | null;

  while ((match = tokenRegex.exec(trimmed)) !== null) {
    if (match[1] !== undefined) {
      // It was inside double quotes
      const inner = match[1].replace(/"/g, "").trim();
      if (inner && /[\p{L}\p{N}]/u.test(inner)) {
        terms.push(`"${inner}"`);
      }
    } else if (match[2] !== undefined) {
      const raw = match[2].trim();
      const cleaned = raw.replace(/"/g, "");
      if (!cleaned) {
        continue;
      }

      // Check if ends with wildcard *
      if (cleaned.endsWith("*") && cleaned.length > 1) {
        const base = cleaned.slice(0, -1);
        if (/[\p{L}\p{N}]/u.test(base)) {
          terms.push(`"${base}"*`);
          continue;
        }
      }

      // Check if contains letters or numbers
      if (/[\p{L}\p{N}]/u.test(cleaned)) {
        terms.push(`"${cleaned}"`);
      }
    }
  }

  return terms.join(" ");
}

interface SearchFilter {
  category: string | null;
  activeOnly: boolean;
  projectId: string | null;
  asOf: ResolvedAsOf | null;
  includeExpired: boolean;
  expiryNowMs: number;
}

/** Storage failures that must never be swallowed by a fallback tier. */
function isFatalSqliteError(err: unknown): boolean {
  const code =
    typeof err === "object" && err !== null && "code" in err
      ? String((err as { code?: unknown }).code)
      : "";
  const message = err instanceof Error ? err.message : String(err);
  return (
    code.startsWith("SQLITE_IOERR") ||
    code.startsWith("SQLITE_CORRUPT") ||
    code === "SQLITE_NOTADB" ||
    code === "SQLITE_FULL" ||
    code === "SQLITE_CANTOPEN" ||
    /disk i\/o|corrupt|not a database|disk is full/i.test(message)
  );
}

/**
 * Append broad-tier rows after exact-tier rows. Exact rows keep their BM25 order;
 * appended rows receive a monotonic rank just worse than the last exact row so
 * the reported rank always agrees with the returned order.
 */
function mergeSearchRows<T extends { id: string; rank: number }>(
  exact: T[],
  broad: T[]
): T[] {
  if (broad.length === 0) return exact;
  if (exact.length === 0) return broad.slice();
  const seen = new Set(exact.map((row) => row.id));
  const base = Math.max(...exact.map((row) => row.rank));
  const merged = exact.slice();
  let offset = 0;
  for (const row of broad) {
    if (seen.has(row.id)) continue;
    offset += 1;
    merged.push({ ...row, rank: base + offset / 1_000 });
  }
  return merged;
}

function normalizeForDuplicateCheck(value: string): string {
  return value.trim().replace(/\s+/g, " ").toLocaleLowerCase();
}

function clampObservationLimit(
  value: number | null | undefined,
  fallback: number
): number {
  const parsed =
    typeof value === "number" && Number.isFinite(value)
      ? Math.floor(value)
      : fallback;
  return Math.min(Math.max(parsed, 1), 500);
}

function resolveObservationScope(
  value: ObservationScope | "all" | null | undefined
): ObservationScope | "all" {
  if (value === undefined || value === null) return "project";
  if (value === "project" || value === "global" || value === "all") return value;
  throw new Error(`Invalid scope "${value}"; expected "project", "global" or "all"`);
}

/** Newest first, with a stable id tie-break. */
function compareObservationNewestFirst(
  left: Observation,
  right: Observation
): number {
  const byUpdated = timestampMillis(right.updated_at) - timestampMillis(left.updated_at);
  if (byUpdated !== 0) return byUpdated;
  const byCreated = timestampMillis(right.created_at) - timestampMillis(left.created_at);
  if (byCreated !== 0) return byCreated;
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
}

function timelineText(value: string, maxChars = 160): string {
  const flat = value.replace(/\s+/g, " ").trim();
  if (flat.length <= maxChars) return flat;
  return `${flat.slice(0, maxChars - 1).trimEnd()}…`;
}

/**
 * Select expression for a column that may be missing when a database is opened
 * read-only without migrations (session bootstrap and the cross-project store
 * can lag a schema version). Degrading to NULL keeps those reads working
 * instead of dropping the whole brief or global row set.
 */
function observationColumnExpr(
  db: Database.Database,
  column: string,
  qualifier?: string
): string | null {
  try {
    const columns = db
      .prepare<[], { name: string }>("PRAGMA table_info(observations)")
      .all();
    if (columns.some((entry) => entry.name === column)) {
      return qualifier ? `${qualifier}.${column}` : column;
    }
    return null;
  } catch {
    return null;
  }
}

function observationColumnOrNull(
  db: Database.Database,
  column: string,
  qualifier?: string
): string {
  return observationColumnExpr(db, column, qualifier) ?? `NULL AS ${column}`;
}

interface ObservationMetadataRow {
  importance?: number | string | null;
  expires_at?: string | null;
  expiresAt?: string | null;
}

function withObservationMetadata<T extends ObservationMetadataRow>(
  row: T
): Omit<T, "expiresAt"> & {
  importance: number;
  expires_at: string | null;
  expiresAt: string | null;
} {
  const rawImportance = Number(row.importance);
  const importance =
    Number.isFinite(rawImportance) && rawImportance >= 1 && rawImportance <= 5
      ? Math.trunc(rawImportance)
      : DEFAULT_OBSERVATION_IMPORTANCE;
  const expiresAt = row.expires_at ?? row.expiresAt ?? null;
  return {
    ...row,
    importance,
    expires_at: expiresAt,
    expiresAt,
  };
}

/** Collapse observations with identical title and content, keeping the first. */
function collapseDuplicateRows<T extends { title: string; content: string }>(
  rows: T[]
): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const row of rows) {
    const key = `${normalizeForDuplicateCheck(row.title)}\u0000${normalizeForDuplicateCheck(row.content)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(row);
  }
  return out;
}

function sessionBriefError(err: unknown): string {
  if (err instanceof Error && err.message.trim()) return err.message.trim();
  const message = String(err).trim();
  return message || "unknown error";
}

/**
 * The single source of truth for a brief budget, shared by the service, the MCP
 * schema, the CLI and the session-start hook.
 *
 * Every surface used to resolve this independently, which is how the hook ended
 * up silently clamping a requested 60,000 to 20,000. Rejecting an oversized
 * numeric budget here is intentional: the error names the `"all"` escape hatch
 * instead of leaving the caller with a truncation marker they cannot satisfy.
 */
export function resolveSessionBriefBudget(
  value: SessionBriefBudget | null | undefined
): SessionBriefBudget {
  if (value === SESSION_BRIEF_ALL_BUDGET) return SESSION_BRIEF_ALL_BUDGET;
  const budget = value ?? DEFAULT_SESSION_BRIEF_BUDGET;
  if (typeof budget !== "number" || !Number.isInteger(budget) || budget <= 0) {
    throw new Error(
      `budgetChars must be a positive integer or "${SESSION_BRIEF_ALL_BUDGET}"`
    );
  }
  if (budget > MAX_SESSION_BRIEF_BUDGET) {
    throw new Error(
      `budgetChars cannot exceed ${MAX_SESSION_BRIEF_BUDGET} characters; pass "${SESSION_BRIEF_ALL_BUDGET}" for the complete brief`
    );
  }
  return budget;
}

/**
 * "all" is an explicit request for the complete brief, so it also means full
 * bodies unless the caller asked for a summary explicitly.
 */
function resolveSessionBriefDetail(
  detail: SessionBriefDetail | null | undefined,
  budget: SessionBriefBudget
): SessionBriefDetail {
  if (detail === "full" || detail === "summary") return detail;
  return budget === SESSION_BRIEF_ALL_BUDGET ? "full" : "summary";
}

/**
 * Resolve file/directory selections against the project root without touching the
 * filesystem. The result is a deduplicated list of project-relative POSIX paths;
 * an empty string means "the whole project root".
 */
function resolveSessionBriefPaths(
  paths: string[] | null | undefined,
  rootPath: string
): string[] {
  const rawPaths = paths ?? [];
  if (rawPaths.length > MAX_SESSION_BRIEF_PATHS) {
    throw new Error(
      `At most ${MAX_SESSION_BRIEF_PATHS} paths may be requested for a session brief`
    );
  }

  const root = path.resolve(rootPath);
  const resolved = rawPaths.map((raw) => {
    if (typeof raw !== "string") {
      throw new Error("Session brief paths must be strings");
    }
    const trimmed = raw.trim();
    if (!trimmed) {
      throw new Error("Session brief paths cannot be empty");
    }
    // Accept Windows and POSIX separators, then compare in one canonical form.
    const withPlatformSeparators = trimmed.replace(/\\/g, path.sep);
    const absolute = path.isAbsolute(withPlatformSeparators)
      ? path.resolve(withPlatformSeparators)
      : path.resolve(root, withPlatformSeparators);
    const relative = path.relative(root, absolute);
    if (
      relative === ".." ||
      relative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relative)
    ) {
      throw new Error(
        `Path "${raw}" is outside the project root ${root}`
      );
    }
    return relative.split(path.sep).filter(Boolean).join("/");
  });

  return [...new Set(resolved)];
}

function normalizeIndexedFilePath(filePath: string, rootPath: string): string {
  let normalized = filePath.replace(/\\/g, "/");
  if (path.isAbsolute(filePath)) {
    const relative = path.relative(path.resolve(rootPath), path.resolve(filePath));
    if (
      relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative)
    ) {
      normalized = relative.replace(/\\/g, "/");
    }
  }
  return normalized
    .replace(/^\.\/+/, "")
    .replace(/\/+/g, "/")
    .replace(/\/$/, "");
}

function entityMatchesSelectedPaths(
  entityPath: string,
  selectedPaths: string[],
  rootPath: string
): boolean {
  if (selectedPaths.length === 0) return false;
  const normalized = normalizeIndexedFilePath(entityPath, rootPath);
  return selectedPaths.some(
    (selected) =>
      selected === "" ||
      normalized === selected ||
      normalized.startsWith(`${selected}/`)
  );
}

const NEIGHBOR_RELATION_ORDER: ReadonlyArray<DependencyRelationType> = [
  "imports",
  "calls",
  "implements",
  "extends",
  "references",
];

function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, "\\$&");
}

function compareEntities(left: Entity, right: Entity): number {
  if (left.identifier !== right.identifier) {
    return left.identifier < right.identifier ? -1 : 1;
  }
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
}

/**
 * Resolves an entity using the same exact, suffix, and prefix/path tiers used by
 * symbol inspection. Callers always pass a concrete project id.
 */
function resolveEntityByIdentifier(
  db: Database.Database,
  projectId: string,
  identifier: string
): Entity | undefined {
  if (!identifier || typeof identifier !== "string" || !identifier.trim()) {
    return undefined;
  }

  const query = identifier.trim();
  const exact = db
    .prepare<[string, string], Entity>(
      `SELECT id, project_id, entity_type, identifier, file_path
       FROM entities
       WHERE project_id = ? AND identifier = ?`
    )
    .get(projectId, query);
  if (exact) return exact;

  const escapedQuery = escapeLikePattern(query);
  const suffix = db
    .prepare<[string, string, string], Entity>(
      `SELECT id, project_id, entity_type, identifier, file_path
       FROM entities
       WHERE project_id = ? AND (identifier LIKE '%::' || ? ESCAPE '\\' OR identifier LIKE '%.' || ? ESCAPE '\\')
       ORDER BY identifier ASC, id ASC
       LIMIT 1`
    )
    .get(projectId, escapedQuery, escapedQuery);
  if (suffix) return suffix;

  return db
    .prepare<[string, string, string], Entity>(
      `SELECT id, project_id, entity_type, identifier, file_path
       FROM entities
       WHERE project_id = ? AND (identifier LIKE ? || '%' ESCAPE '\\' OR file_path = ?)
       ORDER BY identifier ASC, id ASC
       LIMIT 1`
    )
    .get(projectId, escapedQuery, query);
}

function toJsonArray(values?: string[] | null): string | null {
  if (!Array.isArray(values)) return null;
  const cleaned = values
    .map((value) => String(value).trim())
    .filter((value) => value.length > 0);
  return cleaned.length > 0 ? JSON.stringify(cleaned) : null;
}

function parseJsonArray(raw?: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((value): value is string => typeof value === "string")
      : [];
  } catch {
    return [];
  }
}

function normalizeTagList(tags: ReadonlyArray<string>): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of tags) {
    const tag = String(value).trim();
    if (!tag || seen.has(tag)) continue;
    seen.add(tag);
    result.push(tag);
  }
  return result;
}

function sameTagSet(
  left: ReadonlyArray<string>,
  right: ReadonlyArray<string>
): boolean {
  const a = new Set(normalizeTagList(left));
  const b = new Set(normalizeTagList(right));
  if (a.size !== b.size) return false;
  for (const tag of a) {
    if (!b.has(tag)) return false;
  }
  return true;
}

interface ObservationRowWithId extends Observation {
  row_id: number;
}

interface SearchRow extends Observation {
  rank: number;
  successor_created_at?: string | null;
}

interface GlobalObservationRow extends Observation {
  rank: number;
  successor_created_at?: string | null;
}

interface HandoffRow {
  id: string;
  project_id: string;
  goal: string;
  state: string;
  status: HandoffStatus;
  agent: string | null;
  session_id: string | null;
  branch: string | null;
  files_touched: string | null;
  open_questions: string | null;
  next_steps: string | null;
  decisions: string | null;
  blockers: string | null;
  tags: string | null;
  superseded_by: string | null;
  created_at: string;
  updated_at: string;
}

const HANDOFF_COLUMNS = `id, project_id, goal, state, status, agent, session_id, branch,
  files_touched, open_questions, next_steps, decisions, blockers, tags, superseded_by,
  created_at, updated_at`;

function rowToHandoff(row: HandoffRow): Handoff {
  return {
    id: row.id,
    project_id: row.project_id,
    goal: row.goal,
    state: row.state,
    status: row.status,
    agent: row.agent,
    session_id: row.session_id,
    branch: row.branch,
    files_touched: parseJsonArray(row.files_touched),
    open_questions: parseJsonArray(row.open_questions),
    next_steps: parseJsonArray(row.next_steps),
    decisions: parseJsonArray(row.decisions),
    blockers: parseJsonArray(row.blockers),
    tags: parseJsonArray(row.tags),
    superseded_by: row.superseded_by ?? null,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

/**
 * Resolves which handoff statuses a listing or search should include.
 * Explicit `status` wins; otherwise the legacy include flags apply, with
 * `defaultStatuses` supplying the default for the caller (list vs search).
 */
function resolveHandoffStatuses(
  options: ListHandoffsOptions | undefined,
  defaultStatuses: HandoffStatus[] | null
): HandoffStatus[] | null {
  const rawStatus =
    typeof options?.status === "string"
      ? options.status.trim().toLowerCase()
      : undefined;
  if (rawStatus) {
    if (rawStatus === "all") return null;
    if (
      rawStatus === "active" ||
      rawStatus === "superseded" ||
      rawStatus === "closed"
    ) {
      return [rawStatus];
    }
    throw new Error(
      `Invalid handoff status "${options?.status}"; expected "active", "superseded", "closed" or "all"`
    );
  }
  if (options?.all === true || options?.includeAll === true || options?.include_all === true) {
    return null;
  }
  if (options?.activeOnly === true || options?.active_only === true) {
    return ["active"];
  }
  const includeSuperseded =
    options?.includeSuperseded ?? options?.include_superseded;
  const includeClosed = options?.includeClosed ?? options?.include_closed;
  if (includeSuperseded === true && includeClosed === false) {
    return ["active", "superseded"];
  }
  if (includeSuperseded === true) return null;
  if (includeClosed === true) {
    return includeSuperseded === false
      ? ["active", "closed"]
      : ["active", "superseded", "closed"];
  }
  if (includeSuperseded === false || includeClosed === false) {
    return ["active"];
  }
  return defaultStatuses;
}

function handoffStatusWhere(
  statuses: HandoffStatus[] | null,
  column: string
): { clause: string; params: string[] } {
  if (!statuses) return { clause: "", params: [] };
  if (statuses.length === 1) {
    return { clause: ` AND ${column} = ?`, params: [statuses[0]] };
  }
  return {
    clause: ` AND ${column} IN (${statuses.map(() => "?").join(", ")})`,
    params: statuses,
  };
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`);
}

function requireNonEmpty(value: string | null | undefined, label: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${label} is required and cannot be empty`);
  }
  return value.trim();
}

function resolveNeighborDepth(value: number | null | undefined): number {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return DEFAULT_NEIGHBOR_DEPTH;
  }
  const depth = Math.floor(value);
  if (depth < 1) return DEFAULT_NEIGHBOR_DEPTH;
  return Math.min(depth, MAX_NEIGHBOR_DEPTH);
}

function resolveNeighborLimit(
  value: number | null | undefined,
  allowUnbounded = false
): number {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return DEFAULT_NEIGHBOR_LIMIT;
  }
  const limit = Math.floor(value);
  if (limit < 1) return DEFAULT_NEIGHBOR_LIMIT;
  // Only the complete-brief path opts out of the public 50-neighbor cap.
  return allowUnbounded ? limit : Math.min(limit, MAX_NEIGHBOR_LIMIT);
}

interface NeighborEdgeRow extends Entity {
  relation_type: DependencyRelationType;
}

function collectNeighbors(
  db: Database.Database,
  root: Entity,
  depthValue?: number | null,
  limitValue?: number | null,
  options?: { unboundedLimit?: boolean }
): SymbolNeighbors {
  const depth = resolveNeighborDepth(depthValue);
  const limit = resolveNeighborLimit(limitValue, options?.unboundedLimit);
  const visited = new Set<string>([root.id]);
  const flat: SymbolNeighbor[] = [];
  let frontier: Entity[] = [root];
  let truncated = false;

  const outgoingStatement = db.prepare<[string], NeighborEdgeRow>(
    `SELECT e.id, e.project_id, e.entity_type, e.identifier, e.file_path, ed.relation_type
     FROM entity_dependencies ed
     JOIN entities e ON e.id = ed.target_entity_id
     WHERE ed.source_entity_id = ?
     ORDER BY ed.relation_type ASC, e.identifier ASC, e.id ASC`
  );
  const incomingStatement = db.prepare<[string], NeighborEdgeRow>(
    `SELECT e.id, e.project_id, e.entity_type, e.identifier, e.file_path, ed.relation_type
     FROM entity_dependencies ed
     JOIN entities e ON e.id = ed.source_entity_id
     WHERE ed.target_entity_id = ?
     ORDER BY ed.relation_type ASC, e.identifier ASC, e.id ASC`
  );

  outer: for (let level = 1; level <= depth && frontier.length > 0; level++) {
    const nextFrontier: Entity[] = [];
    const orderedFrontier = [...frontier].sort(compareEntities);
    for (const current of orderedFrontier) {
      const directions: Array<{
        direction: NeighborDirection;
        rows: NeighborEdgeRow[];
      }> = [
        { direction: "outgoing", rows: outgoingStatement.all(current.id) },
        { direction: "incoming", rows: incomingStatement.all(current.id) },
      ];

      for (const { direction, rows } of directions) {
        const orderedRows = [...rows].sort((left, right) => {
          const leftRelation = NEIGHBOR_RELATION_ORDER.indexOf(
            left.relation_type
          );
          const rightRelation = NEIGHBOR_RELATION_ORDER.indexOf(
            right.relation_type
          );
          if (leftRelation !== rightRelation) {
            return leftRelation - rightRelation;
          }
          return compareEntities(left, right);
        });

        for (const row of orderedRows) {
          if (visited.has(row.id)) continue;
          if (flat.length >= limit) {
            truncated = true;
            break outer;
          }
          visited.add(row.id);
          const entity: Entity = {
            id: row.id,
            project_id: row.project_id,
            entity_type: row.entity_type,
            identifier: row.identifier,
            file_path: row.file_path,
          };
          flat.push({
            entity,
            relationType: row.relation_type,
            direction,
            depth: level,
          });
          nextFrontier.push(entity);
        }
      }
    }
    frontier = nextFrontier;
  }

  const groupsByKey = new Map<string, SymbolNeighborGroup>();
  for (const neighbor of flat) {
    const key = `${neighbor.direction}:${neighbor.relationType}`;
    const existing = groupsByKey.get(key);
    if (existing) {
      existing.neighbors.push(neighbor);
    } else {
      groupsByKey.set(key, {
        direction: neighbor.direction,
        relationType: neighbor.relationType,
        neighbors: [neighbor],
      });
    }
  }

  return {
    entity: root,
    depth,
    limit,
    groups: [...groupsByKey.values()],
    neighbors: flat,
    truncated,
  };
}

function deriveSessionBriefProject(rootPath: string): SessionBriefProject {
  const root = path.resolve(rootPath);
  return {
    id: null,
    name: path.basename(root) || "project",
    rootPath: root,
    gitRemote: tryGetGitRemote(root),
  };
}

function sessionBriefProjectFromRow(project: Project): SessionBriefProject {
  return {
    id: project.id,
    name: project.name,
    rootPath: project.root_path,
    gitRemote: project.git_remote,
  };
}

function findSessionBriefProjectRow(
  db: Database.Database,
  rootPath: string
): Project | undefined {
  const root = path.resolve(rootPath);
  return db
    .prepare<[string], Project>(
      `SELECT id, name, git_remote, root_path, created_at
       FROM projects
       WHERE root_path = ?`
    )
    .get(root);
}

function formatCount(count: number | null): string {
  return count === null ? "unavailable" : String(count);
}

function formatGraphAge(ageSeconds: number | null): string | null {
  if (ageSeconds === null) return null;
  if (ageSeconds < 90) return `${ageSeconds}s ago`;
  const minutes = Math.round(ageSeconds / 60);
  if (minutes < 90) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

/** First line of a body, bounded, for the summary rendering of the brief. */
function briefSummary(content: string, maxChars = 150): string {
  const flat = content.replace(/\s+/g, " ").trim();
  if (flat.length <= maxChars) return flat;
  const cut = flat.slice(0, maxChars);
  const lastSpace = cut.lastIndexOf(" ");
  const body = lastSpace > maxChars * 0.6 ? cut.slice(0, lastSpace) : cut;
  return `${body.trim()} …`;
}

function appendBriefObservation(
  lines: string[],
  observation: Observation,
  labelSuperseded: boolean,
  detail: SessionBriefDetail = "summary",
  summaryChars = 150
): void {
  const supersededLabel =
    labelSuperseded && observation.status === "superseded"
      ? ` — SUPERSEDED${
          observation.superseded_by
            ? ` (replaced by \`${observation.superseded_by}\`)`
            : ""
        }`
      : "";
  lines.push(
    `- **${observation.title}** \`[${observation.category}]\`${supersededLabel}`
  );
  if (observation.topic_key) {
    lines.push(`  Topic key: \`${observation.topic_key}\``);
  }
  if (detail === "full") {
    for (const contentLine of observation.content.split(/\r?\n/)) {
      lines.push(`  ${contentLine}`);
    }
    return;
  }
  lines.push(`  ${briefSummary(observation.content, summaryChars)}`);
}

function buildSessionBriefMarkdown(content: SessionBriefContent): string {
  const lines: string[] = [];
  lines.push(`# Session Brief: ${content.project.name}`, "");
  lines.push("## Project");
  lines.push(`- Name: ${content.project.name}`);
  lines.push(`- Root: \`${content.project.rootPath}\``);
  if (content.project.id) {
    lines.push(`- ID: \`${content.project.id}\``);
  }
  if (content.asOf) {
    lines.push(`- As of: ${content.asOf}`);
  }
  if (content.project.gitRemote) {
    lines.push(`- Git remote: ${content.project.gitRemote}`);
  }

  // Continuity comes before history: a fresh session needs to know what was in
  // progress before it needs the decision log.
  if (content.handoff) {
    const handoff = content.handoff;
    lines.push("", "## Where we left off");
    lines.push(`- Goal: ${handoff.goal}`);
    lines.push(
      `- State: ${
        (content.detail ?? "summary") === "summary"
          ? briefSummary(handoff.state, 250)
          : handoff.state
      }`
    );
    if (handoff.agent) lines.push(`- Agent: ${handoff.agent}`);
    if (handoff.session_id) lines.push(`- Session: ${handoff.session_id}`);
    if (handoff.branch) lines.push(`- Branch: ${handoff.branch}`);
    if (handoff.files_touched.length > 0) {
      lines.push(`- Files touched: ${handoff.files_touched.join(", ")}`);
    }
    if (handoff.next_steps.length > 0) {
      const summaryMode = (content.detail ?? "summary") === "summary";
      const steps = summaryMode
        ? handoff.next_steps.slice(0, 3)
        : handoff.next_steps;
      lines.push("", "### Next steps");
      steps.forEach((step, index) => {
        lines.push(`${index + 1}. ${summaryMode ? briefSummary(step, 100) : step}`);
      });
      if (steps.length < handoff.next_steps.length) {
        lines.push(`- (+${handoff.next_steps.length - steps.length} more)`);
      }
    }
    if (handoff.open_questions.length > 0) {
      const summaryMode = (content.detail ?? "summary") === "summary";
      const questions = summaryMode
        ? handoff.open_questions.slice(0, 3)
        : handoff.open_questions;
      lines.push("", "### Open questions");
      for (const question of questions) {
        lines.push(
          `- ${summaryMode ? briefSummary(question, 100) : question}`
        );
      }
      if (questions.length < handoff.open_questions.length) {
        lines.push(`- (+${handoff.open_questions.length - questions.length} more)`);
      }
    }
    if (handoff.blockers.length > 0) {
      lines.push("", "### Blockers");
      for (const blocker of handoff.blockers) {
        lines.push(`- ${blocker}`);
      }
    }
    if (handoff.decisions.length > 0) {
      lines.push("", "### Decisions linked to this handoff");
      for (const decision of handoff.decisions) {
        lines.push(`- \`${decision}\``);
      }
    }
  } else if (content.lastHandoff) {
    const handoff = content.lastHandoff;
    const summaryMode = (content.detail ?? "summary") === "summary";
    lines.push("", "## Last handoff (closed)");
    lines.push(`- Goal: ${handoff.goal}`);
    lines.push(
      `- State: ${
        summaryMode ? briefSummary(handoff.state, 250) : handoff.state
      }`
    );
    if (handoff.next_steps.length > 0) {
      const steps = summaryMode
        ? handoff.next_steps.slice(0, 3)
        : handoff.next_steps;
      lines.push("", "### Next steps");
      steps.forEach((step, index) => {
        lines.push(`${index + 1}. ${summaryMode ? briefSummary(step, 100) : step}`);
      });
      if (steps.length < handoff.next_steps.length) {
        lines.push(`- (+${handoff.next_steps.length - steps.length} more)`);
      }
    }
    lines.push(`- Updated: ${handoff.updated_at}`);
  }

  if (content.globalObservations && content.globalObservations.length > 0) {
    lines.push("", "## Global preferences");
    const globals =
      (content.detail ?? "summary") === "summary"
        ? content.globalObservations.slice(0, 2)
        : content.globalObservations;
    for (const observation of globals) {
      const firstLine = observation.content.split("\n").find((line) => line.trim()) ?? "";
      const shadowed = observation.shadowed ? " (shadowed by project)" : "";
      lines.push(
        `- **${observation.title}** ` +
          `[${observation.category}] ${firstLine.slice(0, 140)}${shadowed}`
      );
    }
  }

  lines.push("", "## Counts");
  lines.push(`- Observations: ${formatCount(content.counts.observations)}`);
  lines.push(`- Entities: ${formatCount(content.counts.entities)}`);
  lines.push(`- Links: ${formatCount(content.counts.links)}`);

  if (content.codeGraph) {
    const graph = content.codeGraph;
    const age = formatGraphAge(graph.ageSeconds);
    lines.push("", "## Code graph");
    lines.push(
      `- ${graph.files} file(s), ${graph.symbols} symbol(s), ${graph.edges} edge(s)` +
        (age ? `; last indexed ${age}` : "")
    );
    if (!graph.fresh) {
      lines.push(
        `- STALE: ${graph.reason}. Run \`muninn index\` or \`muninn_project\` with action \`index\` before trusting graph answers.`
      );
    }
  }

  const briefDetail = content.detail ?? "summary";
  const keyedDecisions = content.activeDecisions.keyed;
  const unkeyedDecisions = content.activeDecisions.unkeyed;
  const decisionTotal =
    keyedDecisions.reduce((sum, group) => sum + group.decisions.length, 0) +
    unkeyedDecisions.length;
  // A summary brief is a table of contents, not the archive: cap the list and
  // tell the reader how to reach the rest with a search.
  const decisionLimit = briefDetail === "summary" ? 10 : Number.POSITIVE_INFINITY;
  let emittedDecisions = 0;
  const emitDecision = (decision: Observation): void => {
    if (emittedDecisions >= decisionLimit) return;
    appendBriefObservation(lines, decision, false, briefDetail, 75);
    emittedDecisions += 1;
  };
  if (decisionTotal > 0) {
    lines.push("", "## Active Decisions");
    for (const group of keyedDecisions) {
      const visible = group.decisions.slice(
        0,
        Math.max(0, decisionLimit - emittedDecisions)
      );
      if (visible.length === 0) break;
      lines.push("", `### Topic: ${group.topicKey}`);
      for (const decision of visible) emitDecision(decision);
    }
    if (unkeyedDecisions.length > 0 && emittedDecisions < decisionLimit) {
      lines.push("", "### Unkeyed decisions");
      for (const decision of unkeyedDecisions) emitDecision(decision);
    }
    if (emittedDecisions < decisionTotal) {
      lines.push(
        "",
        `_${decisionTotal - emittedDecisions} more decision(s) omitted from this summary; find them with \`muninn_search\` or the topic key._`
      );
    }
  }

  if (content.recentActivity.length > 0) {
    const activity = content.recentActivity.slice(
      0,
      briefDetail === "summary" ? 3 : content.recentActivity.length
    );
    lines.push("", "## Recent Activity");
    for (const observation of activity) {
      appendBriefObservation(lines, observation, true, briefDetail, 100);
    }
  }

  if (content.symbols.length > 0) {
    lines.push("", "## Indexed Symbols");
    for (const symbol of content.symbols) {
      lines.push(
        `- \`${symbol.identifier}\` (${symbol.entity_type}) — \`${symbol.file_path}\``
      );
    }
  }

  if (content.related.length > 0) {
    lines.push("", "## Related Symbols");
    for (const neighbor of content.related) {
      lines.push(
        `- \`${neighbor.entity.identifier}\` (${neighbor.entity.entity_type}) — \`${neighbor.entity.file_path}\``
      );
    }
  }

  if (content.notes.length > 0) {
    lines.push("", "## Notes");
    for (const note of content.notes) {
      lines.push(`- ${note}`);
    }
  }

  return lines.join("\n").trimEnd();
}

/** Locale-independent thousands grouping: the marker must be byte-stable. */
function groupDigits(value: number): string {
  return String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/**
 * The marker always offers a way out. The previous wording ("increase
 * budgetChars to see the rest") was a dead end once the numeric ceiling was
 * reached, which is exactly where it was printed.
 */
function truncationMarker(budgetChars: number, totalChars: number): string {
  return (
    `\n\n[truncated: showing ${groupDigits(budgetChars)} of ${groupDigits(totalChars)} characters; ` +
    `numeric budgets cap at ${groupDigits(MAX_SESSION_BRIEF_BUDGET)} — ` +
    `pass budgetChars "${SESSION_BRIEF_ALL_BUDGET}" for the complete brief, ` +
    `narrow it with paths, or use muninn_explore]`
  );
}

function applySessionBriefBudget(
  markdown: string,
  budgetChars: SessionBriefBudget
): { markdown: string; truncated: boolean } {
  if (budgetChars === SESSION_BRIEF_ALL_BUDGET) {
    return { markdown, truncated: false };
  }
  if (markdown.length <= budgetChars) {
    return { markdown, truncated: false };
  }

  const marker = truncationMarker(budgetChars, markdown.length);
  if (budgetChars <= marker.length) {
    // Use a compact marker in small budgets so some useful content still fits.
    // Even a one-character budget must remain bounded and visibly clipped.
    const shortMarker = "[truncated]";
    const contentBudget = budgetChars - shortMarker.length;
    if (contentBudget > 0) {
      return {
        markdown: markdown.slice(0, contentBudget) + shortMarker,
        truncated: true,
      };
    }
    return {
      markdown: (
        shortMarker.slice(0, Math.max(0, budgetChars - 1)) + "…"
      ).slice(0, budgetChars),
      truncated: true,
    };
  }

  const keep = budgetChars - marker.length;
  return {
    markdown: markdown.slice(0, keep) + marker,
    truncated: true,
  };
}

/**
 * Shared deterministic Markdown renderer used by the library, MCP and CLI.
 * It measures the complete output, including headings, notes, and the marker,
 * against `content.budgetChars`.
 */
export function renderSessionBrief(content: SessionBriefContent): string {
  return renderSessionBriefWithStatus(content).markdown;
}

/**
 * The renderer plus whether the budget actually clipped the output, so the
 * service can report `truncated` without rendering twice.
 */
function renderSessionBriefWithStatus(content: SessionBriefContent): {
  markdown: string;
  truncated: boolean;
} {
  const body = buildSessionBriefMarkdown(content);
  if (content.budgetChars === SESSION_BRIEF_ALL_BUDGET) {
    return {
      markdown: `${body}\n\n${sessionBriefDiagnostics(content, body.length)}`,
      truncated: false,
    };
  }
  return applySessionBriefBudget(body, content.budgetChars);
}

/**
 * An uncapped brief is still diagnosable: the footer states how much was
 * rendered and how many rows each section contributes, so a caller that asked
 * for "all" can tell a complete brief from a suspiciously short one.
 */
function sessionBriefDiagnostics(
  content: SessionBriefContent,
  characters: number
): string {
  const decisions =
    content.activeDecisions.keyed.reduce(
      (total, group) => total + group.decisions.length,
      0
    ) + content.activeDecisions.unkeyed.length;
  return [
    `_Full brief: ${groupDigits(characters)} characters of content`,
    plural(decisions, "active decision"),
    plural(content.recentActivity.length, "recent observation"),
    plural(content.symbols.length, "indexed symbol"),
    plural(content.related.length, "related symbol"),
    plural(content.globalObservations?.length ?? 0, "global preference"),
  ].join(" · ") + "_";
}

function assembleSessionBrief(
  db: Database.Database,
  project: SessionBriefProject,
  projectId: string | null,
  selectedPaths: string[],
  budgetChars: SessionBriefBudget,
  notes: string[],
  expandGraph: boolean = true,
  detail: SessionBriefDetail = "summary",
  includeShadowed: boolean = false,
  asOf: ResolvedAsOf | null = null,
  includeExpired: boolean = false,
  expiryNowMs: number = Date.now()
): SessionBrief {
  // "all" lifts every cap, not just the character budget: a caller asking for
  // the complete brief must not silently lose the tail of each section either.
  const unbounded = budgetChars === SESSION_BRIEF_ALL_BUDGET;
  const asOfMs = asOf?.ms ?? null;
  const asOfSeconds = asOf?.seconds ?? null;
  const expiryFilter = (
    targetDb: Database.Database,
    alias?: string
  ): { sql: string; params: number[] } => {
    if (includeExpired) return { sql: "", params: [] };
    const expr = observationColumnExpr(targetDb, "expires_at", alias);
    if (!expr) return { sql: "", params: [] };
    const clause = observationNotExpiredClause(expr, expiryNowMs);
    return { sql: ` AND ${clause.clause}`, params: clause.params };
  };
  let counts: SessionBriefCounts = {
    observations: 0,
    entities: 0,
    links: 0,
  };
  let keyed: SessionBriefDecisionGroup[] = [];
  let unkeyed: Observation[] = [];
  let recentActivity: Observation[] = [];
  let symbols: Entity[] = [];
  const related: SymbolNeighbor[] = [];

  if (projectId) {
    let countObservations: number | undefined;
    let countLinks: number | undefined;
    const observationExpiry = expiryFilter(db);
    const linkExpiry = expiryFilter(db, "o");
    if (asOf && asOfSeconds !== null) {
      const observationExists = asOfExistsClause("", asOfSeconds);
      countObservations = db
        .prepare<Array<string | number>, { count: number }>(
          `SELECT COUNT(*) as count FROM observations
           WHERE project_id = ? AND ${observationExists.clause}${observationExpiry.sql}`
        )
        .get(
          projectId,
          ...observationExists.params,
          ...observationExpiry.params
        )?.count;
      const linkExists = asOfExistsClause("o", asOfSeconds);
      countLinks = db
        .prepare<Array<string | number>, { count: number }>(
          `SELECT COUNT(*) as count
           FROM observation_entities oe
           JOIN observations o ON o.id = oe.observation_id
           WHERE o.project_id = ? AND ${linkExists.clause}${linkExpiry.sql}`
        )
        .get(projectId, ...linkExists.params, ...linkExpiry.params)?.count;
    } else {
      countObservations = db
        .prepare<Array<string | number>, { count: number }>(
          `SELECT COUNT(*) as count FROM observations
           WHERE project_id = ?${observationExpiry.sql}`
        )
        .get(projectId, ...observationExpiry.params)?.count;
      countLinks = db
        .prepare<Array<string | number>, { count: number }>(
          `SELECT COUNT(*) as count
           FROM observation_entities oe
           JOIN observations o ON o.id = oe.observation_id
           WHERE o.project_id = ?${linkExpiry.sql}`
        )
        .get(projectId, ...linkExpiry.params)?.count;
    }
    const countEntities = db
      .prepare<[string], { count: number }>(
        "SELECT COUNT(*) as count FROM entities WHERE project_id = ?"
      )
      .get(projectId)?.count;

    counts = {
      observations: countObservations ?? 0,
      entities: countEntities ?? 0,
      links: countLinks ?? 0,
    };

    const briefSupersedes = observationColumnOrNull(db, "supersedes");
    const briefImportance = observationColumnOrNull(db, "importance");
    const briefExpiresAt = observationColumnOrNull(db, "expires_at");
    const decisionExpiry = expiryFilter(db);
    let decisions: Observation[];
    if (asOf && asOfSeconds !== null) {
      const temporal = asOfActiveClause("", asOfSeconds);
      decisions = db
        .prepare<Array<string | number>, Observation>(
          `SELECT id, project_id, category, title, content, topic_key, status,
                  superseded_by, ${briefSupersedes}, ${briefImportance},
                  ${briefExpiresAt}, created_at, updated_at
           FROM observations
           WHERE project_id = ? AND category = 'decision' AND ${temporal.clause}${decisionExpiry.sql}
           ORDER BY topic_key ASC, updated_at DESC, created_at DESC, rowid DESC`
        )
        .all(projectId, ...temporal.params, ...decisionExpiry.params)
        .map((row) => ({
          ...withObservationMetadata(row),
          status: "active",
          superseded_by: null,
        }));
    } else {
      decisions = db
        .prepare<Array<string | number>, Observation>(
          `SELECT id, project_id, category, title, content, topic_key, status,
                  superseded_by, ${briefSupersedes}, ${briefImportance},
                  ${briefExpiresAt}, created_at, updated_at
           FROM observations
           WHERE project_id = ? AND category = 'decision' AND status = 'active'${decisionExpiry.sql}
           ORDER BY topic_key ASC, updated_at DESC, created_at DESC, rowid DESC`
        )
        .all(projectId, ...decisionExpiry.params);
    }

    const keyedMap = new Map<string, Observation[]>();
    for (const decision of decisions) {
      if (!decision.topic_key) {
        unkeyed.push(decision);
        continue;
      }
      const group = keyedMap.get(decision.topic_key);
      if (group) {
        group.push(decision);
      } else {
        keyedMap.set(decision.topic_key, [decision]);
      }
    }
    keyed = [...keyedMap.entries()]
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([topicKey, groupDecisions]) => ({
        topicKey,
        decisions: groupDecisions,
      }));

    const activityExpiry = expiryFilter(db);
    const listedDecisionIds = decisions.map((decision) => decision.id);
    if (asOf && asOfMs !== null && asOfSeconds !== null) {
      const temporal = asOfExistsClause("", asOfSeconds);
      const activityParams: Array<string | number> = [
        projectId,
        ...temporal.params,
        ...activityExpiry.params,
      ];
      let exclusion = "";
      if (listedDecisionIds.length > 0) {
        exclusion = ` AND id NOT IN (${listedDecisionIds.map(() => "?").join(",")})`;
        activityParams.push(...listedDecisionIds);
      }
      const rawActivity = db
        .prepare<
          Array<string | number>,
          Observation & { successor_created_at?: string | null; row_id?: number }
        >(
          `SELECT id, project_id, category, title, content, topic_key, status,
                  superseded_by, ${briefSupersedes}, ${briefImportance},
                  ${briefExpiresAt}, created_at, updated_at,
                  ${successorCreatedAtExpr("")}, rowid AS row_id
           FROM observations
           WHERE project_id = ? AND ${temporal.clause}${activityExpiry.sql}${exclusion}
           ORDER BY updated_at DESC, created_at DESC, rowid DESC`
        )
        .all(...activityParams);
      const temporalActivity = rawActivity.map((raw) => {
        const { successor_created_at: _successor, row_id, ...rest } = raw;
        const temporalStatus = temporalStatusAt(raw, asOfMs);
        const observation: Observation = {
          ...withObservationMetadata(rest),
          status: temporalStatus.status,
          superseded_by: temporalStatus.superseded_by,
        };
        const updatedMs = timestampMillis(observation.updated_at);
        const effectiveUpdated =
          updatedMs > asOfMs
            ? timestampMillis(observation.created_at)
            : updatedMs;
        return { observation, effectiveUpdated, rowId: row_id ?? 0 };
      });
      temporalActivity.sort((left, right) => {
        if (right.effectiveUpdated !== left.effectiveUpdated) {
          return right.effectiveUpdated - left.effectiveUpdated;
        }
        const createdDelta =
          timestampMillis(right.observation.created_at) -
          timestampMillis(left.observation.created_at);
        if (createdDelta !== 0) return createdDelta;
        return right.rowId - left.rowId;
      });
      recentActivity = temporalActivity
        .slice(
          0,
          unbounded ? temporalActivity.length : SESSION_BRIEF_RECENT_ACTIVITY_LIMIT
        )
        .map((entry) => entry.observation);
    } else {
      const activityParams: Array<string | number> = [
        projectId,
        ...activityExpiry.params,
      ];
      let exclusion = "";
      if (listedDecisionIds.length > 0) {
        exclusion = ` AND id NOT IN (${listedDecisionIds.map(() => "?").join(",")})`;
        activityParams.push(...listedDecisionIds);
      }
      let activityLimit = "";
      if (!unbounded) {
        activityLimit = " LIMIT ?";
        activityParams.push(SESSION_BRIEF_RECENT_ACTIVITY_LIMIT);
      }
      recentActivity = db
        .prepare<Array<string | number>, Observation>(
          `SELECT id, project_id, category, title, content, topic_key, status,
                  superseded_by, ${briefSupersedes}, ${briefImportance},
                  ${briefExpiresAt}, created_at, updated_at
           FROM observations
           WHERE project_id = ?${activityExpiry.sql}${exclusion}
           ORDER BY updated_at DESC, created_at DESC, rowid DESC${activityLimit}`
        )
        .all(...activityParams)
        .map((row) => withObservationMetadata(row));
    }

    if (selectedPaths.length > 0) {
      const indexed = db
        .prepare<[string], Entity>(
          `SELECT id, project_id, entity_type, identifier, file_path
           FROM entities
           WHERE project_id = ?
           ORDER BY file_path ASC, identifier ASC, rowid ASC`
        )
        .all(projectId);
      symbols = indexed.filter((entity) =>
        entityMatchesSelectedPaths(
          entity.file_path,
          selectedPaths,
          project.rootPath
        )
      );
      if (symbols.length === 0) {
        notes.push("No indexed symbols matched the selected path(s).");
      }
    }

    if (expandGraph && symbols.length > 0) {
      const relatedById = new Map<string, SymbolNeighbor>();
      // The related section exists to add what the selected paths did not name.
      // A neighbor that is itself path-selected is already printed under
      // "Indexed Symbols", so listing it again would spend the brief's budget
      // on a duplicate and read like a second, different symbol.
      const listedSymbolIds = new Set(symbols.map((symbol) => symbol.id));
      const relatedLimit = unbounded
        ? Number.MAX_SAFE_INTEGER
        : SESSION_BRIEF_RELATED_LIMIT;
      let traversedNeighbor = false;
      for (const symbol of symbols) {
        if (relatedById.size >= relatedLimit) break;
        const traversal = collectNeighbors(
          db,
          symbol,
          DEFAULT_NEIGHBOR_DEPTH,
          relatedLimit,
          { unboundedLimit: unbounded }
        );
        for (const neighbor of traversal.neighbors) {
          traversedNeighbor = true;
          if (relatedById.size >= relatedLimit) break;
          if (listedSymbolIds.has(neighbor.entity.id)) continue;
          if (!relatedById.has(neighbor.entity.id)) {
            relatedById.set(neighbor.entity.id, neighbor);
          }
        }
      }
      related.push(...relatedById.values());
      // "No neighbors" is only true when the graph had none to offer; a graph
      // whose neighbors were all already listed omits the section silently.
      if (!traversedNeighbor) {
        notes.push(
          "No indexed dependency neighbors were found for the selected symbol(s)."
        );
      }
    }
  } else {
    notes.push(
      "No project record was found in the database; project identity was derived from the selected root."
    );
    if (selectedPaths.length > 0) {
      notes.push(
        "Indexed symbols are unavailable because no project record exists for the selected root."
      );
    }
  }

  let handoff: Handoff | null = null;
  let lastHandoff: Handoff | null = null;
  if (projectId) {
    try {
      const handoffRow = db
        .prepare<[string], HandoffRow>(
          `SELECT ${HANDOFF_COLUMNS}
           FROM handoffs
           WHERE project_id = ? AND status = 'active'
           ORDER BY updated_at DESC, created_at DESC, rowid DESC
           LIMIT 1`
        )
        .get(projectId);
      handoff = handoffRow ? rowToHandoff(handoffRow) : null;
      if (!handoff) {
        const lastRow = db
          .prepare<[string], HandoffRow>(
            `SELECT ${HANDOFF_COLUMNS}
             FROM handoffs
             WHERE project_id = ? AND status IN ('closed', 'superseded')
             ORDER BY updated_at DESC, created_at DESC, rowid DESC
             LIMIT 1`
          )
          .get(projectId);
        lastHandoff = lastRow ? rowToHandoff(lastRow) : null;
      }
    } catch {
      // A database created before handoffs existed: the brief stays useful.
      handoff = null;
      lastHandoff = null;
    }
  }

  let globalObservations: BriefGlobalObservation[] = [];
  try {
    const globalDb = getReadOnlyDatabase(globalMemoryDbPath());
    try {
      const globalSupersedes = observationColumnOrNull(globalDb, "supersedes");
      const globalImportance = observationColumnOrNull(globalDb, "importance", "o");
      const globalExpiresAt = observationColumnOrNull(
        globalDb,
        "expires_at",
        "o"
      );
      const globalImportancePlain = observationColumnOrNull(
        globalDb,
        "importance"
      );
      const globalExpiresPlain = observationColumnOrNull(globalDb, "expires_at");
      if (asOf && asOfMs !== null && asOfSeconds !== null) {
        const temporal = asOfActiveClause("o", asOfSeconds);
        const params: number[] = [
          ...temporal.params,
          ...expiryFilter(globalDb, "o").params,
        ];
        const limitSql = unbounded ? "" : " LIMIT 64";
        const rawGlobals = globalDb
          .prepare<
            number[],
            Observation & { successor_created_at?: string | null }
          >(
            `SELECT o.id, o.project_id, o.category, o.title, o.content, o.topic_key,
                    o.status, o.superseded_by, ${globalSupersedes}, o.scope, o.agent,
                    o.session_id, o.tags, o.files, ${globalImportance},
                    ${globalExpiresAt}, o.created_at, o.updated_at,
                    ${successorCreatedAtExpr("o")}
             FROM observations o
             WHERE o.scope = 'global' AND ${temporal.clause}${expiryFilter(globalDb, "o").sql}
             ORDER BY o.updated_at DESC, o.created_at DESC, o.rowid DESC${limitSql}`
          )
          .all(...params);
        globalObservations = [];
        for (const raw of rawGlobals) {
          const { successor_created_at: _successor, ...rest } = raw;
          const base = withObservationMetadata(rest);
          if (
            !includeExpired &&
            isObservationExpired(base.expiresAt, expiryNowMs)
          ) {
            continue;
          }
          const temporalStatus = temporalStatusAt(raw, asOfMs);
          globalObservations.push({
            ...base,
            status: temporalStatus.status,
            superseded_by: temporalStatus.superseded_by,
          });
        }
      } else {
        const globalExpiry = expiryFilter(globalDb);
        globalObservations = (
          globalDb
            .prepare<Array<string | number>, Observation>(
              `SELECT id, project_id, category, title, content, topic_key, status,
                      superseded_by, ${globalSupersedes}, scope, agent, session_id, tags, files,
                      ${globalImportancePlain}, ${globalExpiresPlain},
                      created_at, updated_at
               FROM observations
               WHERE scope = 'global' AND status = 'active'${globalExpiry.sql}
               ORDER BY updated_at DESC, created_at DESC, rowid DESC${unbounded ? "" : " LIMIT 64"}`
            )
            .all(...globalExpiry.params) as Observation[]
        )
          .map((raw) => withObservationMetadata(raw))
          .filter(
            (entry) =>
              includeExpired ||
              !isObservationExpired(entry.expiresAt, expiryNowMs)
          );
      }
    } finally {
      globalDb.close();
    }
  } catch {
    globalObservations = [];
  }

  let projectShadowRows: ScopeShadowable[] = [];
  if (projectId) {
    try {
      const shadowExpiry = expiryFilter(db);
      if (asOf && asOfSeconds !== null) {
        const temporal = asOfActiveClause("", asOfSeconds);
        projectShadowRows = db
          .prepare<Array<string | number>, ScopeShadowable>(
            `SELECT id, category, topic_key, 'active' AS status, scope
             FROM observations
             WHERE project_id = ? AND scope = 'project'
               AND topic_key IS NOT NULL AND ${temporal.clause}${shadowExpiry.sql}
             ORDER BY updated_at DESC, created_at DESC, rowid DESC`
          )
          .all(projectId, ...temporal.params, ...shadowExpiry.params);
      } else {
        projectShadowRows = db
          .prepare<Array<string | number>, ScopeShadowable>(
            `SELECT id, category, topic_key, status, scope
             FROM observations
             WHERE project_id = ? AND status = 'active' AND scope = 'project'
               AND topic_key IS NOT NULL${shadowExpiry.sql}
             ORDER BY updated_at DESC, created_at DESC, rowid DESC`
          )
          .all(projectId, ...shadowExpiry.params);
      }
    } catch {
      projectShadowRows = [];
    }
  }
  globalObservations = applyScopePrecedence(
    globalObservations,
    buildScopeShadowIndex(projectShadowRows),
    { includeShadowed }
  );
  if (!unbounded && globalObservations.length > 8) {
    globalObservations = globalObservations.slice(0, 8);
  }

  let codeGraph: SessionBriefCodeGraph | null = null;
  if (projectId) {
    try {
      const freshness = checkIndexFreshness(
        {
          db,
          currentProject: {
            id: projectId,
            root_path: project.rootPath,
            name: project.name,
          },
        },
        { projectRoot: project.rootPath }
      );
      const graphCounts = db
        .prepare<[string, string], { symbols: number; edges: number }>(
          `SELECT (SELECT count(*) FROM code_symbols WHERE project_id = ?) AS symbols,
                  (SELECT count(*) FROM code_edges WHERE project_id = ?) AS edges`
        )
        .get(projectId, projectId);
      codeGraph = {
        files: freshness.files,
        symbols: graphCounts?.symbols ?? 0,
        edges: graphCounts?.edges ?? 0,
        indexedAt: freshness.indexedAt,
        ageSeconds: freshness.ageSeconds,
        staleFiles: freshness.staleFiles,
        fresh: freshness.fresh,
        reason: freshness.reason,
      };
    } catch {
      codeGraph = null;
    }
  }

  const content: SessionBriefContent = {
    project,
    activeDecisions: { keyed, unkeyed },
    recentActivity,
    symbols,
    related,
    handoff,
    lastHandoff,
    globalObservations,
    codeGraph,
    counts,
    notes,
    budgetChars,
    detail,
    ...(asOf ? { asOf: asOf.asOf } : {}),
  };
  const rendered = renderSessionBriefWithStatus(content);
  return {
    ...content,
    truncated: rendered.truncated,
    markdown: rendered.markdown,
  };
}

function buildUnavailableSessionBrief(
  rootPath: string,
  selectedPaths: string[],
  budgetChars: SessionBriefBudget,
  cause: unknown,
  projectRow?: Project,
  asOf?: string | null
): SessionBrief {
  const project = projectRow
    ? sessionBriefProjectFromRow(projectRow)
    : deriveSessionBriefProject(rootPath);
  const notes = [
    `Muninn memory is unavailable (${sessionBriefError(cause)}); returning an empty session brief.`,
  ];
  if (selectedPaths.length > 0) {
    notes.push(
      "Indexed symbols are unavailable because the database could not be read."
    );
  }
  const content: SessionBriefContent = {
    project,
    activeDecisions: { keyed: [], unkeyed: [] },
    recentActivity: [],
    symbols: [],
    related: [],
    counts: { observations: null, entities: null, links: null },
    notes,
    budgetChars,
    detail: "summary",
    ...(asOf ? { asOf } : {}),
  };
  const rendered = renderSessionBriefWithStatus(content);
  return {
    ...content,
    truncated: rendered.truncated,
    markdown: rendered.markdown,
  };
}

/**
 * Read-only bootstrap entry point for the CLI and MCP default server.
 *
 * It never uses `getDatabase()` or `ensureProject()`: an existing database is
 * opened read-only, and any missing/inaccessible/corrupt/uninitialized file
 * yields an empty brief with a cause in `notes` instead of throwing or creating
 * state.
 */
export function readSessionBrief(
  request: SessionBriefRequest = {}
): SessionBrief {
  const rootPath = path.resolve(
    request.projectRoot ?? findGitRoot() ?? process.cwd()
  );
  const budgetChars = resolveSessionBriefBudget(request.budgetChars);
  const selectedPaths = resolveSessionBriefPaths(request.paths, rootPath);
  const expandGraph = request.expandGraph !== false;
  const asOfRaw =
    request.asOf !== undefined ? request.asOf : request.as_of;
  // Invalid as-of values are usage errors, not a missing database: surface
  // them instead of folding them into the fail-open empty brief.
  const asOf =
    asOfRaw !== undefined && asOfRaw !== null
      ? resolveAsOf(asOfRaw, "asOf")
      : null;
  const includeExpired =
    request.includeExpired === true || request.include_expired === true;
  const expiryNowMs = asOf
    ? asOf.ms
    : resolveNow(request.now, Date.now(), "now");

  if (request.db) {
    try {
      const projectRow = findSessionBriefProjectRow(request.db, rootPath);
      const project = projectRow
        ? sessionBriefProjectFromRow(projectRow)
        : deriveSessionBriefProject(rootPath);
      return assembleSessionBrief(
        request.db,
        project,
        projectRow?.id ?? null,
        selectedPaths,
        budgetChars,
        [],
        expandGraph,
        resolveSessionBriefDetail(request.detail, budgetChars),
        request.includeShadowed === true || request.include_shadowed === true,
        asOf,
        includeExpired,
        expiryNowMs
      );
    } catch (err) {
      return buildUnavailableSessionBrief(
        rootPath,
        selectedPaths,
        budgetChars,
        err,
        undefined,
        asOf?.asOf
      );
    }
  }

  let db: Database.Database | undefined;
  try {
    db = getReadOnlyDatabase(request.dbPath, rootPath);
  } catch (err) {
    return buildUnavailableSessionBrief(
      rootPath,
      selectedPaths,
      budgetChars,
      err,
      undefined,
      asOf?.asOf
    );
  }

  try {
    const projectRow = findSessionBriefProjectRow(db, rootPath);
    const project = projectRow
      ? sessionBriefProjectFromRow(projectRow)
      : deriveSessionBriefProject(rootPath);
    return assembleSessionBrief(
      db,
      project,
      projectRow?.id ?? null,
      selectedPaths,
      budgetChars,
      [],
      expandGraph,
      resolveSessionBriefDetail(request.detail, budgetChars),
      request.includeShadowed === true || request.include_shadowed === true,
      asOf,
      includeExpired,
      expiryNowMs
    );
  } catch (err) {
    return buildUnavailableSessionBrief(
      rootPath,
      selectedPaths,
      budgetChars,
      err,
      undefined,
      asOf?.asOf
    );
  } finally {
    if (db.open) {
      db.close();
    }
  }
}

export class MemoryService implements IMemoryService {
  private readonly _db: Database.Database;
  private readonly _currentProject: Project;
  private readonly isDbOwned: boolean;
  private readonly _context: ProjectContext;
  private readonly _env: NodeJS.ProcessEnv;
  private _obsBm25: { scorer: ObservationBm25Scorer | null; signature: string } | null =
    null;

  constructor(options?: MemoryServiceOptions) {
    const env = options?.env ?? process.env;
    this._env = env;
    // Resolve identity first: a `--project src/auth` is normalised to the real
    // project root, so a subdirectory can never become a second project.
    this._context = resolveProjectContext({
      startDir: options?.projectRoot ?? process.cwd(),
      explicitRoot: options?.projectRoot,
      env,
    });

    if (options?.db) {
      this._db = options.db;
      this.isDbOwned = false;
    } else {
      // ONE root for both (ADR-49): the database file and the project record are
      // resolved from the same context, so `--project X` can never label a row in
      // another project's database.
      this._db = getDatabase(options?.dbPath, this._context.rootPath, env);
      this.isDbOwned = true;
    }

    try {
      this._currentProject = ensureProject(this._db, {
        rootPath: this._context.rootPath,
        startDir: this._context.rootPath,
        uid: this._context.uid,
        kind: this._context.kind,
        gitRemote: this._context.gitRemote ?? undefined,
      });
      registerProjectContext(
        {
          ...this._context,
          // The row is the authoritative name once it exists (a rename through
          // `muninn project rename` must not be undone by a directory rename).
          name: this._currentProject.name,
          rootPath: this._currentProject.root_path,
          uid: this._currentProject.uid ?? this._context.uid,
        },
        env
      );
    } catch (err) {
      if (this.isDbOwned && this._db?.open) {
        this._db.close();
      }
      throw err;
    }
  }

  public get db(): Database.Database {
    return this._db;
  }

  public get currentProject(): Project {
    return this._currentProject;
  }

  /** True when this service is bound to the cross-project global store. */
  private isGlobalProject(): boolean {
    return (
      path.resolve(this._currentProject.root_path) ===
      path.resolve(globalMemoryDir(this._env))
    );
  }

  /**
   * Reads the cross-project store read-only. A missing or corrupt file simply
   * yields no global memories: it must never make a project brief fail.
   */
  private readGlobalObservations(
    limit: number,
    query?: string,
    category?: string | null,
    options?: {
      asOf?: ResolvedAsOf | null;
      includeExpired?: boolean | null;
      nowMs?: number | null;
    }
  ): GlobalObservationRow[] {
    let db: Database.Database | null = null;
    try {
      db = getReadOnlyDatabase(globalMemoryDbPath(this._env));
    } catch {
      return [];
    }
    const asOf = options?.asOf ?? null;
    try {
      const conditions: string[] = ["o.scope = 'global'"];
      const params: Array<string | number> = [];
      if (asOf) {
        const temporal = asOfActiveClause("o", asOf.seconds);
        conditions.push(temporal.clause);
        params.push(...temporal.params);
      } else {
        conditions.push("o.status = 'active'");
      }
      if (options?.includeExpired !== true) {
        const expiresExpr = observationColumnExpr(db, "expires_at", "o");
        if (expiresExpr) {
          const expiry = observationNotExpiredClause(
            expiresExpr,
            options?.nowMs ?? asOf?.ms ?? Date.now()
          );
          conditions.push(expiry.clause);
          params.push(...expiry.params);
        }
      }
      if (category) {
        conditions.push("o.category = ?");
        params.push(category);
      }
      const supersedesColumn = observationColumnOrNull(db, "supersedes");
      const importanceColumn = observationColumnOrNull(db, "importance", "o");
      const expiresColumn = observationColumnOrNull(db, "expires_at", "o");
      const successorColumn = asOf ? `, ${successorCreatedAtExpr("o")}` : "";
      let sql: string;
      if (query) {
        const sanitized = sanitizeFtsQuery(query);
        if (!sanitized) return [];
        sql = `SELECT o.id, o.project_id, o.category, o.title, o.content, o.topic_key,
                      o.status, o.superseded_by, ${supersedesColumn}, o.scope, o.agent,
                      o.session_id, o.tags, o.files, ${importanceColumn}, ${expiresColumn},
                      o.created_at, o.updated_at${successorColumn},
                      bm25(observations_fts) AS rank
               FROM observations_fts
               JOIN observations o ON o.rowid = observations_fts.rowid
               WHERE observations_fts MATCH ? AND ${conditions.join(" AND ")}
               ORDER BY rank ASC
               LIMIT ?`;
        params.unshift(sanitized);
      } else {
        sql = `SELECT o.id, o.project_id, o.category, o.title, o.content, o.topic_key,
                      o.status, o.superseded_by, ${supersedesColumn}, o.scope, o.agent,
                      o.session_id, o.tags, o.files, ${importanceColumn}, ${expiresColumn},
                      o.created_at, o.updated_at${successorColumn},
                      0 AS rank
               FROM observations o
               WHERE ${conditions.join(" AND ")}
               ORDER BY o.updated_at DESC, o.created_at DESC, o.rowid DESC
               LIMIT ?`;
      }
      params.push(limit);
      const rows = db
        .prepare<Array<string | number>, GlobalObservationRow>(sql)
        .all(...params);
      return rows.map((row) => {
        const { successor_created_at, ...rest } = row;
        const base = withObservationMetadata(rest);
        if (!asOf) return base;
        const temporal = temporalStatusAt(row, asOf.ms);
        return {
          ...base,
          status: temporal.status,
          superseded_by: temporal.superseded_by,
        };
      });
    } catch {
      return [];
    } finally {
      db.close();
    }
  }

  /** Stable uid of the project this service is bound to. */
  public get projectUid(): string {
    return (
      this._currentProject.uid ??
      deriveProjectUid({
        gitRemote: this._currentProject.git_remote,
        rootPath: this._currentProject.root_path || this._context.rootPath,
      })
    );
  }

  /**
   * Default portable snapshot: `$MUNINN_HOME/projects/<uid>/memories.jsonl`.
   * It lives next to the database, outside the repository, so a project that is
   * not a Git repository can snapshot its memory too.
   */
  public memoryExportPath(): string {
    return memoryJsonlPath(this.projectUid, this._env);
  }

  /**
   * Screen the durable JSONL export path exactly like the database path
   * (SEC-006): a `.huginn/memories.jsonl` a cloned repository ships as a symlink
   * must be neither written through nor read from — either direction would move
   * project content outside the project (or pull foreign content in, where the
   * MCP memory tools would serve it to the agent).
   */
  private assertMemoryPath(resolvedPath: string, action: string): void {
    const root = this._currentProject.root_path || findGitRoot() || process.cwd();
    assertDocPath(resolvedPath, {
      projectPath: root,
      label: "the Muninn memory export",
      action,
    });
  }

  /**
   * Closes the database connection if managed internally by the service.
   */
  public close(force: boolean = false): void {
    if ((this.isDbOwned || force) && this._db.open) {
      this._db.close();
    }
  }

  /**
   * Saves an observation and transactionally links any provided symbols.
   */
  public saveObservation(input: SaveObservationInput): ObservationWithEntities {
    const requestedScope = input.scope ?? "project";
    if (requestedScope === "global" && !this.isGlobalProject()) {
      const global = new MemoryService({
        dbPath: globalMemoryDbPath(this._env),
        projectRoot: globalMemoryDir(this._env),
        env: this._env,
      });
      try {
        return global.saveObservation({ ...input, scope: "global" });
      } finally {
        global.close(true);
      }
    }
    const category = input.category as ObservationCategory;
    if (!VALID_CATEGORIES.includes(category)) {
      throw new Error(
        `Invalid category "${input.category}". Allowed categories: ${VALID_CATEGORIES.join(", ")}`
      );
    }

    if (!input.title || typeof input.title !== "string" || !input.title.trim()) {
      throw new Error("Observation title is required and cannot be empty");
    }

    if (
      input.content === undefined ||
      input.content === null ||
      typeof input.content !== "string"
    ) {
      throw new Error("Observation content is required");
    }

    const projectId =
      input.projectId ?? input.project_id ?? this._currentProject.id;
    const rawTopicKey =
      input.topicKey !== undefined
        ? input.topicKey
        : (input.topic_key ?? null);
    let topicKey =
      typeof rawTopicKey === "string" ? rawTopicKey.trim() || null : rawTopicKey ?? null;
    const supersedesInput =
      input.supersedes !== undefined
        ? input.supersedes
        : input.supersedes_key !== undefined
          ? input.supersedes_key
          : input.supersedesTopicKey !== undefined
            ? input.supersedesTopicKey
            : (input.supersedes_topic_key ?? null);
    if (
      supersedesInput !== undefined &&
      supersedesInput !== null &&
      typeof supersedesInput !== "string"
    ) {
      throw new Error("Supersedes requires a non-empty key");
    }
    const supersedesKey =
      typeof supersedesInput === "string" ? supersedesInput.trim() : null;
    if (supersedesInput !== undefined && supersedesInput !== null && !supersedesKey) {
      throw new Error("Supersedes requires a non-empty key");
    }
    if (supersedesKey) {
      if (topicKey && topicKey !== supersedesKey) {
        throw new Error(
          `The new entry key "${topicKey}" does not match the supersedes key "${supersedesKey}". Omit the new key to inherit it, or use the same key.`
        );
      }
      // A replacement keeps the identity of the entry it replaces; otherwise the
      // history would split into two unrelated chains.
      topicKey = supersedesKey;
    }
    const observationId = input.id?.trim() || crypto.randomUUID();
    const importance = resolveObservationImportance(input.importance);
    const expiresAt = resolveExpiresAt({
      expiresAt: input.expiresAt,
      expires_at: input.expires_at,
      ttl: input.ttl,
      now: input.now,
    });
    const resolvedSymbols = (Array.isArray(input.symbols) ? input.symbols : []).map(
      (sym) => resolveSymbolForStorage(this._db, projectId, sym)
    );

    return this._db.transaction(() => {
      let supersedesId: string | null = null;
      if (topicKey) {
        const active = this._db
          .prepare<[string, string, string, string], { id: string }>(
            `SELECT id FROM observations
             WHERE project_id = ? AND category = ? AND topic_key = ?
               AND status = 'active' AND id != ?
             ORDER BY updated_at DESC, created_at DESC, rowid DESC`
          )
          .all(projectId, category, topicKey, observationId);
        if (supersedesKey) {
          if (active.length === 0) {
            const existing = this._db
              .prepare<[string, string, string], { status: string }>(
                `SELECT status FROM observations
                 WHERE project_id = ? AND category = ? AND topic_key = ?
                 ORDER BY updated_at DESC, created_at DESC, rowid DESC
                 LIMIT 1`
              )
              .get(projectId, category, topicKey);
            if (existing) {
              throw new Error(
                `Cannot supersede key "${topicKey}": the ${category} is already superseded. Use --history ${topicKey} to inspect the chain.`
              );
            }
            throw new Error(
              `Cannot supersede key "${topicKey}": no active ${category} with that key exists in this project.`
            );
          }
          // Legacy data could hold more than one active entry per key. An
          // explicit supersession retires all of them; the new row records the
          // most recently updated one as its direct predecessor.
          supersedesId = active[0].id;
        } else if (active.length > 0) {
          throw new Error(
            `An active ${category} with key "${topicKey}" already exists. Pass --supersedes ${topicKey} to replace it, or --history ${topicKey} to inspect the chain.`
          );
        }
      }

      this._db
        .prepare(
          `INSERT INTO observations
             (id, project_id, category, title, content, topic_key, supersedes,
              scope, agent, session_id, tags, files, importance, expires_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          observationId,
          projectId,
          category,
          input.title.trim(),
          input.content,
          topicKey,
          supersedesId,
          requestedScope,
          input.agent ?? null,
          input.sessionId ?? input.session_id ?? null,
          toJsonArray(input.tags),
          toJsonArray(input.files),
          importance,
          expiresAt
        );

      // Explicit replacement is part of the same transaction: either the new
      // entry and every supersession link commit together or not at all. The
      // new row is excluded so it never supersedes itself.
      if (supersedesId && topicKey) {
        this._db
          .prepare(
            `UPDATE observations
             SET status = 'superseded', superseded_by = ?, updated_at = CURRENT_TIMESTAMP
             WHERE project_id = ?
               AND category = ?
               AND topic_key = ?
               AND status = 'active'
               AND id != ?`
          )
          .run(observationId, projectId, category, topicKey, observationId);
      }

      const selectEntityStmt = this._db.prepare<[string, string], Entity>(
        `SELECT id, project_id, entity_type, identifier, file_path
         FROM entities
         WHERE project_id = ? AND identifier = ?`
      );
      const insertEntityStmt = this._db.prepare(
        `INSERT INTO entities (id, project_id, entity_type, identifier, file_path)
         VALUES (?, ?, ?, ?, ?)`
      );
      const linkStmt = this._db.prepare(
        `INSERT OR IGNORE INTO observation_entities (observation_id, entity_id)
         VALUES (?, ?)`
      );

      for (const norm of resolvedSymbols) {
        let entity = selectEntityStmt.get(projectId, norm.identifier);

        if (!entity) {
          const entityId = crypto.randomUUID();
          insertEntityStmt.run(
            entityId,
            projectId,
            norm.entityType,
            norm.identifier,
            norm.filePath
          );

          entity = {
            id: entityId,
            project_id: projectId,
            entity_type: norm.entityType,
            identifier: norm.identifier,
            file_path: norm.filePath,
          };
        }

        linkStmt.run(observationId, entity.id);
      }

      const observation = this._db
        .prepare<[string], Observation>(
          `SELECT id, project_id, category, title, content, topic_key, status,
                  superseded_by, supersedes, scope, agent, session_id, tags, files,
                  importance, expires_at, created_at, updated_at
           FROM observations
           WHERE id = ?`
        )
        .get(observationId);

      if (!observation) {
        throw new Error(
          `Failed to retrieve newly created observation: ${observationId}`
        );
      }

      const entities = this._db
        .prepare<[string], Entity>(
          `SELECT e.id, e.project_id, e.entity_type, e.identifier, e.file_path
           FROM entities e
           JOIN observation_entities oe ON oe.entity_id = e.id
           WHERE oe.observation_id = ?
           ORDER BY e.identifier ASC`
        )
        .all(observationId);

      return {
        ...withObservationMetadata(observation),
        entities,
      };
    })();
  }

  /**
   * Saves a session handoff and supersedes the project's previous active one.
   *
   * The goal and state are required: a handoff that cannot say what was being
   * done and where it stopped is not continuity, it is noise.
   */
  public saveHandoff(input: HandoffInput): Handoff {
    const goal = requireNonEmpty(input.goal, "Handoff goal");
    const state = requireNonEmpty(input.state, "Handoff state");
    const projectId =
      input.projectId ?? input.project_id ?? this._currentProject.id;
    const id = crypto.randomUUID();
    const status = input.closed ? "closed" : "active";

    this._db.transaction(() => {
      if (!input.closed) {
        this._db
          .prepare(
            `UPDATE handoffs
             SET status = 'superseded', superseded_by = ?, updated_at = CURRENT_TIMESTAMP
             WHERE project_id = ? AND status = 'active'`
          )
          .run(id, projectId);
      }
      this._db
        .prepare(
          `INSERT INTO handoffs
             (id, project_id, goal, state, status, agent, session_id, branch,
              files_touched, open_questions, next_steps, decisions, blockers, tags)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          id,
          projectId,
          goal,
          state,
          status,
          input.agent ?? null,
          input.sessionId ?? input.session_id ?? null,
          input.branch ?? null,
          toJsonArray(input.filesTouched ?? input.files_touched),
          toJsonArray(input.openQuestions ?? input.open_questions),
          toJsonArray(input.nextSteps ?? input.next_steps),
          toJsonArray(input.decisions),
          toJsonArray(input.blockers),
          toJsonArray(input.tags)
        );
    })();

    const created = this.getHandoff(id);
    if (!created) {
      throw new Error(`Failed to retrieve newly created handoff: ${id}`);
    }
    return created;
  }

  /** Returns one handoff by id, or null. */
  public getHandoff(id: string): Handoff | null {
    if (!id || !id.trim()) return null;
    const row = this._db
      .prepare<[string], HandoffRow>(
        `SELECT ${HANDOFF_COLUMNS}
         FROM handoffs WHERE id = ?`
      )
      .get(id.trim());
    return row ? rowToHandoff(row) : null;
  }

  /** The handoff a new session should read first. */
  public getActiveHandoff(projectId?: string): Handoff | null {
    const target = projectId ?? this._currentProject.id;
    const row = this._db
      .prepare<[string], HandoffRow>(
        `SELECT ${HANDOFF_COLUMNS}
         FROM handoffs
         WHERE project_id = ? AND status = 'active'
         ORDER BY updated_at DESC, created_at DESC, rowid DESC
         LIMIT 1`
      )
      .get(target);
    return row ? rowToHandoff(row) : null;
  }

  /**
   * Recent handoffs, newest first, bounded. Defaults to the active record;
   * `includeSuperseded`, `includeClosed`, `all`, `status: "all"` or an explicit
   * `status` expose the full history.
   */
  public listHandoffs(options?: ListHandoffsOptions): Handoff[] {
    const allProjects = options?.allProjects === true || options?.all_projects === true;
    const target = allProjects
      ? null
      : options?.projectId ?? options?.project_id ?? this._currentProject.id;
    const rawLimit = options?.limit;
    const limit =
      typeof rawLimit === "number" && Number.isFinite(rawLimit) && rawLimit > 0
        ? Math.min(Math.floor(rawLimit), 200)
        : 20;
    const statuses = resolveHandoffStatuses(options, ["active"]);
    const statusWhere = handoffStatusWhere(statuses, "status");
    const conditions: string[] = [];
    const params: Array<string | number> = [];
    if (target) {
      conditions.push("project_id = ?");
      params.push(target);
    }
    if (statusWhere.clause) {
      conditions.push(statusWhere.clause.replace(/^ AND /, ""));
      params.push(...statusWhere.params);
    }
    const where =
      conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    params.push(limit);
    return this._db
      .prepare<Array<string | number>, HandoffRow>(
        `SELECT ${HANDOFF_COLUMNS}
         FROM handoffs
         ${where}
         ORDER BY updated_at DESC, created_at DESC, rowid DESC
         LIMIT ?`
      )
      .all(...params)
      .map(rowToHandoff);
  }

  /**
   * Searches handoffs with the FTS5 index over goal, state, open questions and
   * next steps. History is included by default (active, superseded and closed)
   * because a closed handoff is still part of the thread; `status` or the
   * include flags narrow it. Multi-term queries fall back to a prefix
   * disjunction and, when the index finds nothing, to a substring scan.
   */
  public searchHandoffs(options: HandoffSearchOptions): HandoffSearchResult[];
  public searchHandoffs(
    query: string,
    options?: Omit<HandoffSearchOptions, "query">
  ): HandoffSearchResult[];
  public searchHandoffs(
    optionsOrQuery: HandoffSearchOptions | string,
    maybeOptions?: Omit<HandoffSearchOptions, "query">
  ): HandoffSearchResult[] {
    const options: HandoffSearchOptions =
      typeof optionsOrQuery === "string"
        ? { ...(maybeOptions ?? {}), query: optionsOrQuery }
        : optionsOrQuery;
    const query = typeof options?.query === "string" ? options.query.trim() : "";
    if (!query) return [];
    const sanitized = sanitizeFtsQuery(query);
    if (!sanitized) return [];
    const plan = planSearchQuery(query, sanitized);
    if (!plan) return [];

    const rawLimit = options.limit;
    const limit =
      typeof rawLimit === "number" && Number.isFinite(rawLimit)
        ? Math.min(Math.max(Math.floor(rawLimit), 1), 200)
        : 10;
    const allProjects =
      options.allProjects === true || options.all_projects === true;
    const projectId = allProjects
      ? null
      : options.projectId ?? options.project_id ?? this._currentProject.id;
    const statuses = resolveHandoffStatuses(options, null);
    const statusWhere = handoffStatusWhere(statuses, "h.status");

    const runFts = (
      ftsQuery: string
    ): { rows: Array<HandoffRow & { rank: number }>; failed: boolean } => {
      const conditions = ["handoffs_fts MATCH ?"];
      const params: Array<string | number> = [ftsQuery];
      if (projectId) {
        conditions.push("h.project_id = ?");
        params.push(projectId);
      }
      if (statusWhere.clause) {
        conditions.push(statusWhere.clause.replace(/^ AND /, ""));
        params.push(...statusWhere.params);
      }
      params.push(limit);
      const sql = `
        SELECT h.id, h.project_id, h.goal, h.state, h.status, h.agent,
               h.session_id, h.branch, h.files_touched, h.open_questions,
               h.next_steps, h.decisions, h.blockers, h.superseded_by,
               h.created_at, h.updated_at,
               bm25(handoffs_fts) AS rank
        FROM handoffs_fts
        JOIN handoffs h ON h.rowid = handoffs_fts.rowid
        WHERE ${conditions.join(" AND ")}
        ORDER BY rank ASC, h.updated_at DESC, h.rowid DESC
        LIMIT ?
      `;
      try {
        return {
          rows: this._db
            .prepare<Array<string | number>, HandoffRow & { rank: number }>(sql)
            .all(...params),
          failed: false,
        };
      } catch (err: unknown) {
        if (isFatalSqliteError(err)) throw err;
        return { rows: [], failed: true };
      }
    };

    const exact = runFts(plan.exact);
    let rows = exact.rows;
    if (
      !exact.failed &&
      (rows.length === 0 || (plan.multiTerm && rows.length < limit))
    ) {
      const broad = runFts(plan.broad);
      if (!broad.failed) rows = mergeSearchRows(rows, broad.rows);
    }
    if (rows.length === 0) {
      rows = this.searchHandoffsSubstring({
        terms: plan.terms,
        projectId,
        statusWhere,
        limit,
      });
    }
    return rows.slice(0, limit).map((row) => ({
      ...rowToHandoff(row),
      rank: row.rank,
    }));
  }

  private searchHandoffsSubstring(options: {
    terms: string[];
    projectId: string | null;
    statusWhere: { clause: string; params: string[] };
    limit: number;
  }): Array<HandoffRow & { rank: number }> {
    const terms = options.terms.filter(Boolean).slice(0, MAX_SEARCH_TERMS);
    if (terms.length === 0) return [];
    const columns = [
      "goal",
      "state",
      "open_questions",
      "next_steps",
      "blockers",
      "files_touched",
      "decisions",
      "branch",
    ];
    const termClauses: string[] = [];
    const params: Array<string | number> = [];
    for (const term of terms) {
      const pattern = `%${escapeLike(term.toLocaleLowerCase())}%`;
      const likeClauses = columns.map((column) => {
        params.push(pattern);
        return `lower(h.${column}) LIKE ? ESCAPE '\\'`;
      });
      termClauses.push(`(${likeClauses.join(" OR ")})`);
    }
    const conditions = [`(${termClauses.join(" OR ")})`];
    if (options.projectId) {
      conditions.push("h.project_id = ?");
      params.push(options.projectId);
    }
    if (options.statusWhere.clause) {
      conditions.push(options.statusWhere.clause.replace(/^ AND /, ""));
      params.push(...options.statusWhere.params);
    }
    params.push(options.limit);
    try {
      const rows = this._db
        .prepare<Array<string | number>, HandoffRow>(
          `SELECT h.id, h.project_id, h.goal, h.state, h.status, h.agent,
                  h.session_id, h.branch, h.files_touched, h.open_questions,
                  h.next_steps, h.decisions, h.blockers, h.superseded_by,
                  h.created_at, h.updated_at
           FROM handoffs h
           WHERE ${conditions.join(" AND ")}
           ORDER BY h.updated_at DESC, h.created_at DESC, h.rowid DESC
           LIMIT ?`
        )
        .all(...params);
      return rows.map((row, index) => ({
        ...row,
        rank: 1_000 + index / 1_000,
      }));
    } catch (err: unknown) {
      if (isFatalSqliteError(err)) throw err;
      return [];
    }
  }

  /** Marks the project's active handoff as closed. Returns whether one changed. */
  public closeHandoff(projectId?: string): boolean {
    const target = projectId ?? this._currentProject.id;
    const result = this._db
      .prepare(
        `UPDATE handoffs
         SET status = 'closed', updated_at = CURRENT_TIMESTAMP
         WHERE project_id = ? AND status = 'active'`
      )
      .run(target);
    return result.changes > 0;
  }

  /**
   * Creates or replaces an observation with a deterministic id.
   *
   * This is what makes `muninn seed` idempotent: re-running it refreshes the
   * seeded overview, architecture map, commands and ADRs instead of duplicating
   * them on every run.
   */
  public upsertObservation(
    input: SaveObservationInput & { id: string }
  ): ObservationWithEntities {
    const existing = this._db
      .prepare<[string], { id: string }>(
        "SELECT id FROM observations WHERE id = ?"
      )
      .get(input.id);
    if (!existing) {
      return this.saveObservation(input);
    }
    const importance = resolveObservationImportance(input.importance);
    const expiresAt = resolveExpiresAt({
      expiresAt: input.expiresAt,
      expires_at: input.expires_at,
      ttl: input.ttl,
      now: input.now,
    });
    this._db
      .prepare(
        `UPDATE observations
         SET title = ?, content = ?, category = ?, topic_key = ?, scope = ?,
             agent = ?, session_id = ?, tags = ?, files = ?,
             importance = ?, expires_at = ?,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = ?`
      )
      .run(
        requireNonEmpty(input.title, "Observation title"),
        input.content,
        input.category as string,
        input.topicKey ?? input.topic_key ?? null,
        input.scope ?? "project",
        input.agent ?? null,
        input.sessionId ?? input.session_id ?? null,
        toJsonArray(input.tags),
        toJsonArray(input.files),
        importance,
        expiresAt,
        input.id
      );
    const observation = this.loadObservation(input.id);
    if (!observation) {
      throw new Error(`Failed to retrieve observation: ${input.id}`);
    }
    return observation;
  }

  /**
   * Returns one observation by id with its linked entities, including its
   * importance and expiry metadata, or null when it does not exist.
   */
  public getObservation(id: string): ObservationWithEntities | null {
    const trimmed = typeof id === "string" ? id.trim() : "";
    if (!trimmed) return null;
    return this.loadObservation(trimmed);
  }

  private loadObservation(id: string): ObservationWithEntities | null {
    const row = this._db
      .prepare<[string], Observation>(
        `SELECT id, project_id, category, title, content, topic_key, status,
                superseded_by, supersedes, scope, agent, session_id, tags, files,
                importance, expires_at, created_at, updated_at
         FROM observations WHERE id = ?`
      )
      .get(id);
    if (!row) return null;
    const entities = this._db
      .prepare<[string], Entity>(
        `SELECT e.id, e.project_id, e.entity_type, e.identifier, e.file_path
         FROM entities e
         JOIN observation_entities oe ON oe.entity_id = e.id
         WHERE oe.observation_id = ?
         ORDER BY e.identifier ASC`
      )
      .all(id);
    return { ...withObservationMetadata(row), entities };
  }

  /**
   * Retrieves linked entities for observation IDs in chunks of at most 500
   * to prevent exceeding SQLite parameter bounds.
   */
  private _fetchEntitiesForObservations(
    obsIds: string[]
  ): Map<string, Entity[]> {
    const entityMap = new Map<string, Entity[]>();
    if (obsIds.length === 0) {
      return entityMap;
    }

    const CHUNK_SIZE = 500;
    for (let i = 0; i < obsIds.length; i += CHUNK_SIZE) {
      const chunk = obsIds.slice(i, i + CHUNK_SIZE);
      const placeholders = chunk.map(() => "?").join(",");
      const entityRows = this._db
        .prepare<any[], Entity & { observation_id: string }>(
          `SELECT e.id, e.project_id, e.entity_type, e.identifier, e.file_path, oe.observation_id
           FROM entities e
           JOIN observation_entities oe ON oe.entity_id = e.id
           WHERE oe.observation_id IN (${placeholders})
           ORDER BY e.identifier ASC`
        )
        .all(...chunk);

      for (const row of entityRows) {
        let list = entityMap.get(row.observation_id);
        if (!list) {
          list = [];
          entityMap.set(row.observation_id, list);
        }
        list.push({
          id: row.id,
          project_id: row.project_id,
          entity_type: row.entity_type,
          identifier: row.identifier,
          file_path: row.file_path,
        });
      }
    }

    return entityMap;
  }

  /**
   * Searches observations using FTS5 BM25 relevance ranking.
   *
   * Two tiers run over the same index. The "exact" tier keeps the historical
   * conjunction, so path, symbol and phrase queries stay precise. The "broad"
   * tier is a prefix-expanded disjunction and only adds rows the exact tier could
   * not supply. Exact-tier rows keep their BM25 order and broad rows are appended
   * with monotonically worse ranks, so a weaker match never outranks a complete
   * one. Exact duplicates collapse to the best-ranked copy, and observations
   * linked to an entity named in the query get a small rank boost.
   */
  public search(options: SearchOptions): SearchResult[] {
    if (!options || !options.query) {
      return [];
    }

    const sanitized = sanitizeFtsQuery(options.query);
    if (!sanitized) {
      return [];
    }
    const plan = planSearchQuery(options.query, sanitized);
    if (!plan) {
      return [];
    }

    const asOfRaw = options.asOf !== undefined ? options.asOf : options.as_of;
    const asOf =
      asOfRaw !== undefined && asOfRaw !== null
        ? resolveAsOf(asOfRaw, "asOf")
        : null;
    const strictMatch = options.match === "all";
    const includeSuperseded =
      options.includeSuperseded === true ||
      options.include_superseded === true;
    const includeShadowed =
      options.includeShadowed === true || options.include_shadowed === true;
    const includeGlobal =
      includeShadowed ||
      options.includeGlobal === true ||
      options.include_global === true;
    const includeExpired =
      options.includeExpired === true || options.include_expired === true;
    const parsedLimit =
      typeof options?.limit === "number" && Number.isFinite(options.limit)
        ? options.limit
        : 10;
    const limit = Math.min(Math.max(1, parsedLimit), 500);
    const candidateLimit = Math.min(500, Math.max(limit, 50));

    const halfLifeDays = resolveRecencyHalfLifeDays(
      options.recencyHalfLifeDays ?? options.recency_half_life_days
    );
    const nowMs = resolveNow(options.now, Date.now(), "now");
    // T in the future has the same knowledge state as now; clamping the
    // recency clock makes its ranking identical to "now" too.
    const recencyNowMs = asOf ? Math.min(asOf.ms, nowMs) : nowMs;
    const expiryNowMs = asOf ? asOf.ms : nowMs;
    const filter = this.searchFilter(
      options,
      asOf,
      expiryNowMs,
      includeExpired
    );
    const explain = options.explain === true;

    const exact = this.runFtsQuery(plan.exact, filter, candidateLimit);
    let rows = exact.rows;
    if (
      !strictMatch &&
      !exact.failed &&
      (rows.length === 0 || (plan.multiTerm && rows.length < limit))
    ) {
      const broad = this.runFtsQuery(plan.broad, filter, candidateLimit);
      if (!broad.failed) rows = mergeSearchRows(rows, broad.rows);
    }
    if (!strictMatch && rows.length === 0 && !exact.failed) {
      const substring = this.runSubstringQuery(
        plan.terms,
        filter,
        candidateLimit
      );
      if (!substring.failed) rows = substring.rows;
    }
    rows = collapseDuplicateRows(rows);
    const boosted = this.entityBoostedIds(
      rows.map((row) => row.id),
      filter.projectId,
      plan.terms
    );

    interface Candidate extends RankingCandidate {
      observation: Observation;
      entityBoosted: boolean;
      shadowed?: boolean;
      shadowedBy?: string | null;
    }

    const projectObservation = (row: SearchRow): Observation => {
      const { successor_created_at: _successor, ...rest } = row;
      const base = withObservationMetadata(rest);
      if (!asOf) return base;
      if (includeSuperseded) {
        const temporal = temporalStatusAt(row, asOf.ms);
        return {
          ...base,
          status: temporal.status,
          superseded_by: temporal.superseded_by,
        };
      }
      return { ...base, status: "active", superseded_by: null };
    };

    const candidates: Candidate[] = rows.map((row) => {
      const observation = projectObservation(row);
      const updatedForRecency = asOf
        ? timestampMillis(row.updated_at) > asOf.ms
          ? row.created_at
          : row.updated_at
        : row.updated_at;
      return {
        id: observation.id,
        rank: row.rank,
        topic_key: observation.topic_key,
        updated_at: updatedForRecency,
        created_at: observation.created_at,
        entityBoosted: boosted.has(observation.id),
        importance: observation.importance ?? DEFAULT_OBSERVATION_IMPORTANCE,
        observation,
      };
    });
    const seen = new Set(candidates.map((candidate) => candidate.id));

    if (includeGlobal) {
      const resolvedGlobals = applyScopePrecedence(
        this.readGlobalObservations(
          Math.min(candidateLimit, 50),
          options.query,
          options.category ?? null,
          { asOf, includeExpired, nowMs: expiryNowMs }
        ),
        this.projectShadowIndex(filter.projectId, asOf, {
          nowMs: expiryNowMs,
          includeExpired,
        }),
        { includeShadowed }
      );
      let globalFallbackRank = 1_000 + candidates.length;
      for (const observation of resolvedGlobals) {
        if (seen.has(observation.id)) continue;
        seen.add(observation.id);
        const { successor_created_at: _successor, rank: globalRank, ...base } =
          observation as GlobalObservationRow;
        const updatedForRecency = asOf
          ? timestampMillis(base.updated_at) > asOf.ms
            ? base.created_at
            : base.updated_at
          : base.updated_at;
        candidates.push({
          id: base.id,
          rank:
            typeof globalRank === "number" && Number.isFinite(globalRank)
              ? globalRank
              : globalFallbackRank++,
          topic_key: base.topic_key,
          updated_at: updatedForRecency,
          created_at: base.created_at,
          entityBoosted: false,
          importance: base.importance ?? DEFAULT_OBSERVATION_IMPORTANCE,
          observation: base,
          shadowed: observation.shadowed,
          shadowedBy: observation.shadowedBy,
        });
      }
    }

    const ranked = rankSearchCandidates(candidates, {
      query: options.query,
      nowMs: recencyNowMs,
      recencyHalfLifeDays: halfLifeDays,
      importanceWeight:
        options.importanceWeight ?? options.importance_weight ?? undefined,
    });
    const selected = ranked.slice(0, limit);
    const obsIds = selected.map((item) => item.observation.id);
    const entityMap = this._fetchEntitiesForObservations(obsIds);
    const results: SearchResult[] = selected.map((item) => {
      const result: SearchResult = {
        ...item.observation,
        rank: item.rank,
        score: item.score,
        entities: entityMap.get(item.observation.id) ?? [],
      };
      if (item.shadowed) {
        result.shadowed = true;
        if (item.shadowedBy) result.shadowedBy = item.shadowedBy;
      }
      if (explain) {
        result.bm25 = item.bm25;
        result.keyBoost = item.keyBoost;
        result.recencyFactor = item.recencyFactor;
        result.importanceBoost = item.importanceBoost;
        if (item.entityBoost > 0) result.entityBoost = item.entityBoost;
      }
      if (asOf) result.asOf = asOf.asOf;
      return result;
    });

    const maxTokensRaw = options.maxTokens ?? options.max_tokens;
    if (maxTokensRaw === undefined || maxTokensRaw === null) {
      return results;
    }
    const maxTokens = resolveSearchMaxTokens(maxTokensRaw);
    return applySearchBudget(results, {
      query: options.query,
      maxTokens,
    }).results;
  }

  /** Resolve the SQL filters shared by every search tier. */
  private searchFilter(
    options: SearchOptions,
    asOf: ResolvedAsOf | null = null,
    expiryNowMs: number = Date.now(),
    includeExpired = false
  ): SearchFilter {
    const explicitProjectId =
      options?.projectId !== undefined ? options.projectId : options?.project_id;
    const targetProjectId =
      options?.allProjects === true
        ? null
        : explicitProjectId !== undefined
          ? explicitProjectId
          : this._currentProject.id;
    return {
      category: options?.category ?? null,
      activeOnly: !options?.includeSuperseded && !options?.include_superseded,
      projectId: targetProjectId ?? null,
      asOf,
      includeExpired,
      expiryNowMs,
    };
  }

  /**
   * Execute one FTS tier. A fatal SQLite error propagates; a malformed query or a
   * recoverable error yields no rows so the other tier still gets a chance.
   */
  private observationBm25Scorer(): ObservationBm25Scorer | null {
    let signature = "0:0";
    try {
      const changes = this._db
        .prepare("SELECT total_changes() AS c")
        .get() as { c: number };
      let dataVersion = 0;
      try {
        dataVersion = Number(this._db.pragma("data_version", { simple: true }) ?? 0);
      } catch {
        dataVersion = 0;
      }
      signature = `${changes.c}:${dataVersion}`;
    } catch {
      signature = "0:0";
    }
    if (this._obsBm25 && this._obsBm25.signature === signature) {
      return this._obsBm25.scorer;
    }
    let scorer: ObservationBm25Scorer | null = null;
    try {
      scorer = new ObservationBm25Scorer(this._db);
    } catch {
      scorer = null;
    }
    this._obsBm25 = { scorer, signature };
    return scorer;
  }

  private runFtsQuery(
    fts: string,
    filter: SearchFilter,
    limit: number,
    table: "observations_fts" | "observations_trigram" = "observations_fts"
  ): { rows: SearchRow[]; failed: boolean } {
    const customScorer =
      table === "observations_fts" ? this.observationBm25Scorer() : null;
    const conditions: string[] = [`${table} MATCH ?`];
    const params: (string | number)[] = [fts];

    if (filter.category) {
      conditions.push("o.category = ?");
      params.push(filter.category);
    }
    if (filter.asOf) {
      const temporal = filter.activeOnly
        ? asOfActiveClause("o", filter.asOf.seconds)
        : asOfExistsClause("o", filter.asOf.seconds);
      conditions.push(temporal.clause);
      params.push(...temporal.params);
    } else if (filter.activeOnly) {
      conditions.push("o.status = 'active'");
    }
    if (filter.projectId) {
      conditions.push("o.project_id = ?");
      params.push(filter.projectId);
    }
    if (!filter.includeExpired) {
      const expiresExpr = observationColumnExpr(this._db, "expires_at", "o");
      if (expiresExpr) {
        const expiry = observationNotExpiredClause(
          expiresExpr,
          filter.expiryNowMs
        );
        conditions.push(expiry.clause);
        params.push(...expiry.params);
      }
    }
    const supersedesColumn = observationColumnOrNull(this._db, "supersedes", "o");
    const importanceColumn = observationColumnOrNull(this._db, "importance", "o");
    const expiresColumn = observationColumnOrNull(this._db, "expires_at", "o");
    const sql = `
      SELECT
        o.id,
        o.project_id,
        o.category,
        o.title,
        o.content,
        o.topic_key,
        o.status,
        o.superseded_by,
        ${supersedesColumn},
        ${importanceColumn},
        ${expiresColumn},
        o.created_at,
        o.updated_at,
        ${successorCreatedAtExpr("o")},
        ${customScorer ? "o.rowid AS __rowid," : ""}
        ${customScorer ? "0 AS rank" : `bm25(${table}) AS rank`}
      FROM ${table}
      JOIN observations o ON o.rowid = ${table}.rowid
      WHERE ${conditions.join(" AND ")}
      ${customScorer ? "" : "ORDER BY rank ASC"}
      ${customScorer ? "" : "LIMIT ?"}
    `;
    const queryParams = customScorer ? params : [...params, limit];

    try {
      const rawRows = this._db
        .prepare<any[], SearchRow & { __rowid?: number }>(sql)
        .all(...queryParams);
      if (!customScorer) {
        return { rows: rawRows, failed: false };
      }
      const scoreDoc = customScorer.scoreQuery(fts);
      const scored = rawRows.map((row) => {
        const rowid = row.__rowid ?? 0;
        return { rowid, rank: scoreDoc(rowid), row };
      });
      scored.sort((left, right) =>
        left.rank !== right.rank
          ? left.rank - right.rank
          : left.rowid - right.rowid
      );
      return {
        rows: scored.slice(0, limit).map(({ rank, row }) => {
          delete row.__rowid;
          return { ...row, rank };
        }),
        failed: false,
      };
    } catch (err: unknown) {
      if (isFatalSqliteError(err)) {
        console.error("Fatal SQLite error during search query:", err);
        throw err;
      }
      const message = err instanceof Error ? err.message : String(err);
      console.warn("FTS search query execution failed:", message);
      return { rows: [], failed: true };
    }
  }

  /**
   * Last-resort substring recovery. The trigram tokenizer matches any substring
   * of three characters or more, which covers compound identifiers and terms
   * whose token boundary the stemmer does not share. It never runs when an exact
   * or prefix match already produced rows.
   */
  private runSubstringQuery(
    terms: string[],
    filter: SearchFilter,
    limit: number
  ): { rows: Array<Observation & { rank: number }>; failed: boolean } {
    const usable = terms
      .filter((term) => term.length >= 3)
      .slice(0, MAX_SEARCH_TERMS)
      .map((term) => `"${term.replace(/"/g, "")}"`);
    if (usable.length === 0) return { rows: [], failed: false };
    return this.runFtsQuery(usable.join(" OR "), filter, limit, "observations_trigram");
  }

  /**
   * Identifies observations linked to an entity named in the query, measured
   * on already-indexed evidence: no name or path inference.
   */
  private entityBoostedIds(
    rowIds: string[],
    projectId: string | null,
    terms: string[]
  ): Set<string> {
    if (rowIds.length === 0 || !projectId || terms.length === 0) {
      return new Set();
    }
    const patterns = terms
      .slice(0, MAX_SEARCH_TERMS)
      .map((term) => `%${term.toLocaleLowerCase()}%`);
    try {
      const where = patterns.map(() => "lower(e.identifier) LIKE ?").join(" OR ");
      const found = this._db
        .prepare<string[], { observation_id: string }>(
          `SELECT DISTINCT oe.observation_id
           FROM entities e
           JOIN observation_entities oe ON oe.entity_id = e.id
           WHERE e.project_id = ? AND (${where})`
        )
        .all(projectId, ...patterns);
      return new Set(found.map((row) => row.observation_id));
    } catch {
      return new Set();
    }
  }

  /**
   * Retrieves recent observations ordered by updated_at DESC, created_at DESC.
   */
  public getContext(options?: ContextOptions): ObservationWithEntities[] {
    const conditions: string[] = [];
    const params: (string | number)[] = [];
    const includeExpired =
      options?.includeExpired === true || options?.include_expired === true;
    const expiryNowMs = resolveNow(options?.now, Date.now(), "now");

    if (options?.category) {
      conditions.push("category = ?");
      params.push(options.category);
    }

    if (!options?.includeSuperseded && !options?.include_superseded) {
      conditions.push("status = 'active'");
    }

    const topicKey =
      options?.topicKey !== undefined ? options.topicKey : options?.topic_key;
    if (topicKey !== undefined && topicKey !== null) {
      conditions.push("topic_key = ?");
      params.push(topicKey);
    }

    const explicitProjectId =
      options?.projectId !== undefined
        ? options.projectId
        : options?.project_id;
    const targetProjectId = options?.allProjects
      ? null
      : explicitProjectId !== undefined
        ? explicitProjectId
        : this._currentProject.id;
    if (targetProjectId) {
      conditions.push("project_id = ?");
      params.push(targetProjectId);
    }
    if (!includeExpired) {
      const expiresExpr = observationColumnExpr(this._db, "expires_at");
      if (expiresExpr) {
        const expiry = observationNotExpiredClause(expiresExpr, expiryNowMs);
        conditions.push(expiry.clause);
        params.push(...expiry.params);
      }
    }

    const whereClause =
      conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const parsedLimit =
      typeof options?.limit === "number" && Number.isFinite(options.limit)
        ? options.limit
        : 20;
    const limit = Math.min(Math.max(1, parsedLimit), 500);
    params.push(limit);

    const supersedesColumn = observationColumnOrNull(this._db, "supersedes");
    const importanceColumn = observationColumnOrNull(this._db, "importance");
    const expiresAtColumn = observationColumnOrNull(this._db, "expires_at");
    const sql = `
      SELECT id, project_id, category, title, content, topic_key, status,
             superseded_by, ${supersedesColumn}, ${importanceColumn}, ${expiresAtColumn},
             created_at, updated_at
      FROM observations
      ${whereClause}
      ORDER BY updated_at DESC, created_at DESC
      LIMIT ?
    `;

    const rows = this._db.prepare<any[], Observation>(sql).all(...params);

    const obsIds = rows.map((r) => r.id);
    const entityMap = this._fetchEntitiesForObservations(obsIds);
    const results: ObservationWithEntities[] = rows.map((r) => ({
      ...withObservationMetadata(r),
      entities: entityMap.get(r.id) ?? [],
    }));

    const includeShadowed =
      options?.includeShadowed === true || options?.include_shadowed === true;
    const includeGlobal =
      includeShadowed ||
      options?.includeGlobal === true ||
      options?.include_global === true;
    if (includeGlobal) {
      const seen = new Set(results.map((result) => result.id));
      let globals = this.readGlobalObservations(
        Math.min(limit, 10),
        undefined,
        options?.category ?? null,
        { includeExpired, nowMs: expiryNowMs }
      );
      if (topicKey !== undefined && topicKey !== null) {
        globals = globals.filter((row) => row.topic_key === topicKey);
      }
      const resolvedGlobals = applyScopePrecedence(
        globals,
        this.projectShadowIndex(targetProjectId, null, {
          nowMs: expiryNowMs,
          includeExpired,
        }),
        { includeShadowed }
      );
      for (const observation of resolvedGlobals) {
        if (seen.has(observation.id)) continue;
        const { rank: _rank, ...clean } = observation as GlobalObservationRow & {
          shadowed?: boolean;
          shadowedBy?: string | null;
        };
        results.push({
          ...clean,
          scope: clean.scope ?? "global",
          entities: [],
        });
      }
    }

    return results;
  }

  /** Opens the cross-project store read-only; missing/corrupt means no rows. */
  private openGlobalReadOnly(): Database.Database | null {
    try {
      return getReadOnlyDatabase(globalMemoryDbPath(this._env));
    } catch {
      return null;
    }
  }

  /**
   * Indexes active project-scope entries by `(category, topicKey)` for scope
   * precedence. `projectId = null` (all-projects views) considers every project.
   */
  private projectShadowIndex(
    projectId: string | null,
    asOf: ResolvedAsOf | null = null,
    options: { nowMs?: number | null; includeExpired?: boolean | null } = {}
  ): Map<string, string> {
    const conditions = ["scope = 'project'", "topic_key IS NOT NULL", "topic_key != ''"];
    const params: Array<string | number> = [];
    if (asOf) {
      const temporal = asOfActiveClause("", asOf.seconds);
      conditions.unshift(temporal.clause);
      params.push(...temporal.params);
    } else {
      conditions.unshift("status = 'active'");
    }
    if (options.includeExpired !== true) {
      const expiresExpr = observationColumnExpr(this._db, "expires_at");
      if (expiresExpr) {
        const expiry = observationNotExpiredClause(
          expiresExpr,
          options.nowMs ?? asOf?.ms ?? Date.now()
        );
        conditions.push(expiry.clause);
        params.push(...expiry.params);
      }
    }
    if (projectId) {
      conditions.push("project_id = ?");
      params.push(projectId);
    }
    const statusSelect = asOf ? "'active' AS status" : "status";
    try {
      const rows = this._db
        .prepare<Array<string | number>, ScopeShadowable>(
          `SELECT id, category, topic_key, ${statusSelect}, scope
           FROM observations
           WHERE ${conditions.join(" AND ")}
           ORDER BY updated_at DESC, created_at DESC, rowid DESC`
        )
        .all(...params);
      return buildScopeShadowIndex(rows);
    } catch {
      return new Map();
    }
  }

  /**
   * Lists observations. Active entries are the default and are marked with
   * `is_current`; superseded entries require `includeSuperseded`.
   */
  public listObservations(
    options: ListObservationsOptions = {}
  ): ObservationListItem[] {
    const scope = resolveObservationScope(options.scope);
    const limit = clampObservationLimit(options.limit, 20);
    const includeSuperseded = options.includeSuperseded === true;
    const includeExpired =
      options.includeExpired === true || options.include_expired === true;
    const category = options.category ?? null;
    const key =
      typeof options.key === "string" ? options.key.trim() || null : null;
    const asOfRaw = options.asOf !== undefined ? options.asOf : options.as_of;
    const asOf =
      asOfRaw !== undefined && asOfRaw !== null
        ? resolveAsOf(asOfRaw, "asOf")
        : null;
    const expiryNowMs = asOf
      ? asOf.ms
      : resolveNow(options.now, Date.now(), "now");
    const shadowIndex = asOf
      ? this.projectShadowIndex(this._currentProject.id, asOf, {
          nowMs: expiryNowMs,
          includeExpired,
        })
      : null;
    const collected: Array<{
      observation: Observation;
      entities: Entity[];
      scope: ObservationScope;
    }> = [];

    const projectTemporal = asOf
      ? includeSuperseded
        ? asOfExistsClause("", asOf.seconds)
        : asOfActiveClause("", asOf.seconds)
      : null;
    const projectSuccessor = asOf ? `, ${successorCreatedAtExpr("")}` : "";
    const projectLimit = asOf ? "" : "LIMIT ?";

    if (scope === "project" || scope === "all") {
      const conditions = ["project_id = ?", "scope = 'project'"];
      const params: Array<string | number> = [this._currentProject.id];
      if (asOf && projectTemporal) {
        conditions.push(projectTemporal.clause);
        params.push(...projectTemporal.params);
      } else if (!includeSuperseded) {
        conditions.push("status = 'active'");
      }
      if (category) {
        conditions.push("category = ?");
        params.push(category);
      }
      if (key) {
        conditions.push("topic_key = ?");
        params.push(key);
      }
      if (!includeExpired) {
        const expiresExpr = observationColumnExpr(this._db, "expires_at");
        if (expiresExpr) {
          const expiry = observationNotExpiredClause(expiresExpr, expiryNowMs);
          conditions.push(expiry.clause);
          params.push(...expiry.params);
        }
      }
      if (!asOf) params.push(limit);
      const projectSupersedes = observationColumnOrNull(this._db, "supersedes");
      const projectImportance = observationColumnOrNull(this._db, "importance");
      const projectExpiresAt = observationColumnOrNull(this._db, "expires_at");
      const rows = this._db
        .prepare<Array<string | number>, Observation & { successor_created_at?: string | null }>(
          `SELECT id, project_id, category, title, content, topic_key, status,
                  superseded_by, ${projectSupersedes}, scope, agent, session_id, tags, files,
                  ${projectImportance}, ${projectExpiresAt},
                  created_at, updated_at${projectSuccessor}
           FROM observations
           WHERE ${conditions.join(" AND ")}
           ORDER BY updated_at DESC, created_at DESC, rowid DESC ${projectLimit}`
        )
        .all(...params);
      const entityMap = this._fetchEntitiesForObservations(
        rows.map((row) => row.id)
      );
      for (const raw of rows) {
        let observation: Observation;
        if (asOf) {
          const { successor_created_at: _successor, ...rest } = raw;
          const base = withObservationMetadata(rest);
          if (includeSuperseded) {
            const temporal = temporalStatusAt(raw, asOf.ms);
            observation = {
              ...base,
              status: temporal.status,
              superseded_by: temporal.superseded_by,
            };
          } else {
            observation = { ...base, status: "active", superseded_by: null };
          }
        } else {
          const { successor_created_at: _successor, ...rest } = raw;
          observation = withObservationMetadata(rest);
        }
        collected.push({
          observation,
          entities: entityMap.get(observation.id) ?? [],
          scope: "project",
        });
      }
    }

    if (scope === "global" || scope === "all") {
      const globalDb = this.openGlobalReadOnly();
      if (globalDb) {
        try {
          const conditions = ["scope = 'global'"];
          const params: Array<string | number> = [];
          if (asOf && projectTemporal) {
            conditions.push(projectTemporal.clause);
            params.push(...projectTemporal.params);
          } else if (!includeSuperseded) {
            conditions.push("status = 'active'");
          }
          if (category) {
            conditions.push("category = ?");
            params.push(category);
          }
          if (key) {
            conditions.push("topic_key = ?");
            params.push(key);
          }
          if (!includeExpired) {
            const expiresExpr = observationColumnExpr(globalDb, "expires_at");
            if (expiresExpr) {
              const expiry = observationNotExpiredClause(
                expiresExpr,
                expiryNowMs
              );
              conditions.push(expiry.clause);
              params.push(...expiry.params);
            }
          }
          if (!asOf) params.push(limit);
          const globalSupersedes = observationColumnOrNull(globalDb, "supersedes");
          const globalImportance = observationColumnOrNull(globalDb, "importance");
          const globalExpiresAt = observationColumnOrNull(globalDb, "expires_at");
          const rows = globalDb
            .prepare<Array<string | number>, Observation & { successor_created_at?: string | null }>(
              `SELECT id, project_id, category, title, content, topic_key, status,
                      superseded_by, ${globalSupersedes}, scope, agent, session_id, tags, files,
                      ${globalImportance}, ${globalExpiresAt},
                      created_at, updated_at${projectSuccessor}
               FROM observations
               WHERE ${conditions.join(" AND ")}
               ORDER BY updated_at DESC, created_at DESC, rowid DESC ${projectLimit}`
            )
            .all(...params);
          const globalRows: Observation[] = [];
          for (const raw of rows) {
            let observation: Observation;
            if (asOf) {
              const { successor_created_at: _successor, ...rest } = raw;
              const base = withObservationMetadata(rest);
              if (includeSuperseded) {
                const temporal = temporalStatusAt(raw, asOf.ms);
                observation = {
                  ...base,
                  status: temporal.status,
                  superseded_by: temporal.superseded_by,
                };
              } else {
                observation = { ...base, status: "active", superseded_by: null };
              }
            } else {
              const { successor_created_at: _successor, ...rest } = raw;
              observation = withObservationMetadata(rest);
            }
            globalRows.push(observation);
          }
          const resolvedGlobals = shadowIndex
            ? applyScopePrecedence(globalRows, shadowIndex, {
                includeShadowed: false,
              })
            : globalRows;
          for (const observation of resolvedGlobals) {
            collected.push({ observation, entities: [], scope: "global" });
          }
        } finally {
          globalDb.close();
        }
      }
    }

    const seen = new Set<string>();
    return collected
      .filter(({ observation }) => {
        if (seen.has(observation.id)) return false;
        seen.add(observation.id);
        return true;
      })
      .sort((left, right) => {
        if (!asOf) {
          return compareObservationNewestFirst(
            left.observation,
            right.observation
          );
        }
        const leftUpdated =
          timestampMillis(left.observation.updated_at) > asOf.ms
            ? timestampMillis(left.observation.created_at)
            : timestampMillis(left.observation.updated_at);
        const rightUpdated =
          timestampMillis(right.observation.updated_at) > asOf.ms
            ? timestampMillis(right.observation.created_at)
            : timestampMillis(right.observation.updated_at);
        if (rightUpdated !== leftUpdated) return rightUpdated - leftUpdated;
        const createdDelta =
          timestampMillis(right.observation.created_at) -
          timestampMillis(left.observation.created_at);
        if (createdDelta !== 0) return createdDelta;
        return left.observation.id < right.observation.id
          ? -1
          : left.observation.id > right.observation.id
            ? 1
            : 0;
      })
      .slice(0, limit)
      .map(({ observation, entities, scope: entryScope }) => ({
        ...observation,
        scope: observation.scope ?? entryScope,
        entities,
        is_current: observation.status === "active",
        ...(asOf ? { asOf: asOf.asOf } : {}),
      }));
  }

  /**
   * Returns the complete chain for one topic key, oldest first. Predecessor
   * links are followed in both directions so rows written before the
   * `supersedes` column existed still appear in the chain.
   */
  public getObservationHistory(
    key: string,
    options: ObservationHistoryOptions = {}
  ): ObservationHistory {
    const trimmed = typeof key === "string" ? key.trim() : "";
    if (!trimmed) {
      throw new Error("Observation history requires a non-empty key");
    }
    const scope = resolveObservationScope(options.scope);
    const category = options.category ?? null;
    const asOfRaw = options.asOf !== undefined ? options.asOf : options.as_of;
    const asOf =
      asOfRaw !== undefined && asOfRaw !== null
        ? resolveAsOf(asOfRaw, "asOf")
        : null;
    const collected: Array<{
      observation: ObservationRowWithId;
      entities: Entity[];
      scope: ObservationScope;
    }> = [];

    if (scope === "project" || scope === "all") {
      const rows = this.collectObservationChain(
        this._db,
        "project",
        this._currentProject.id,
        trimmed,
        category
      );
      const entityMap = this._fetchEntitiesForObservations(
        rows.map((row) => row.id)
      );
      for (const row of rows) {
        collected.push({
          observation: row,
          entities: entityMap.get(row.id) ?? [],
          scope: "project",
        });
      }
    }

    if (scope === "global" || scope === "all") {
      const globalDb = this.openGlobalReadOnly();
      if (globalDb) {
        try {
          const rows = this.collectObservationChain(
            globalDb,
            "global",
            null,
            trimmed,
            category
          );
          for (const row of rows) {
            collected.push({ observation: row, entities: [], scope: "global" });
          }
        } finally {
          globalDb.close();
        }
      }
    }

    const seen = new Set<string>();
    const sorted = collected
      .filter(({ observation }) => {
        if (seen.has(observation.id)) return false;
        seen.add(observation.id);
        return true;
      })
      .sort((left, right) => {
        const byCreated =
          timestampMillis(left.observation.created_at) -
          timestampMillis(right.observation.created_at);
        if (byCreated !== 0) return byCreated;
        if (left.observation.row_id !== right.observation.row_id) {
          return left.observation.row_id - right.observation.row_id;
        }
        return left.observation.id < right.observation.id ? -1 : 1;
      });
    // Rows written before the `supersedes` column existed only have the forward
    // link. Derive the backward link from it so history is complete either way.
    const predecessorBySuccessor = new Map<string, string>();
    const successorCreatedAt = new Map<string, string>();
    const byId = new Map(
      sorted.map(({ observation }) => [observation.id, observation] as const)
    );
    for (const { observation } of sorted) {
      if (observation.superseded_by) {
        predecessorBySuccessor.set(observation.superseded_by, observation.id);
        const successor = byId.get(observation.superseded_by);
        if (successor) successorCreatedAt.set(observation.id, successor.created_at);
      }
      if (observation.supersedes) {
        successorCreatedAt.set(observation.supersedes, observation.created_at);
      }
    }
    const entries: ObservationHistoryEntry[] = [];
    for (const { observation, entities, scope: entryScope } of sorted) {
      if (asOf && !observationExistsAt(observation, asOf.ms)) continue;
      const { row_id: _rowId, ...rest } = observation;
      let status = rest.status;
      let supersededBy = rest.superseded_by;
      if (asOf) {
        const temporal = temporalStatusAt(
          {
            ...rest,
            successor_created_at:
              successorCreatedAt.get(rest.id) ?? null,
          },
          asOf.ms
        );
        status = temporal.status;
        supersededBy = temporal.superseded_by;
      }
      entries.push({
        ...withObservationMetadata(rest),
        status,
        superseded_by: supersededBy,
        supersedes:
          rest.supersedes ?? predecessorBySuccessor.get(rest.id) ?? null,
        scope: rest.scope ?? entryScope,
        entities,
        is_current: status === "active",
        ...(asOf ? { asOf: asOf.asOf } : {}),
      });
    }
    return {
      key: trimmed,
      category: category ?? null,
      entries,
      ...(asOf ? { asOf: asOf.asOf } : {}),
    };
  }

  private resolveChainScope(value: ChainScope | null | undefined): ChainScope {
    if (value === undefined || value === null) return "project";
    if (value === "project" || value === "global") return value;
    throw new Error(`Invalid scope "${value}"; expected "project" or "global"`);
  }

  private normalizeChainCategory(category: string | null | undefined): string | null {
    if (category === undefined || category === null) return null;
    const trimmed = typeof category === "string" ? category.trim() : "";
    if (!trimmed) return null;
    if (!(VALID_CATEGORIES as readonly string[]).includes(trimmed)) {
      throw new Error(
        `Invalid category "${category}". Allowed categories: ${VALID_CATEGORIES.join(", ")}`
      );
    }
    return trimmed;
  }

  private loadObservationChain(
    scope: ChainScope,
    key: string,
    category: string | null
  ): ObservationChain {
    if (scope === "global" && !this.isGlobalProject()) {
      const globalDb = this.openGlobalReadOnly();
      if (!globalDb) {
        throw new Error(
          `No observations found for key "${key}" in global scope (global store is unavailable)`
        );
      }
      try {
        return buildObservationChain({
          db: globalDb,
          key,
          category,
          scope: "global",
        });
      } finally {
        globalDb.close();
      }
    }
    return buildObservationChain({
      db: this._db,
      key,
      category,
      scope,
      projectId: scope === "project" ? this._currentProject.id : null,
    });
  }

  /**
   * Read-only unified diff between two versions of a topic key. The default
   * pair is the version before the latest and the latest (the active entry when
   * the chain is linear).
   */
  public diffObservation(
    key: string,
    options: ObservationDiffOptions = {}
  ): ObservationDiffResult {
    const trimmedKey = requireNonEmpty(key, "Topic key");
    const scope = this.resolveChainScope(options.scope);
    const category = this.normalizeChainCategory(options.category);
    const chain = this.loadObservationChain(scope, trimmedKey, category);
    if (chain.entries.length < 2) {
      const only = chain.entries[0];
      throw new Error(
        `Key "${trimmedKey}" has only one version (v1, ${only.id}); a diff requires at least two versions`
      );
    }
    const length = chain.entries.length;
    const fromIndex =
      options.from !== undefined && options.from !== null
        ? resolveChainSelector(chain.entries, options.from, "from")
        : length - 2;
    const toIndex =
      options.to !== undefined && options.to !== null
        ? resolveChainSelector(chain.entries, options.to, "to")
        : length - 1;
    return computeObservationDiff(chain, fromIndex, toIndex);
  }

  /**
   * Append-only revert: creates a new active observation with the title and
   * content of the destination version and supersedes the single active entry.
   * A chain with zero or multiple active entries is a conflict and fails; when
   * the active entry already carries the destination title and content the
   * operation is an informative no-op, which keeps repeated reverts idempotent.
   */
  public revertObservation(
    key: string,
    options: RevertObservationOptions
  ): RevertObservationResult {
    const trimmedKey = requireNonEmpty(key, "Topic key");
    const toSelector = requireNonEmpty(options?.to, "Target version");
    const scope = this.resolveChainScope(options?.scope);
    const category = this.normalizeChainCategory(options?.category);
    const reason =
      typeof options?.reason === "string" ? options.reason.trim() : "";

    if (scope === "global" && !this.isGlobalProject()) {
      const global = new MemoryService({
        dbPath: globalMemoryDbPath(this._env),
        projectRoot: globalMemoryDir(this._env),
        env: this._env,
      });
      try {
        return global.revertObservation(trimmedKey, {
          ...options,
          reason: reason || null,
          scope: "global",
        });
      } finally {
        global.close(true);
      }
    }

    const chain = this.loadObservationChain(scope, trimmedKey, category);
    const active = chain.entries.filter((entry) => entry.status === "active");
    if (active.length > 1) {
      throw new Error(
        `Cannot revert key "${trimmedKey}": the chain has ${active.length} active observations (${active
          .map((entry) => entry.id)
          .join(", ")}); resolve the conflict first`
      );
    }
    if (active.length === 0) {
      throw new Error(
        `Cannot revert key "${trimmedKey}": the chain has no active observation to supersede`
      );
    }

    const targetIndex = resolveChainSelector(chain.entries, toSelector, "to");
    const target = chainVersionAt(chain.entries, targetIndex);
    const activeEntry = active[0];
    const activeIndex = chain.entries.findIndex(
      (entry) => entry.id === activeEntry.id
    );
    const currentActive = chain.entries[activeIndex];

    if (target.id === currentActive.id) {
      return {
        key: trimmedKey,
        category: chain.category,
        scope,
        changed: false,
        target,
        superseded: null,
        observation: this.loadObservation(currentActive.id),
        reason: reason || null,
        message: `v${target.version} (${target.id}) is already active for key "${trimmedKey}"; nothing to do.`,
      };
    }

    if (
      currentActive.title === target.title &&
      currentActive.content === target.content
    ) {
      return {
        key: trimmedKey,
        category: chain.category,
        scope,
        changed: false,
        target,
        superseded: null,
        observation: this.loadObservation(currentActive.id),
        reason: reason || null,
        message: `Key "${trimmedKey}" already has the title and content of v${target.version} (${target.id}) in active observation ${currentActive.id}; nothing to do.`,
      };
    }

    const targetEntry = chain.entries[targetIndex];
    const tags = parseJsonArray(targetEntry.tags);
    if (reason) {
      const reasonTag = `revert-reason: ${reason}`;
      if (!tags.includes(reasonTag)) tags.push(reasonTag);
    }
    const saved = this.saveObservation({
      category: chain.category,
      title: target.title,
      content: target.content,
      topicKey: trimmedKey,
      supersedes: trimmedKey,
      scope: chain.scope,
      tags: tags.length > 0 ? tags : null,
      agent: "muninn-revert",
    });
    return {
      key: trimmedKey,
      category: chain.category,
      scope,
      changed: true,
      target,
      superseded: chainVersionAt(chain.entries, activeIndex),
      observation: saved,
      reason: reason || null,
      message: `Reverted key "${trimmedKey}" to v${target.version} (${target.id}): created v${chain.entries.length + 1} (${saved.id}) superseding v${activeIndex + 1} (${currentActive.id})`,
    };
  }

  /**
   * Promotes the single active project observation for `(key, category)` to the
   * global store, copying title, content and tags byte-for-byte and superseding
   * the active global entry when one exists. The project entry is untouched.
   * Provenance is recorded as `promoted-from: project:<id>` and
   * `agent: muninn-promote`; `--reason` adds a `promote-reason:` tag.
   * An active global entry with the same title, content and tags is an
   * informative no-op, so repeating the command is idempotent.
   */
  public promoteObservation(
    key: string,
    options: PromoteObservationOptions = {}
  ): PromoteObservationResult {
    const trimmedKey = requireNonEmpty(key, "Topic key");
    if (this.isGlobalProject()) {
      throw new Error(
        "Promote requires a project memory store; the service is bound to the global store"
      );
    }
    const requestedCategory = this.normalizeChainCategory(options.category);
    const reason =
      typeof options.reason === "string" ? options.reason.trim() : "";

    const projectSupersedes = observationColumnOrNull(this._db, "supersedes");
    const projectRows = this._db
      .prepare<[string, string], Observation>(
        `SELECT id, project_id, category, title, content, topic_key, status,
                superseded_by, ${projectSupersedes}, scope, agent, session_id, tags, files,
                created_at, updated_at
         FROM observations
         WHERE project_id = ? AND scope = 'project' AND status = 'active' AND topic_key = ?
         ORDER BY updated_at DESC, created_at DESC, rowid DESC`
      )
      .all(this._currentProject.id, trimmedKey);

    if (projectRows.length === 0) {
      throw new Error(
        `No active project entry found for key "${trimmedKey}"; nothing to promote.`
      );
    }

    let category = requestedCategory;
    if (category) {
      if (!projectRows.some((row) => row.category === category)) {
        const available = [...new Set(projectRows.map((row) => row.category))]
          .sort()
          .join(", ");
        throw new Error(
          `No active project entry found for key "${trimmedKey}" in category "${category}" (available: ${available}); pass --category <cat> to choose one.`
        );
      }
    } else {
      const categories = [
        ...new Set(projectRows.map((row) => row.category)),
      ].sort();
      if (categories.length > 1) {
        throw new Error(
          `Active project entries for key "${trimmedKey}" exist in multiple categories (${categories.join(", ")}); pass --category <cat>`
        );
      }
      category = categories[0];
    }
    if (!category) {
      throw new Error(
        `No active project entry found for key "${trimmedKey}"; nothing to promote.`
      );
    }

    const projectMatches = projectRows.filter(
      (row) => row.category === category
    );
    if (projectMatches.length > 1) {
      throw new Error(
        `Multiple active project entries (${projectMatches
          .map((row) => row.id)
          .join(", ")}) exist for key "${trimmedKey}" in category "${category}"; resolve the conflict before promoting.`
      );
    }
    const sourceRow = projectMatches[0];
    const sourceEntityMap = this._fetchEntitiesForObservations([sourceRow.id]);
    const source: ObservationWithEntities = {
      ...sourceRow,
      scope: sourceRow.scope ?? "project",
      entities: sourceEntityMap.get(sourceRow.id) ?? [],
    };

    const globalRows = this.readActiveGlobalRowsForKey(trimmedKey);
    const globalMatches = globalRows.filter((row) => row.category === category);
    if (globalMatches.length > 1) {
      throw new Error(
        `Multiple active global entries (${globalMatches
          .map((row) => row.id)
          .join(", ")}) exist for key "${trimmedKey}" in category "${category}"; resolve the conflict before promoting.`
      );
    }
    const existingGlobal = globalMatches[0] ?? null;

    if (!requestedCategory) {
      const otherGlobalCategories = [
        ...new Set(
          globalRows
            .filter((row) => row.category !== category)
            .map((row) => row.category)
        ),
      ].sort();
      if (otherGlobalCategories.length > 0) {
        throw new Error(
          `Key "${trimmedKey}" has an active global entry in another category (${otherGlobalCategories.join(", ")}); pass --category <cat> to choose the chain explicitly.`
        );
      }
    }

    const projectTags = normalizeTagList(parseJsonArray(sourceRow.tags));
    const targetTags = [...projectTags];
    const provenanceTag = `promoted-from: project:${sourceRow.id}`;
    if (!targetTags.includes(provenanceTag)) targetTags.push(provenanceTag);
    if (reason) {
      const reasonTag = `promote-reason: ${reason}`;
      if (!targetTags.includes(reasonTag)) targetTags.push(reasonTag);
    }

    if (
      existingGlobal &&
      existingGlobal.title === sourceRow.title &&
      existingGlobal.content === sourceRow.content &&
      sameTagSet(parseJsonArray(existingGlobal.tags), targetTags)
    ) {
      return {
        key: trimmedKey,
        category,
        source,
        changed: false,
        observation: {
          ...existingGlobal,
          scope: "global",
          entities: [],
        },
        superseded: null,
        reason: reason || null,
        message: `Global entry ${existingGlobal.id} for key "${trimmedKey}" (${category}) already matches the project entry's title, content and tags; nothing to do.`,
      };
    }

    const global = new MemoryService({
      dbPath: globalMemoryDbPath(this._env),
      projectRoot: globalMemoryDir(this._env),
      env: this._env,
    });
    try {
      const saved = global.saveObservation({
        category,
        title: sourceRow.title,
        content: sourceRow.content,
        topicKey: trimmedKey,
        supersedes: existingGlobal ? trimmedKey : null,
        scope: "global",
        agent: "muninn-promote",
        tags: targetTags.length > 0 ? targetTags : null,
      });
      return {
        key: trimmedKey,
        category,
        source,
        changed: true,
        observation: saved,
        superseded: existingGlobal,
        reason: reason || null,
        message: existingGlobal
          ? `Promoted key "${trimmedKey}" (${category}) to global: created ${saved.id} superseding ${existingGlobal.id} from project entry ${sourceRow.id}`
          : `Promoted key "${trimmedKey}" (${category}) to global: created ${saved.id} from project entry ${sourceRow.id}`,
      };
    } finally {
      global.close(true);
    }
  }

  private readActiveGlobalRowsForKey(key: string): Observation[] {
    const globalDb = this.openGlobalReadOnly();
    if (!globalDb) return [];
    try {
      const globalSupersedes = observationColumnOrNull(globalDb, "supersedes");
      return globalDb
        .prepare<[string], Observation>(
          `SELECT id, project_id, category, title, content, topic_key, status,
                  superseded_by, ${globalSupersedes}, scope, agent, session_id, tags, files,
                  created_at, updated_at
           FROM observations
           WHERE scope = 'global' AND status = 'active' AND topic_key = ?
           ORDER BY updated_at DESC, created_at DESC, rowid DESC`
        )
        .all(key);
    } catch {
      return [];
    } finally {
      globalDb.close();
    }
  }

  /** Follows the key's seed rows plus every link that belongs to the chain. */
  private collectObservationChain(
    db: Database.Database,
    scope: ObservationScope,
    projectId: string | null,
    key: string,
    category: string | null
  ): ObservationRowWithId[] {
    const scopeClause =
      scope === "project"
        ? "project_id = ? AND scope = 'project'"
        : "scope = 'global'";
    const baseParams: string[] =
      scope === "project" ? [projectId ?? ""] : [];
    const supersedesColumn = observationColumnOrNull(db, "supersedes");
    const columns = `id, project_id, category, title, content, topic_key, status,
                     superseded_by, ${supersedesColumn}, scope, agent, session_id, tags,
                     files, created_at, updated_at, rowid AS row_id`;
    const byId = new Map<string, ObservationRowWithId>();
    const queue: string[] = [];
    const remember = (row: ObservationRowWithId | undefined): void => {
      if (!row || byId.has(row.id)) return;
      byId.set(row.id, row);
      queue.push(row.id);
    };

    const seedParams = [...baseParams, key];
    let seedFilter = `${scopeClause} AND topic_key = ?`;
    if (category) {
      seedFilter += " AND category = ?";
      seedParams.push(category);
    }
    const seed = db
      .prepare<string[], ObservationRowWithId>(
        `SELECT ${columns} FROM observations
         WHERE ${seedFilter}
         ORDER BY created_at ASC, rowid ASC`
      )
      .all(...seedParams);
    for (const row of seed) remember(row);

    const selectById = db.prepare<string[], ObservationRowWithId>(
      `SELECT ${columns} FROM observations WHERE ${scopeClause} AND id = ?`
    );
    const selectPredecessors = db.prepare<string[], ObservationRowWithId>(
      `SELECT ${columns} FROM observations
       WHERE ${scopeClause} AND superseded_by = ?
       ORDER BY created_at ASC, rowid ASC`
    );

    while (queue.length > 0 && byId.size < 200) {
      const id = queue.shift()!;
      const row = byId.get(id);
      if (!row) continue;
      for (const linked of [row.superseded_by, row.supersedes]) {
        if (!linked || byId.has(linked)) continue;
        remember(selectById.get(...baseParams, linked));
      }
      for (const predecessor of selectPredecessors.all(...baseParams, id)) {
        remember(predecessor);
      }
    }
    return [...byId.values()];
  }

  /**
   * Derives a chronological activity feed from observations, handoffs and the
   * supersession links they already store. No table is written for this view.
   */
  public getTimeline(options: TimelineOptions = {}): TimelineEvent[] {
    const type = options.type ?? "all";
    if (
      type !== "all" &&
      type !== "observation" &&
      type !== "handoff" &&
      type !== "supersession"
    ) {
      throw new Error(
        `Invalid timeline type "${type}"; expected "observation", "handoff", "supersession" or "all"`
      );
    }
    const scope = resolveObservationScope(options.scope);
    const order = options.order ?? "desc";
    if (order !== "asc" && order !== "desc") {
      throw new Error(`Invalid timeline order "${order}"; expected "asc" or "desc"`);
    }
    const limit = clampObservationLimit(options.limit, 50);
    const projectId = options.projectId ?? this._currentProject.id;
    const events: TimelineEvent[] = [];

    const addObservationEvents = (
      rows: Observation[],
      eventScope: ObservationScope
    ): void => {
      const titles = new Map(rows.map((row) => [row.id, row.title]));
      for (const row of rows) {
        events.push({
          id: row.id,
          type: "observation",
          source_type: "observation",
          timestamp: row.created_at,
          scope: eventScope,
          summary: timelineText(`${row.category}: ${row.title}`),
          title: row.title,
          category: row.category,
          status: row.status,
          key: row.topic_key,
          project_id: row.project_id,
        });
        if (row.status === "superseded" && row.superseded_by) {
          const replacement = titles.get(row.superseded_by);
          events.push({
            id: row.id,
            type: "supersession",
            source_type: "observation",
            timestamp: row.updated_at,
            scope: eventScope,
            summary: timelineText(
              `${row.title} -> ${replacement ?? row.superseded_by}`
            ),
            title: row.title,
            category: row.category,
            status: row.status,
            key: row.topic_key,
            replaces_id: row.superseded_by,
            replaces_title: replacement ?? null,
            project_id: row.project_id,
          });
        }
      }
    };

    if (scope === "project" || scope === "all") {
      const projectSupersedes = observationColumnOrNull(this._db, "supersedes");
      const observations = this._db
        .prepare<[string], Observation>(
          `SELECT id, project_id, category, title, content, topic_key, status,
                  superseded_by, ${projectSupersedes}, scope, agent, session_id, tags, files,
                  created_at, updated_at
           FROM observations
           WHERE project_id = ? AND scope = 'project'
           ORDER BY created_at ASC, rowid ASC`
        )
        .all(projectId);
      addObservationEvents(observations, "project");

      const handoffs = this._db
        .prepare<
          [string],
          {
            id: string;
            project_id: string;
            goal: string;
            status: string;
            superseded_by: string | null;
            created_at: string;
            updated_at: string;
          }
        >(
          `SELECT id, project_id, goal, status, superseded_by, created_at, updated_at
           FROM handoffs
           WHERE project_id = ?
           ORDER BY created_at ASC, rowid ASC`
        )
        .all(projectId);
      const handoffById = new Map(handoffs.map((handoff) => [handoff.id, handoff]));
      for (const handoff of handoffs) {
        events.push({
          id: handoff.id,
          type: "handoff",
          source_type: "handoff",
          timestamp: handoff.created_at,
          scope: "project",
          summary: timelineText(handoff.goal),
          title: handoff.goal,
          status: handoff.status,
          project_id: handoff.project_id,
        });
        if (handoff.status === "superseded" && handoff.superseded_by) {
          const replacement = handoffById.get(handoff.superseded_by);
          events.push({
            id: handoff.id,
            type: "supersession",
            source_type: "handoff",
            timestamp: handoff.updated_at,
            scope: "project",
            summary: timelineText(
              `Handoff: ${handoff.goal} -> ${
                replacement?.goal ?? handoff.superseded_by
              }`
            ),
            title: handoff.goal,
            status: handoff.status,
            replaces_id: handoff.superseded_by,
            replaces_title: replacement?.goal ?? null,
            project_id: handoff.project_id,
          });
        }
      }
    }

    if (scope === "global" || scope === "all") {
      const globalDb = this.openGlobalReadOnly();
      if (globalDb) {
        try {
          const globalSupersedes = observationColumnOrNull(globalDb, "supersedes");
          const observations = globalDb
            .prepare<[], Observation>(
              `SELECT id, project_id, category, title, content, topic_key, status,
                      superseded_by, ${globalSupersedes}, scope, agent, session_id, tags, files,
                      created_at, updated_at
               FROM observations
               WHERE scope = 'global'
               ORDER BY created_at ASC, rowid ASC`
            )
            .all();
          addObservationEvents(observations, "global");
        } finally {
          globalDb.close();
        }
      }
    }

    const filtered =
      type === "all" ? events : events.filter((event) => event.type === type);
    filtered.sort((left, right) => {
      const delta =
        timestampMillis(right.timestamp) - timestampMillis(left.timestamp);
      if (delta !== 0) return order === "desc" ? delta : -delta;
      const leftKey = `${left.timestamp}\u0000${left.id}\u0000${left.type}`;
      const rightKey = `${right.timestamp}\u0000${right.id}\u0000${right.type}`;
      if (leftKey === rightKey) return 0;
      const ascending = leftKey < rightKey ? -1 : 1;
      return order === "desc" ? -ascending : ascending;
    });
    return filtered.slice(0, limit);
  }

  /**
   * Lists placeholder-file-path entities that are not backed by the indexed
   * code graph. Read-only: safe for diagnostics such as `muninn doctor`.
   */
  public findGhostEntities(options?: GhostEntityOptions): GhostEntity[] {
    const projectId =
      options?.projectId ?? options?.project_id ?? this._currentProject.id;
    return findGhostEntitiesInDatabase(this._db, projectId);
  }

  /**
   * Deletes ghost entities and their observation/dependency links atomically.
   * With `dryRun`, the same candidates are reported without writing anything.
   */
  public pruneGhostEntities(
    options?: GhostEntityOptions & {
      dryRun?: boolean | null;
      dry_run?: boolean | null;
    }
  ): PruneGhostEntitiesReport {
    const projectId =
      options?.projectId ?? options?.project_id ?? this._currentProject.id;
    return pruneGhostEntitiesInDatabase(this._db, {
      projectId,
      dryRun: options?.dryRun ?? options?.dry_run ?? false,
    });
  }

  /** Lists expired observations for this project (or an explicit project id). */
  public findExpiredObservations(
    options?: {
      projectId?: string | null;
      project_id?: string | null;
      now?: number | Date | string | null;
    }
  ): ExpiredObservation[] {
    return findExpiredObservationsInDatabase(this._db, {
      projectId: options?.projectId ?? options?.project_id ?? this._currentProject.id,
      now: options?.now,
    });
  }

  /** Deletes expired observations atomically; dry-run only reports candidates. */
  public pruneExpiredObservations(
    options?: PruneExpiredObservationsOptions
  ): PruneExpiredObservationsReport {
    return pruneExpiredObservationsInDatabase(this._db, {
      ...options,
      projectId:
        options?.projectId ??
        options?.project_id ??
        this._currentProject.id,
    });
  }

  /**
   * Lists active, non-expired observations that share `(category, topicKey)`
   * across this project's store and the global store. Never resolves them.
   */
  public findConflicts(options?: {
    projectId?: string | null;
    project_id?: string | null;
    now?: number | Date | string | null;
  }): MemoryConflict[] {
    const globalDb = this.openGlobalReadOnly();
    try {
      return findConflictsInDatabase(this._db, {
        projectId:
          options?.projectId ??
          options?.project_id ??
          this._currentProject.id,
        now: options?.now,
        globalDb,
      });
    } finally {
      globalDb?.close();
    }
  }

  /**
   * Transactionally links an entity to an observation.
   */
  public linkSymbol(
    inputOrObsId: LinkSymbolInput | string,
    symbolArg?: SymbolInput | string
  ): { observation: Observation; entity: Entity } {
    let observationId: string | undefined;
    let symbol: SymbolInput | string;

    if (typeof inputOrObsId === "string") {
      observationId = inputOrObsId;
      if (!symbolArg) {
        throw new Error("Symbol must be provided to linkSymbol");
      }
      symbol = symbolArg;
    } else {
      observationId =
        inputOrObsId.observationId ??
        inputOrObsId.observation_id;
      symbol = inputOrObsId.symbol;
    }

    if (!observationId) {
      throw new Error("observationId is required for linkSymbol");
    }
    if (!symbol) {
      throw new Error("symbol is required for linkSymbol");
    }

    const supersedesColumn = observationColumnOrNull(this._db, "supersedes");
    const observation = this._db
      .prepare<[string], Observation>(
        `SELECT id, project_id, category, title, content, topic_key, status,
                superseded_by, ${supersedesColumn}, created_at, updated_at
         FROM observations
         WHERE id = ?`
      )
      .get(observationId);

    if (!observation) {
      throw new Error(`Observation with id "${observationId}" not found`);
    }

    const projectId = observation.project_id;
    const norm = resolveSymbolForStorage(this._db, projectId, symbol);

    return this._db.transaction(() => {
      let entity = this._db
        .prepare<[string, string], Entity>(
          `SELECT id, project_id, entity_type, identifier, file_path
           FROM entities
           WHERE project_id = ? AND identifier = ?`
        )
        .get(projectId, norm.identifier);

      if (!entity) {
        const entityId = crypto.randomUUID();
        this._db
          .prepare(
            `INSERT INTO entities (id, project_id, entity_type, identifier, file_path)
             VALUES (?, ?, ?, ?, ?)`
          )
          .run(
            entityId,
            projectId,
            norm.entityType,
            norm.identifier,
            norm.filePath
          );

        entity = {
          id: entityId,
          project_id: projectId,
          entity_type: norm.entityType,
          identifier: norm.identifier,
          file_path: norm.filePath,
        };
      }

      this._db
        .prepare(
          `INSERT OR IGNORE INTO observation_entities (observation_id, entity_id)
           VALUES (?, ?)`
        )
        .run(observationId, entity.id);

      return {
        observation,
        entity,
      };
    })();
  }

  /**
   * Inspects a symbol in Muninn memory, returning its entity metadata,
   * incoming and outgoing dependencies, and linked observations.
   */
  public inspectSymbol(
    symbol: string,
    projectId?: string
  ): SymbolInspection | null {
    if (!symbol || typeof symbol !== "string" || !symbol.trim()) {
      return null;
    }

    const targetProjectId = projectId ?? this._currentProject.id;
    const entity = resolveEntityByIdentifier(
      this._db,
      targetProjectId,
      symbol.trim()
    );

    if (!entity) {
      return null;
    }

    // Fetch outgoing dependencies
    type DepRow = Entity & { relation_type: DependencyRelationType };
    const outgoingRows = this._db
      .prepare<[string], DepRow>(
        `SELECT e.id, e.project_id, e.entity_type, e.identifier, e.file_path, ed.relation_type
         FROM entity_dependencies ed
         JOIN entities e ON e.id = ed.target_entity_id
         WHERE ed.source_entity_id = ?
         ORDER BY e.identifier ASC`
      )
      .all(entity.id);

    const outgoing: SymbolInspectionDependency[] = outgoingRows.map((r) => ({
      entity: {
        id: r.id,
        project_id: r.project_id,
        entity_type: r.entity_type,
        identifier: r.identifier,
        file_path: r.file_path,
      },
      relationType: r.relation_type,
    }));

    // Fetch incoming dependencies
    const incomingRows = this._db
      .prepare<[string], DepRow>(
        `SELECT e.id, e.project_id, e.entity_type, e.identifier, e.file_path, ed.relation_type
         FROM entity_dependencies ed
         JOIN entities e ON e.id = ed.source_entity_id
         WHERE ed.target_entity_id = ?
         ORDER BY e.identifier ASC`
      )
      .all(entity.id);

    const incoming: SymbolInspectionDependency[] = incomingRows.map((r) => ({
      entity: {
        id: r.id,
        project_id: r.project_id,
        entity_type: r.entity_type,
        identifier: r.identifier,
        file_path: r.file_path,
      },
      relationType: r.relation_type,
    }));

    // Fetch linked observations
    const supersedesColumn = observationColumnOrNull(this._db, "supersedes", "o");
    const observations = this._db
      .prepare<[string], Observation>(
        `SELECT o.id, o.project_id, o.category, o.title, o.content, o.topic_key,
                o.status, o.superseded_by, ${supersedesColumn}, o.created_at, o.updated_at
         FROM observations o
         JOIN observation_entities oe ON oe.observation_id = o.id
         WHERE oe.entity_id = ?
         ORDER BY o.updated_at DESC, o.created_at DESC`
      )
      .all(entity.id);

    return {
      entity,
      dependencies: {
        outgoing,
        incoming,
      },
      neighbors: collectNeighbors(
        this._db,
        entity,
        DEFAULT_NEIGHBOR_DEPTH,
        DEFAULT_NEIGHBOR_LIMIT
      ),
      observations,
    };
  }

  /**
   * Returns bounded, deterministic graph neighbors for an indexed symbol.
   *
   * Traversal follows stored `entity_dependencies` edges in both directions,
   * groups them by direction and relation, and never returns the same entity
   * twice. Depth is clamped to 1–2 (default 1) and the result limit to 1–50
   * (default 20).
   */
  public neighbors(
    identifier: string,
    options?: NeighborOptions
  ): SymbolNeighbors | null {
    if (!identifier || typeof identifier !== "string" || !identifier.trim()) {
      return null;
    }
    const entity = resolveEntityByIdentifier(
      this._db,
      this._currentProject.id,
      identifier.trim()
    );
    if (!entity) {
      return null;
    }
    return collectNeighbors(
      this._db,
      entity,
      options?.depth,
      options?.limit
    );
  }

  /**
   * Builds the bounded, deterministic session brief from the already-initialized
   * service database. This method itself only reads; the standalone
   * {@link readSessionBrief} entry point is the one that opens a database
   * read-only and fails open when it is missing or unusable.
   */
  public getSessionBrief(options?: SessionBriefOptions): SessionBrief {
    const budgetChars = resolveSessionBriefBudget(options?.budgetChars);
    const selectedPaths = resolveSessionBriefPaths(
      options?.paths,
      this._currentProject.root_path
    );
    const expandGraph = options?.expandGraph !== false;
    const asOfRaw = options?.asOf !== undefined ? options.asOf : options?.as_of;
    const asOf =
      asOfRaw !== undefined && asOfRaw !== null
        ? resolveAsOf(asOfRaw, "asOf")
        : null;
    const includeExpired =
      options?.includeExpired === true || options?.include_expired === true;
    const expiryNowMs = asOf
      ? asOf.ms
      : resolveNow(options?.now, Date.now(), "now");
    try {
      return assembleSessionBrief(
        this._db,
        sessionBriefProjectFromRow(this._currentProject),
        this._currentProject.id,
        selectedPaths,
        budgetChars,
        [],
        expandGraph,
        resolveSessionBriefDetail(options?.detail, budgetChars),
        options?.includeShadowed === true || options?.include_shadowed === true,
        asOf,
        includeExpired,
        expiryNowMs
      );
    } catch (err) {
      return buildUnavailableSessionBrief(
        this._currentProject.root_path,
        selectedPaths,
        budgetChars,
        err,
        this._currentProject,
        asOf?.asOf
      );
    }
  }

  /**
   * Builds a deterministic, token-budgeted memory kernel from the active
   * project state (respecting project-over-global shadowing, lifecycle chains
   * and an optional as-of instant). Read-only over the existing stores.
   */
  public getKernel(options?: KernelOptions): KernelResult {
    const budget = resolveKernelBudget(options?.budget);
    const projectOnly =
      options?.projectOnly === true || options?.project_only === true;
    const asOfRaw = options?.asOf !== undefined ? options.asOf : options?.as_of;
    const asOf =
      asOfRaw !== undefined && asOfRaw !== null
        ? resolveAsOf(asOfRaw, "asOf")
        : null;
    const nowMs = resolveNow(options?.now, Date.now(), "now");
    const expiryNowMs = asOf ? asOf.ms : nowMs;
    const projectId = this._currentProject.id;
    const candidates: KernelCandidate[] = [];
    const seen = new Set<string>();
    const addCandidate = (candidate: KernelCandidate): void => {
      if (seen.has(candidate.id)) return;
      seen.add(candidate.id);
      candidates.push(candidate);
    };

    const projectState = this.loadKernelProjectState(
      projectId,
      asOf,
      expiryNowMs
    );
    let omittedExpired = projectState.omittedExpired;
    for (const candidate of projectState.candidates) {
      addCandidate(candidate);
    }
    if (!projectOnly) {
      const globals = this.readGlobalObservations(
        1_000_000_000,
        undefined,
        null,
        { asOf, includeExpired: true, nowMs: expiryNowMs }
      ).map((row) => ({
        ...row,
        scope: row.scope ?? "global",
      }));
      const liveGlobals = [];
      for (const observation of globals) {
        if (
          isObservationExpired(
            observation.expires_at ?? observation.expiresAt,
            expiryNowMs
          )
        ) {
          omittedExpired += 1;
          continue;
        }
        liveGlobals.push(observation);
      }
      const visibleGlobals = applyScopePrecedence(
        liveGlobals,
        this.projectShadowIndex(projectId, asOf, {
          nowMs: expiryNowMs,
          includeExpired: false,
        }),
        { includeShadowed: false }
      );
      for (const observation of visibleGlobals) {
        addCandidate(
          this.kernelCandidateFromObservation(observation, "global", asOf)
        );
      }
    }

    let handoff: Handoff | null = null;
    try {
      handoff = this.getActiveHandoff(projectId);
    } catch {
      handoff = null;
    }

    let baselineTokens: number | undefined;
    try {
      const fullBrief = this.getSessionBrief({
        budgetChars: "all",
        detail: "full",
        now: expiryNowMs,
        ...(asOf ? { asOf: asOf.asOf } : {}),
      });
      baselineTokens = estimateKernelTokens(fullBrief.markdown);
    } catch {
      baselineTokens = undefined;
    }

    return buildKernelResult({
      projectName: this._currentProject.name,
      budget,
      candidates,
      handoff: handoff
        ? {
            goal: handoff.goal,
            state: handoff.state,
            next_steps: handoff.next_steps,
            open_questions: handoff.open_questions,
            branch: handoff.branch,
          }
        : null,
      asOf: asOf?.asOf ?? null,
      nowMs: asOf?.ms,
      omittedExpired,
      baselineTokens,
    });
  }

  private kernelCandidateFromObservation(
    observation: Observation,
    scope: "project" | "global",
    asOf: ResolvedAsOf | null
  ): KernelCandidate {
    const effectiveUpdated =
      asOf && timestampMillis(observation.updated_at) > asOf.ms
        ? observation.created_at
        : observation.updated_at;
    return {
      id: observation.id,
      category: observation.category,
      title: observation.title,
      content: observation.content,
      topic_key: observation.topic_key,
      scope,
      created_at: observation.created_at,
      updated_at: effectiveUpdated,
    };
  }

  private loadKernelProjectState(
    projectId: string,
    asOf: ResolvedAsOf | null,
    expiryNowMs: number
  ): { candidates: KernelCandidate[]; omittedExpired: number } {
    try {
      const conditions = ["project_id = ?", "scope = 'project'"];
      const params: Array<string | number> = [projectId];
      if (asOf) {
        const temporal = asOfActiveClause("", asOf.seconds);
        conditions.push(temporal.clause);
        params.push(...temporal.params);
      } else {
        conditions.push("status = 'active'");
      }
      const supersedes = observationColumnOrNull(this._db, "supersedes");
      const importance = observationColumnOrNull(this._db, "importance");
      const expiresAt = observationColumnOrNull(this._db, "expires_at");
      const successor = asOf ? `, ${successorCreatedAtExpr("")}` : "";
      const rows = this._db
        .prepare<
          Array<string | number>,
          Observation & { successor_created_at?: string | null }
        >(
          `SELECT id, project_id, category, title, content, topic_key, status,
                  superseded_by, ${supersedes}, scope, agent, session_id, tags, files,
                  ${importance}, ${expiresAt},
                  created_at, updated_at${successor}
           FROM observations
           WHERE ${conditions.join(" AND ")}
           ORDER BY updated_at DESC, created_at DESC, rowid DESC`
        )
        .all(...params);
      const candidates: KernelCandidate[] = [];
      let omittedExpired = 0;
      for (const raw of rows) {
        const { successor_created_at: _successor, ...rest } = raw;
        const base = withObservationMetadata(rest);
        const observation: Observation = asOf
          ? { ...base, status: "active", superseded_by: null }
          : base;
        if (isObservationExpired(observation.expiresAt, expiryNowMs)) {
          omittedExpired += 1;
          continue;
        }
        candidates.push(
          this.kernelCandidateFromObservation(observation, "project", asOf)
        );
      }
      return { candidates, omittedExpired };
    } catch {
      return { candidates: [], omittedExpired: 0 };
    }
  }

  /**
   * Collapse redundant observations within a project. Two rows are redundant when
   * one is a `muninn-seed` extract and the other is a real session record with the
   * same normalized title, or when their title and body are byte-identical after
   * whitespace normalization. The redundant row is marked `superseded` (never
   * deleted) and points at the row that was kept.
   */
  public dedupObservations(options?: DedupOptions): DedupReport {
    const dryRun = options?.dryRun === true;
    const projectId =
      options?.projectId !== undefined
        ? options.projectId
        : options?.project_id !== undefined
          ? options.project_id
          : this._currentProject.id;
    const supersedesColumn = observationColumnOrNull(this._db, "supersedes");
    const rows = this._db
      .prepare<[string], Observation>(
        `SELECT id, project_id, category, title, content, topic_key, status,
                superseded_by, ${supersedesColumn}, agent, created_at, updated_at
         FROM observations
         WHERE project_id = ? AND status = 'active'
         ORDER BY created_at ASC, rowid ASC`
      )
      .all(projectId ?? "");

    const groups = new Map<string, Observation[]>();
    for (const row of rows) {
      const key = `${row.title.trim().replace(/\s+/g, " ").toLocaleLowerCase()}`;
      const group = groups.get(key);
      if (group) group.push(row);
      else groups.set(key, [row]);
    }

    const entries: DedupEntry[] = [];
    for (const group of groups.values()) {
      if (group.length < 2) continue;
      const ranked = [...group].sort((left, right) => {
        const leftSeed = left.agent === "muninn-seed" ? 1 : 0;
        const rightSeed = right.agent === "muninn-seed" ? 1 : 0;
        if (leftSeed !== rightSeed) return leftSeed - rightSeed;
        return String(right.updated_at).localeCompare(String(left.updated_at));
      });
      const keeper = ranked[0]!;
      for (const candidate of ranked.slice(1)) {
        const sameContent =
          normalizeForDuplicateCheck(candidate.content) ===
          normalizeForDuplicateCheck(keeper.content);
        const seedCopy = candidate.agent === "muninn-seed";
        if (!sameContent && !seedCopy) continue;
        entries.push({
          kept: keeper.id,
          superseded: candidate.id,
          title: candidate.title,
          reason: sameContent ? "identical-content" : "seeded-copy",
        });
      }
    }

    if (!dryRun && entries.length > 0) {
      const supersede = this._db.prepare(
        `UPDATE observations
         SET status = 'superseded', superseded_by = ?, updated_at = CURRENT_TIMESTAMP
         WHERE id = ? AND status = 'active'`
      );
      this._db.transaction(() => {
        for (const entry of entries) supersede.run(entry.kept, entry.superseded);
      })();
    }

    return {
      dryRun,
      groups: new Set(entries.map((entry) => entry.kept)).size,
      superseded: entries.length,
      entries,
    };
  }

  /**
   * Retrieves aggregate counts of projects, observations, entities, and links.
   */
  public getStats(projectId?: string): MemoryStats {
    if (projectId) {
      const pCount =
        this._db
          .prepare<[string], { count: number }>(
            "SELECT COUNT(*) as count FROM projects WHERE id = ?"
          )
          .get(projectId)?.count ?? 0;
      const oCount =
        this._db
          .prepare<[string], { count: number }>(
            "SELECT COUNT(*) as count FROM observations WHERE project_id = ?"
          )
          .get(projectId)?.count ?? 0;
      const eCount =
        this._db
          .prepare<[string], { count: number }>(
            "SELECT COUNT(*) as count FROM entities WHERE project_id = ?"
          )
          .get(projectId)?.count ?? 0;
      const lCount =
        this._db
          .prepare<[string], { count: number }>(
            `SELECT COUNT(*) as count
             FROM observation_entities oe
             JOIN observations o ON o.id = oe.observation_id
             WHERE o.project_id = ?`
          )
          .get(projectId)?.count ?? 0;

      return {
        projects: pCount,
        observations: oCount,
        entities: eCount,
        links: lCount,
      };
    }

    const pCount =
      this._db
        .prepare<[], { count: number }>(
          "SELECT COUNT(*) as count FROM projects"
        )
        .get()?.count ?? 0;
    const oCount =
      this._db
        .prepare<[], { count: number }>(
          "SELECT COUNT(*) as count FROM observations"
        )
        .get()?.count ?? 0;
    const eCount =
      this._db
        .prepare<[], { count: number }>(
          "SELECT COUNT(*) as count FROM entities"
        )
        .get()?.count ?? 0;
    const lCount =
      this._db
        .prepare<[], { count: number }>(
          "SELECT COUNT(*) as count FROM observation_entities"
        )
        .get()?.count ?? 0;

    return {
      projects: pCount,
      observations: oCount,
      entities: eCount,
      links: lCount,
    };
  }

  /**
   * Exports all observations with linked entities to a JSON Lines (.jsonl) file.
   */
  public syncToDisk(
    targetPath?: string,
    options?: { projectId?: string; allProjects?: boolean }
  ): { path: string; count: number; handoffs: number };
  public syncToDisk(
    options?: { projectId?: string; allProjects?: boolean }
  ): { path: string; count: number; handoffs: number };
  public syncToDisk(
    targetPathOrOptions?: string | { projectId?: string; allProjects?: boolean },
    optionsArg?: { projectId?: string; allProjects?: boolean }
  ): { path: string; count: number; handoffs: number } {
    let targetPath: string | undefined;
    let options: { projectId?: string; allProjects?: boolean } | undefined;

    if (typeof targetPathOrOptions === "object" && targetPathOrOptions !== null) {
      options = targetPathOrOptions;
      targetPath = undefined;
    } else {
      targetPath = targetPathOrOptions;
      options = optionsArg;
    }

    let resolvedPath: string;
    if (targetPath) {
      if (path.isAbsolute(targetPath)) {
        resolvedPath = path.resolve(targetPath);
      } else {
        const root =
          this._currentProject.root_path || findGitRoot() || process.cwd();
        resolvedPath = path.resolve(root, targetPath);
      }
    } else {
      resolvedPath = this.memoryExportPath();
    }

    this.assertMemoryPath(resolvedPath, "write");

    const dir = path.dirname(resolvedPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    }

    const targetProjectId = options?.projectId ?? this._currentProject.id;
    let observations: Observation[];
    let entityRows: (Entity & { observation_id: string })[];

    if (options?.allProjects === true) {
      observations = this._db
        .prepare<[], Observation>(
          `SELECT id, project_id, category, title, content, topic_key, status,
                  superseded_by, supersedes, scope, agent, session_id, tags, files,
                  importance, expires_at, created_at, updated_at
           FROM observations
           ORDER BY created_at ASC`
        )
        .all();

      entityRows = this._db
        .prepare<[], Entity & { observation_id: string }>(
          `SELECT e.id, e.project_id, e.entity_type, e.identifier, e.file_path, oe.observation_id
           FROM entities e
           JOIN observation_entities oe ON oe.entity_id = e.id
           ORDER BY e.identifier ASC`
        )
        .all();
    } else {
      observations = this._db
        .prepare<[string], Observation>(
          `SELECT id, project_id, category, title, content, topic_key, status,
                  superseded_by, supersedes, scope, agent, session_id, tags, files,
                  importance, expires_at, created_at, updated_at
           FROM observations
           WHERE project_id = ?
           ORDER BY created_at ASC`
        )
        .all(targetProjectId);

      entityRows = this._db
        .prepare<[string], Entity & { observation_id: string }>(
          `SELECT e.id, e.project_id, e.entity_type, e.identifier, e.file_path, oe.observation_id
           FROM entities e
           JOIN observation_entities oe ON oe.entity_id = e.id
           JOIN observations o ON o.id = oe.observation_id
           WHERE o.project_id = ?
           ORDER BY e.identifier ASC`
        )
        .all(targetProjectId);
    }

    const entityMap = new Map<string, Entity[]>();
    for (const row of entityRows) {
      let list = entityMap.get(row.observation_id);
      if (!list) {
        list = [];
        entityMap.set(row.observation_id, list);
      }
      list.push({
        id: row.id,
        project_id: row.project_id,
        entity_type: row.entity_type,
        identifier: row.identifier,
        file_path: row.file_path,
      });
    }

    const lines = observations.map((obs) => {
      const record: ObservationWithEntities = {
        ...withObservationMetadata(obs),
        entities: entityMap.get(obs.id) ?? [],
      };
      return JSON.stringify(record);
    });

    // Handoffs travel with the snapshot: continuity is the point of a snapshot.
    const handoffRows =
      options?.allProjects === true
        ? this._db
            .prepare<[], HandoffRow>(
              `SELECT ${HANDOFF_COLUMNS}
               FROM handoffs ORDER BY created_at ASC`
            )
            .all()
        : this._db
            .prepare<[string], HandoffRow>(
              `SELECT ${HANDOFF_COLUMNS}
               FROM handoffs WHERE project_id = ? ORDER BY created_at ASC`
            )
            .all(targetProjectId);
    for (const row of handoffRows) {
      lines.push(
        JSON.stringify({
          type: "handoff",
          id: row.id,
          project_id: row.project_id,
          goal: row.goal,
          state: row.state,
          status: row.status,
          agent: row.agent,
          session_id: row.session_id,
          branch: row.branch,
          files_touched: parseJsonArray(row.files_touched),
          open_questions: parseJsonArray(row.open_questions),
          next_steps: parseJsonArray(row.next_steps),
          decisions: parseJsonArray(row.decisions),
          blockers: parseJsonArray(row.blockers),
          tags: parseJsonArray(row.tags),
          superseded_by: row.superseded_by ?? null,
          created_at: row.created_at,
          updated_at: row.updated_at,
        })
      );
    }

    const tmpPath = `${resolvedPath}.tmp`;
    try {
      fs.writeFileSync(
        tmpPath,
        lines.length > 0 ? lines.join("\n") + "\n" : "",
        { encoding: "utf-8", mode: 0o600 }
      );
      try {
        fs.chmodSync(tmpPath, 0o600);
      } catch {
        // ignore on platforms where chmod fails
      }
      fs.renameSync(tmpPath, resolvedPath);
    } catch (err) {
      if (fs.existsSync(tmpPath)) {
        try {
          fs.unlinkSync(tmpPath);
        } catch {
          // ignore cleanup error
        }
      }
      throw err;
    }

    return {
      path: resolvedPath,
      count: observations.length,
      handoffs: handoffRows.length,
    };
  }

  /**
   * Reads a JSON Lines (.jsonl) file and idempotently imports records into the database.
   */
  public importFromDisk(sourcePath?: string): {
    imported: number;
    skipped: number;
  } {
    let resolvedPath: string;
    if (sourcePath) {
      if (path.isAbsolute(sourcePath)) {
        resolvedPath = path.resolve(sourcePath);
      } else {
        const root =
          this._currentProject.root_path || findGitRoot() || process.cwd();
        resolvedPath = path.resolve(root, sourcePath);
      }
    } else {
      resolvedPath = this.memoryExportPath();
    }

    this.assertMemoryPath(resolvedPath, "read");

    if (!fs.existsSync(resolvedPath)) {
      return { imported: 0, skipped: 0 };
    }

    const content = fs.readFileSync(resolvedPath, "utf-8");
    const rawLines = content
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);

    let imported = 0;
    let skipped = 0;

    const importTx = this._db.transaction(() => {
      const checkObsStmt = this._db.prepare<[string], { id: string }>(
        "SELECT id FROM observations WHERE id = ?"
      );
      const checkProjStmt = this._db.prepare<[string], { id: string }>(
        "SELECT id FROM projects WHERE id = ?"
      );
      const insertObsStmt = this._db.prepare(
        `INSERT INTO observations
           (id, project_id, category, title, content, topic_key, status,
            superseded_by, supersedes, scope, agent, session_id, tags, files,
            importance, expires_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      const findEntityStmt = this._db.prepare<[string, string], Entity>(
        `SELECT id, project_id, entity_type, identifier, file_path
         FROM entities
         WHERE project_id = ? AND identifier = ?`
      );
      const insertEntityStmt = this._db.prepare(
        `INSERT INTO entities (id, project_id, entity_type, identifier, file_path)
         VALUES (?, ?, ?, ?, ?)`
      );
      const linkStmt = this._db.prepare(
        `INSERT OR IGNORE INTO observation_entities (observation_id, entity_id)
         VALUES (?, ?)`
      );
      const insertHandoffStmt = this._db.prepare(
        `INSERT OR IGNORE INTO handoffs
           (id, project_id, goal, state, status, agent, session_id, branch,
            files_touched, open_questions, next_steps, decisions, blockers, tags,
            superseded_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );

      for (const line of rawLines) {
        let record: any;
        try {
          record = JSON.parse(line);
        } catch {
          continue;
        }

        if (!record || typeof record !== "object") {
          continue;
        }

        if (record.type === "handoff") {
          if (
            typeof record.id !== "string" ||
            !record.id.trim() ||
            typeof record.goal !== "string" ||
            typeof record.state !== "string"
          ) {
            continue;
          }
          const handoffProjectId =
            typeof record.project_id === "string" &&
            checkProjStmt.get(record.project_id)
              ? record.project_id
              : this._currentProject.id;
          const status = ["active", "superseded", "closed"].includes(
            String(record.status)
          )
            ? String(record.status)
            : "active";
          const result = insertHandoffStmt.run(
            record.id,
            handoffProjectId,
            record.goal,
            record.state,
            status,
            record.agent ?? null,
            record.session_id ?? null,
            record.branch ?? null,
            toJsonArray(record.files_touched),
            toJsonArray(record.open_questions),
            toJsonArray(record.next_steps),
            toJsonArray(record.decisions),
            toJsonArray(record.blockers),
            toJsonArray(record.tags),
            record.superseded_by ?? record.supersededBy ?? null,
            record.created_at ?? new Date().toISOString(),
            record.updated_at ?? record.created_at ?? new Date().toISOString()
          );
          if (result.changes > 0) imported++;
          else skipped++;
          continue;
        }

        if (
          !(
            typeof record.id === "string" &&
            typeof record.title === "string" &&
            typeof record.content === "string"
          ) ||
          !record.id.trim() ||
          !record.title.trim()
        ) {
          continue;
        }

        const existing = checkObsStmt.get(record.id);
        if (existing) {
          skipped++;
          continue;
        }

        let projectId = record.project_id ?? record.projectId;
        if (!projectId || !checkProjStmt.get(projectId)) {
          projectId = this._currentProject.id;
        }

        const category = (VALID_CATEGORIES as readonly string[]).includes(
          record.category
        )
          ? record.category
          : "decision";

        const topicKey =
          record.topic_key !== undefined
            ? record.topic_key
            : (record.topicKey ?? null);
        const createdAt = record.created_at ?? new Date().toISOString();
        const updatedAt = record.updated_at ?? createdAt;
        const status = record.status === "superseded" ? "superseded" : "active";
        const supersededBy =
          record.superseded_by ?? record.supersededBy ?? null;
        const supersedes = record.supersedes ?? record.supersedes_id ?? null;
        let importance = DEFAULT_OBSERVATION_IMPORTANCE;
        try {
          importance = resolveObservationImportance(record.importance);
        } catch {
          importance = DEFAULT_OBSERVATION_IMPORTANCE;
        }
        let expiresAt: string | null = null;
        try {
          expiresAt = resolveExpiresAt({
            expiresAt: record.expires_at ?? record.expiresAt ?? null,
          });
        } catch {
          expiresAt = null;
        }

        insertObsStmt.run(
          record.id,
          projectId,
          category,
          record.title,
          record.content,
          topicKey,
          status,
          supersededBy,
          supersedes,
          record.scope === "global" ? "global" : "project",
          record.agent ?? null,
          record.session_id ?? record.sessionId ?? null,
          record.tags ?? null,
          record.files ?? null,
          importance,
          expiresAt,
          createdAt,
          updatedAt
        );

        const symbols = record.entities ?? record.symbols ?? [];
        if (Array.isArray(symbols)) {
          for (const sym of symbols) {
            const norm = normalizeSymbol(sym);
            let entity = findEntityStmt.get(projectId, norm.identifier);
            let entityId: string;
            if (entity) {
              entityId = entity.id;
            } else {
              entityId = sym.id ?? crypto.randomUUID();
              insertEntityStmt.run(
                entityId,
                projectId,
                norm.entityType,
                norm.identifier,
                norm.filePath
              );
            }
            linkStmt.run(record.id, entityId);
          }
        }

        imported++;
      }
    });

    importTx();
    return { imported, skipped };
  }
}
