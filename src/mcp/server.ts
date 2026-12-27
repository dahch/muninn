import fs from "node:fs";
import path from "node:path";
import type { Readable, Writable } from "node:stream";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type JSONRPCMessage,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { sanitizeTerminalText } from "../util/text.js";
import { extractSearchTerms } from "../service/search-plan.js";
import { compactObservation, compactSearchResults } from "./compact.js";
import { compactToolSchema } from "./schema-compact.js";
import {
  MemoryService,
  VALID_CATEGORIES,
  MAX_SESSION_BRIEF_BUDGET,
  DEFAULT_SESSION_BRIEF_BUDGET,
  DEFAULT_KERNEL_BUDGET_TOKENS,
  SESSION_BRIEF_ALL_BUDGET,
  readSessionBrief,
  type SessionBriefBudget,
  type IMemoryService,
  type MemoryServiceOptions,
  type ObservationWithEntities,
  type SearchResult,
  type MemoryStats,
  type ObservationCategory,
  type SymbolInput,
} from "../service/index.js";
import {
  buildFallbackServerInstructions,
  buildServerInstructionsFromRules,
} from "../agent-rules.js";
import { verifyTypeScriptContracts } from "../contracts/compiler.js";
import { TYPESCRIPT_REQUIRED_MESSAGE } from "../util/typescript.js";
import {
  memoryDbPath,
  projectStorageDir,
  readRegistry,
  resolveProjectContext,
} from "../project/identity.js";
import {
  renderWorkspaceGuidance,
  resolveSessionWorkspace,
  sessionAutodetectEnabled,
} from "../project/session.js";
import {
  buildExplore,
  checkIndexFreshness,
  findImportCycles,
  lookupSymbol,
  getAffectedTests,
  getEdges,
  getFileImports,
  getFileTree,
  getImpact,
  getImplementations,
  getIndexStatus,
  indexProject,
  readSourceSlice,
  searchSymbols,
} from "../graph/index.js";

export { type IMemoryService };

/**
 * Zod schema for symbol / entity objects.
 */
export const SymbolSchema = z
  .object({
    name: z.string().trim().nullish(),
    filePath: z.string().trim().nullish(),
    file_path: z.string().trim().nullish(),
    identifier: z.string().trim().nullish(),
    type: z
      .enum(["file", "function", "class", "interface", "module"])
      .nullish(),
    entity_type: z
      .enum(["file", "function", "class", "interface", "module"])
      .nullish(),
    id: z.string().trim().nullish(),
  })
  .passthrough()
  .refine(
    (s) => Boolean(s.name || s.identifier || s.filePath || s.file_path),
    {
      message:
        "Symbol must provide at least one of name, identifier, or filePath",
    }
  );

/**
 * Schema for observation category.
 */
export const CategorySchema = z
  .enum(
    VALID_CATEGORIES as unknown as [ObservationCategory, ...ObservationCategory[]]
  )
  .describe(`Allowed observation category: ${VALID_CATEGORIES.join(", ")}`);

/**
 * Zod schema for muninn_save tool arguments.
 */
// Evidence-based input alias (see AGENTS.md Invariants): 2
// "detail: Invalid option" errors for boolean detail across the 27 value-ab
// 0.8.0 runs (bench/value-ab/results-0-8-0).
const DetailSchema = z
  .union([z.enum(["compact", "full"]), z.boolean()])
  .nullish()
  .default("compact")
  .describe(
    "Response shape: compact returns identity, rank and a short excerpt; full returns the whole observation body. Accepts true (full) or false (compact); default compact"
  );

function normalizeDetail(
  detail: string | boolean | null | undefined
): "compact" | "full" {
  if (detail === true) return "full";
  if (detail === false) return "compact";
  return detail === "full" ? "full" : "compact";
}

export const MuninnSaveSchema = z.object({
  category: CategorySchema,
  title: z
    .string()
    .trim()
    .min(1, "Observation title is required and cannot be empty")
    .max(1000, "Observation title cannot exceed 1000 characters")
    .describe("Concise title summarizing the observation"),
  content: z
    .string()
    .trim()
    .min(1, "Observation content is required and cannot be empty")
    .max(1_000_000, "Observation content cannot exceed 1,000,000 characters")
    .describe("Detailed markdown or text content of the observation"),
  topicKey: z
    .string()
    .trim()
    .max(256, "Topic key cannot exceed 256 characters")
    .nullish()
    .describe("Optional clustering key to group related observations (e.g. auth, db)"),
  supersedes: z
    .string()
    .trim()
    .max(256, "Supersedes key cannot exceed 256 characters")
    .nullish()
    .describe(
      "Optional active key this new entry replaces; the old entry stays in history as superseded"
    ),
  supersedes_key: z
    .string()
    .trim()
    .max(256, "Supersedes key cannot exceed 256 characters")
    .nullish()
    .describe("Optional active key this new entry replaces (snake_case)"),
  supersedesTopicKey: z
    .string()
    .trim()
    .max(256, "Supersedes topic key cannot exceed 256 characters")
    .nullish()
    .describe("Backwards-compatible alias of supersedes"),
  supersedes_topic_key: z
    .string()
    .trim()
    .max(256, "Supersedes topic key cannot exceed 256 characters")
    .nullish()
    .describe("Backwards-compatible alias of supersedes (snake_case)"),
  symbols: z
    .array(z.union([z.string().trim().min(1), SymbolSchema]))
    .max(500, "Symbols array cannot exceed 500 items")
    .nullish()
    .describe(
      "Optional symbols linked to this observation: { name, filePath, type } objects, 'file::name' strings, file paths, or bare names that resolve to exactly one indexed symbol"
    ),
  agent: z
    .string()
    .trim()
    .max(200)
    .nullish()
    .describe("Optional agent name that produced the observation (provenance)"),
  sessionId: z.string().trim().max(200).nullish().describe("Optional session id"),
  session_id: z
    .string()
    .trim()
    .max(200)
    .nullish()
    .describe("Optional session id (snake_case)"),
  tags: z
    .array(z.string().trim().min(1).max(100))
    .max(50)
    .nullish()
    .describe("Optional tags"),
  files: z
    .array(z.string().trim().min(1).max(4096))
    .max(200)
    .nullish()
    .describe("Optional file paths the observation refers to"),
  scope: z
    .enum(["project", "global"])
    .nullish()
    .describe(
      "project (default) or global: a global observation is shareable by every project and appears in every brief"
    ),
  importance: z
    .number()
    .int("Importance must be an integer")
    .min(1, "Importance must be between 1 and 5")
    .max(5, "Importance must be between 1 and 5")
    .nullish()
    .describe("Importance from 1 (low) to 5 (high); default 3"),
  expiresAt: z
    .string()
    .trim()
    .min(1, "expiresAt cannot be empty")
    .max(64, "expiresAt cannot exceed 64 characters")
    .nullish()
    .describe("Expiry as an ISO 8601 timestamp or YYYY-MM-DD date"),
  expires_at: z
    .string()
    .trim()
    .min(1, "expiresAt cannot be empty")
    .max(64, "expiresAt cannot exceed 64 characters")
    .nullish()
    .describe("Expiry as an ISO 8601 timestamp or YYYY-MM-DD date (snake_case)"),
});

export type MuninnSaveInput = z.infer<typeof MuninnSaveSchema>;

/**
 * Zod schema for muninn_search tool arguments.
 */
export const MuninnSearchSchema = z.object({
  query: z
    .string()
    .trim()
    .min(1, "Search query is required and cannot be empty")
    .max(2000, "Search query cannot exceed 2000 characters")
    .describe("Full-text search query with BM25 ranking"),
  category: CategorySchema.nullish().describe("Optional category filter"),
  limit: z
    .number()
    .int("Limit must be an integer")
    .positive("Limit must be positive")
    .max(500, "Limit cannot exceed 500")
    .nullish()
    .default(10)
    .describe("Maximum number of results to return (default 10, max 500)"),
  allProjects: z
    .boolean()
    .nullish()
    .describe("Whether to search across all projects (default false)"),
  includeSuperseded: z
    .boolean()
    .nullish()
    .describe("Whether to include superseded observations (default false)"),
  include_superseded: z
    .boolean()
    .nullish()
    .describe("Whether to include superseded observations (default false, snake_case)"),
  includeGlobal: z
    .boolean()
    .nullish()
    .describe("Whether to include cross-project global observations (default false)"),
  include_global: z
    .boolean()
    .nullish()
    .describe("Whether to include cross-project global observations (default false, snake_case)"),
  includeShadowed: z
    .boolean()
    .nullish()
    .describe(
      "Whether to include global observations shadowed by an active project entry with the same key and category (default false); implies includeGlobal"
    ),
  include_shadowed: z
    .boolean()
    .nullish()
    .describe(
      "Whether to include global observations shadowed by an active project entry with the same key and category (default false, snake_case)"
    ),
  includeExpired: z
    .boolean()
    .nullish()
    .describe("Whether to include expired observations (default false)"),
  include_expired: z
    .boolean()
    .nullish()
    .describe("Whether to include expired observations (default false, snake_case)"),
  detail: DetailSchema,
  match: z
    .enum(["smart", "all"])
    .nullish()
    .describe("smart adds prefix and substring fallbacks; all is strict"),
  asOf: z
    .string()
    .trim()
    .min(1, "asOf cannot be empty")
    .max(64, "asOf cannot exceed 64 characters")
    .nullish()
    .describe(
      "Reconstruct active memory as of this YYYY-MM-DD or ISO 8601 timestamp"
    ),
  as_of: z
    .string()
    .trim()
    .min(1, "asOf cannot be empty")
    .max(64, "asOf cannot exceed 64 characters")
    .nullish()
    .describe("Reconstruct active memory as of a date (snake_case)"),
  recencyHalfLifeDays: z
    .number()
    .positive("recencyHalfLifeDays must be positive")
    .nullish()
    .describe("Recency half-life in days for ranking (default 90)"),
  recency_half_life_days: z
    .number()
    .positive("recencyHalfLifeDays must be positive")
    .nullish()
    .describe("Recency half-life in days for ranking (snake_case)"),
  explain: z
    .boolean()
    .nullish()
    .describe("Include bm25, keyBoost, recencyFactor and importanceBoost per result"),
  importanceWeight: z
    .number()
    .min(0, "importanceWeight must be non-negative")
    .nullish()
    .describe("Importance boost weight (default 0.15)"),
  importance_weight: z
    .number()
    .min(0, "importanceWeight must be non-negative")
    .nullish()
    .describe("Importance boost weight (default 0.15, snake_case)"),
  maxTokens: z
    .number()
    .int("maxTokens must be an integer")
    .positive("maxTokens must be positive")
    .nullish()
    .describe("Cap returned evidence to this many estimated tokens (chars/4)"),
  max_tokens: z
    .number()
    .int("maxTokens must be an integer")
    .positive("maxTokens must be positive")
    .nullish()
    .describe("Cap returned evidence to this many estimated tokens (snake_case)"),
});

export type MuninnSearchInput = z.infer<typeof MuninnSearchSchema>;

/**
 * Zod schema for muninn_context tool arguments.
 */
export const MuninnContextSchema = z.object({
  limit: z
    .number()
    .int("Limit must be an integer")
    .positive("Limit must be positive")
    .max(500, "Limit cannot exceed 500")
    .nullish()
    .default(20)
    .describe("Maximum number of recent observations to return (default 20, max 500)"),
  category: CategorySchema.nullish().describe("Optional category filter"),
  topicKey: z
    .string()
    .trim()
    .max(256, "Topic key cannot exceed 256 characters")
    .nullish()
    .describe("Optional topic key filter"),
  allProjects: z
    .boolean()
    .nullish()
    .describe("Whether to query across all projects (default false)"),
  includeSuperseded: z
    .boolean()
    .nullish()
    .describe("Whether to include superseded observations (default false)"),
  include_superseded: z
    .boolean()
    .nullish()
    .describe("Whether to include superseded observations (default false, snake_case)"),
  includeGlobal: z
    .boolean()
    .nullish()
    .describe("Whether to include cross-project global observations (default false)"),
  include_global: z
    .boolean()
    .nullish()
    .describe("Whether to include cross-project global observations (default false, snake_case)"),
  includeShadowed: z
    .boolean()
    .nullish()
    .describe(
      "Whether to include global observations shadowed by an active project entry with the same key and category (default false); implies includeGlobal"
    ),
  include_shadowed: z
    .boolean()
    .nullish()
    .describe(
      "Whether to include global observations shadowed by an active project entry with the same key and category (default false, snake_case)"
    ),
  includeExpired: z
    .boolean()
    .nullish()
    .describe("Whether to include expired observations (default false)"),
  include_expired: z
    .boolean()
    .nullish()
    .describe("Whether to include expired observations (default false, snake_case)"),
  detail: DetailSchema,
});

export type MuninnContextInput = z.infer<typeof MuninnContextSchema>;

/**
 * Zod schema for muninn_diff tool arguments.
 */
export const MuninnDiffSchema = z.object({
  key: z
    .string()
    .trim()
    .min(1, "Topic key is required and cannot be empty")
    .max(256, "Topic key cannot exceed 256 characters")
    .describe("Topic key whose version chain is diffed"),
  from: z
    .string()
    .trim()
    .min(1)
    .max(512)
    .nullish()
    .describe("Source version (vN, full id or unique id prefix)"),
  to: z
    .string()
    .trim()
    .min(1)
    .max(512)
    .nullish()
    .describe("Destination version (vN, full id or unique id prefix)"),
  category: CategorySchema.nullish().describe(
    "Optional category when the key exists in more than one"
  ),
  scope: z
    .enum(["project", "global"])
    .nullish()
    .describe("project (default) or global"),
});

export type MuninnDiffInput = z.infer<typeof MuninnDiffSchema>;

/**
 * Zod schema for muninn_link_symbol tool arguments.
 */
export const MuninnLinkSymbolSchema = z.object({
  observationId: z
    .string()
    .trim()
    .min(1, "observationId is required and cannot be empty")
    .describe("ID of the observation to link the symbol to"),
  symbol: z
    .union([z.string().trim().min(1, "Symbol is required"), SymbolSchema])
    .describe(
      "Symbol as { name, filePath, type }, 'src/app.ts::run', a file path, or a bare name that resolves to exactly one indexed symbol"
    ),
});

export type MuninnLinkSymbolInput = z.infer<typeof MuninnLinkSymbolSchema>;

/**
 * Zod schema for muninn_stats tool arguments.
 */
export const MuninnStatsSchema = z.object({
  allProjects: z
    .boolean()
    .nullish()
    .describe("Whether to report metrics across all projects (default false)"),
});

export type MuninnStatsInput = z.infer<typeof MuninnStatsSchema>;

/**
 * Zod schema for muninn_inspect_symbol tool arguments.
 */
export const MuninnInspectSymbolSchema = z.object({
  symbol: z
    .string()
    .trim()
    .min(1, "Symbol is required and cannot be empty")
    .max(2000, "Symbol cannot exceed 2000 characters")
    .describe("Symbol identifier or name (e.g. 'src/app.ts::run' or 'run')"),
  projectId: z.string().trim().nullish().describe("Optional project ID filter"),
  project_id: z
    .string()
    .trim()
    .nullish()
    .describe("Optional project ID filter (snake_case)"),
});

export type MuninnInspectSymbolInput = z.infer<
  typeof MuninnInspectSymbolSchema
>;

/**
 * A session-brief budget: a numeric character limit, or `"all"` for the
 * complete brief.
 *
 * Validation lives here as well as in the service because an MCP caller only
 * sees the tool error: rejecting 20,001 with "pass \"all\"" is the whole point
 * of the escape hatch, while a truncation marker alone leaves the caller stuck.
 */
const sessionBriefBudgetSchema = z
  .union([z.literal(SESSION_BRIEF_ALL_BUDGET), z.number()])
  .superRefine((value, ctx) => {
    if (value === SESSION_BRIEF_ALL_BUDGET) return;
    if (!Number.isInteger(value) || value <= 0) {
      ctx.addIssue({
        code: "custom",
        message: `budgetChars must be a positive integer or "${SESSION_BRIEF_ALL_BUDGET}"`,
      });
      return;
    }
    if (value > MAX_SESSION_BRIEF_BUDGET) {
      ctx.addIssue({
        code: "custom",
        message:
          `budgetChars cannot exceed ${MAX_SESSION_BRIEF_BUDGET}; ` +
          `pass "${SESSION_BRIEF_ALL_BUDGET}" for the complete brief`,
      });
    }
  });

/** Resolve the budget fields of a bootstrap call into one normalized value. */
function briefBudgetFromInput(input: {
  all?: boolean | null;
  budgetChars?: SessionBriefBudget | null;
  budget_chars?: SessionBriefBudget | null;
}): SessionBriefBudget | undefined {
  if (input.all) return SESSION_BRIEF_ALL_BUDGET;
  return input.budgetChars ?? input.budget_chars ?? undefined;
}

/**
 * Zod schema for muninn_bootstrap tool arguments.
 */
export const MuninnBootstrapSchema = z.object({
  paths: z
    .array(z.string().trim().min(1, "Path cannot be empty").max(4096))
    .max(20, "At most 20 paths may be requested")
    .nullish()
    .describe(
      "Optional file or directory paths, relative to the project root or absolute inside it, used to select indexed symbols"
    ),
  budgetChars: sessionBriefBudgetSchema
    .nullish()
    .describe(
      `Maximum rendered Markdown length: a positive integer up to ${MAX_SESSION_BRIEF_BUDGET}, or "${SESSION_BRIEF_ALL_BUDGET}" for the complete brief (default ${DEFAULT_SESSION_BRIEF_BUDGET})`
    ),
  budget_chars: sessionBriefBudgetSchema
    .nullish()
    .describe(
      `Maximum rendered Markdown length: a positive integer up to ${MAX_SESSION_BRIEF_BUDGET}, or "${SESSION_BRIEF_ALL_BUDGET}" for the complete brief (default ${DEFAULT_SESSION_BRIEF_BUDGET}, snake_case)`
    ),
  all: z
    .boolean()
    .nullish()
    .describe(
      `Render the complete brief: shorthand for budgetChars "${SESSION_BRIEF_ALL_BUDGET}". Lifts the character budget and the per-section row limits`
    ),
  detail: z
    .enum(["summary", "full"])
    .nullish()
    .describe("summary keeps a short gist per item; full renders complete bodies"),
  expandGraph: z
    .boolean()
    .nullish()
    .describe("Whether to include bounded dependency neighbors (default true)"),
  expand_graph: z
    .boolean()
    .nullish()
    .describe("Whether to include bounded dependency neighbors (default true, snake_case)"),
  includeShadowed: z
    .boolean()
    .nullish()
    .describe(
      "Whether to include global preferences shadowed by a project entry, marked as shadowed (default false)"
    ),
  include_shadowed: z
    .boolean()
    .nullish()
    .describe(
      "Whether to include global preferences shadowed by a project entry, marked as shadowed (default false, snake_case)"
    ),
  includeExpired: z
    .boolean()
    .nullish()
    .describe("Whether to include expired observations (default false)"),
  include_expired: z
    .boolean()
    .nullish()
    .describe("Whether to include expired observations (default false, snake_case)"),
  asOf: z
    .string()
    .trim()
    .min(1, "asOf cannot be empty")
    .max(64, "asOf cannot exceed 64 characters")
    .nullish()
    .describe(
      "Reconstruct the brief as of this YYYY-MM-DD or ISO 8601 timestamp"
    ),
  as_of: z
    .string()
    .trim()
    .min(1, "asOf cannot be empty")
    .max(64, "asOf cannot exceed 64 characters")
    .nullish()
    .describe("Reconstruct the brief as of a date (snake_case)"),
});

export type MuninnBootstrapInput = z.infer<typeof MuninnBootstrapSchema>;

/**
 * Zod schema for muninn_kernel tool arguments.
 */
export const MuninnKernelSchema = z.object({
  budget: z
    .number()
    .int("Budget must be an integer")
    .positive("Budget must be a positive integer number of tokens")
    .nullish()
    .default(DEFAULT_KERNEL_BUDGET_TOKENS)
    .describe(
      `Maximum estimated tokens (ceil(chars/4)); default ${DEFAULT_KERNEL_BUDGET_TOKENS}`
    ),
  asOf: z
    .string()
    .trim()
    .min(1, "asOf cannot be empty")
    .max(64, "asOf cannot exceed 64 characters")
    .nullish()
    .describe("Reconstruct active memory as of this YYYY-MM-DD or ISO 8601 timestamp"),
  as_of: z
    .string()
    .trim()
    .min(1, "asOf cannot be empty")
    .max(64, "asOf cannot exceed 64 characters")
    .nullish()
    .describe("Reconstruct active memory as of a date (snake_case)"),
});

export type MuninnKernelInput = z.infer<typeof MuninnKernelSchema>;

/**
 * Zod schema for muninn_handoff tool arguments.
 */
const HandoffNextStepsSchema = z
  .union([
    z.array(z.string().trim().min(1).max(2_000)).max(50),
    z.string().trim().min(1).max(2_000),
  ])
  .transform((value) => (Array.isArray(value) ? value : [value]))
  .nullish();

export const MuninnHandoffSchema = z.object({
  // Evidence-based input alias (see AGENTS.md Invariants): 12
  // "action: Invalid option" errors for action:"save" across the 27 value-ab
  // 0.8.0 runs (8 direct + 4 inside codemode; bench/value-ab/results-0-8-0).
  action: z
    .enum([
      "checkpoint",
      "save",
      "end",
      "status",
      "close",
      "list",
      "history",
      "search",
      "show",
      "get",
    ])
    .nullish()
    .default("checkpoint")
    .describe(
      "checkpoint/save/end save (save is an alias of checkpoint), status reads active, list/history/search/show/get recover the thread, close retires the active one"
    ),
  goal: z
    .string()
    .trim()
    .max(2_000)
    .nullish()
    .describe("What the session was trying to accomplish (required for checkpoint/end)"),
  state: z
    .string()
    .trim()
    .max(50_000)
    .nullish()
    .describe("Where it stopped: done, in progress, broken, and why (required for checkpoint/end)"),
  agent: z.string().trim().max(200).nullish().describe("Agent that wrote the handoff"),
  sessionId: z.string().trim().max(200).nullish().describe("Agent session id"),
  session_id: z
    .string()
    .trim()
    .max(200)
    .nullish()
    .describe("Agent session id (snake_case)"),
  branch: z.string().trim().max(500).nullish().describe("Git branch, when relevant"),
  filesTouched: z
    .array(z.string().trim().min(1).max(4096))
    .max(500)
    .nullish()
    .describe("Files changed or examined during the session"),
  files_touched: z
    .array(z.string().trim().min(1).max(4096))
    .max(500)
    .nullish()
    .describe("Files changed or examined during the session (snake_case)"),
  openQuestions: z
    .array(z.string().trim().min(1).max(2_000))
    .max(50)
    .nullish()
    .describe("Questions the next session must answer"),
  open_questions: z
    .array(z.string().trim().min(1).max(2_000))
    .max(50)
    .nullish()
    .describe("Questions the next session must answer (snake_case)"),
  nextSteps: HandoffNextStepsSchema.describe(
    "Ordered next steps for the next session (array or single string)"
  ),
  next_steps: HandoffNextStepsSchema.describe(
    "Ordered next steps for the next session (snake_case; array or single string)"
  ),
  decisions: z
    .array(z.string().trim().min(1).max(200))
    .max(100)
    .nullish()
    .describe("Observation ids that were decided during the session"),
  blockers: z
    .array(z.string().trim().min(1).max(2_000))
    .max(50)
    .nullish()
    .describe("Concrete blockers"),
  query: z
    .string()
    .trim()
    .max(2_000)
    .nullish()
    .describe("Full-text query for action=search"),
  id: z
    .string()
    .trim()
    .max(200)
    .nullish()
    .describe("Handoff id for action=show"),
  handoffId: z
    .string()
    .trim()
    .max(200)
    .nullish()
    .describe("Handoff id for action=show"),
  handoff_id: z
    .string()
    .trim()
    .max(200)
    .nullish()
    .describe("Handoff id for action=show (snake_case)"),
  limit: z
    .number()
    .int("Limit must be an integer")
    .positive("Limit must be positive")
    .max(200, "Limit cannot exceed 200")
    .nullish()
    .describe("Maximum number of handoffs to return"),
  all: z
    .boolean()
    .nullish()
    .describe("Include active, superseded and closed handoffs"),
  status: z
    .enum(["active", "superseded", "closed", "all"])
    .nullish()
    .describe("Filter handoffs by status"),
  includeSuperseded: z
    .boolean()
    .nullish()
    .describe("Include superseded handoffs in list/search"),
  include_superseded: z
    .boolean()
    .nullish()
    .describe("Include superseded handoffs in list/search (snake_case)"),
  includeClosed: z
    .boolean()
    .nullish()
    .describe("Include closed handoffs in list/search"),
  include_closed: z
    .boolean()
    .nullish()
    .describe("Include closed handoffs in list/search (snake_case)"),
  projectId: z.string().trim().max(200).nullish().describe("Project id filter"),
  project_id: z
    .string()
    .trim()
    .max(200)
    .nullish()
    .describe("Project id filter (snake_case)"),
  allProjects: z
    .boolean()
    .nullish()
    .describe("Search or list handoffs across every project"),
  all_projects: z
    .boolean()
    .nullish()
    .describe("Search or list handoffs across every project (snake_case)"),
});

export type MuninnHandoffInput = z.infer<typeof MuninnHandoffSchema>;

/**
 * Zod schema for muninn_explore tool arguments.
 */
export const MuninnExploreSchema = z.object({
  query: z
    .string()
    .trim()
    .min(1, "Explore query is required")
    .max(2_000)
    .describe("Question, symbol name, file path or area to explore"),
  budget: z
    .number()
    .int()
    .positive()
    .max(20_000)
    .nullish()
    .describe("Maximum Markdown characters to return (default 8000, max 20000)"),
  limit: z
    .number()
    .int()
    .positive()
    .max(20)
    .nullish()
    .describe("Maximum symbols to include (default 6, max 20)"),
});

export type MuninnExploreInput = z.infer<typeof MuninnExploreSchema>;

/**
 * Zod schema for muninn_graph tool arguments.
 */
export const MuninnGraphSchema = z.object({
  relation: z
    .enum([
      "node",
      "callers",
      "callees",
      "impact",
      "implementations",
      "imports",
      "cycles",
      "tests",
      "files",
    ])
    .describe("Graph question to answer"),
  symbol: z
    .string()
    .trim()
    .max(2_000)
    .nullish()
    .describe("Symbol name, qualified name or suffix (for node/callers/callees/impact/..."),
  file: z
    .string()
    .trim()
    .max(4_096)
    .nullish()
    .describe("Project-relative file path (for imports/node/tests)"),
  depth: z
    .number()
    .int()
    .positive()
    .max(3)
    .nullish()
    .describe("Traversal depth for impact (default 2, max 3)"),
  limit: z
    .number()
    .int()
    .positive()
    .max(500)
    .nullish()
    .describe("Maximum results (default 50, max 500)"),
});

export type MuninnGraphInput = z.infer<typeof MuninnGraphSchema>;

/**
 * Zod schema for muninn_code_search tool arguments.
 */
export const MuninnCodeSearchSchema = z.object({
  query: z.string().trim().min(1).max(2_000).describe("Symbol or file query"),
  kind: z
    .string()
    .trim()
    .max(40)
    .nullish()
    .describe("Optional symbol kind filter (function, class, method, ...)"),
  language: z
    .string()
    .trim()
    .max(40)
    .nullish()
    .describe("Optional language filter (typescript, python, go, ...)"),
  limit: z
    .number()
    .int()
    .positive()
    .max(100)
    .nullish()
    .describe("Maximum results (default 20, max 100)"),
});

export type MuninnCodeSearchInput = z.infer<typeof MuninnCodeSearchSchema>;

/**
 * Zod schema for muninn_project tool arguments.
 */
export const MuninnProjectSchema = z.object({
  action: z
    .enum(["status", "use", "list", "index"])
    .nullish()
    .default("status")
    .describe(
      "status resolves the current project, use switches it, list shows the registry, index refreshes the code graph"
    ),
  path: z
    .string()
    .trim()
    .max(4096)
    .nullish()
    .describe("Project path for status/use (absolute, or relative to the cwd)"),
  full: z
    .boolean()
    .nullish()
    .describe("With action=index: rebuild every file instead of only changed ones"),
});

export type MuninnProjectInput = z.infer<typeof MuninnProjectSchema>;

/**
 * Zod schema for muninn_verify_contract tool arguments.
 */
export const MuninnVerifyContractSchema = z.object({
  files: z
    .union([
      z.string().trim().min(1).max(1000),
      z.array(z.string().trim().min(1).max(1000)).max(500),
    ])
    .transform((val) => (Array.isArray(val) ? val : [val]))
    .nullish()
    .describe("Optional array of file paths or single file path to verify contracts for"),
  projectRoot: z
    .string()
    .trim()
    .nullish()
    .describe("Optional project root directory"),
  project_root: z
    .string()
    .trim()
    .nullish()
    .describe("Optional project root directory (snake_case)"),
  configFile: z
    .string()
    .trim()
    .max(4096)
    .nullish()
    .describe(
      "Optional explicit tsconfig path (relative to the project root or absolute inside it)"
    ),
  tsconfig: z
    .string()
    .trim()
    .max(4096)
    .nullish()
    .describe("Alias of configFile"),
  config_file: z
    .string()
    .trim()
    .max(4096)
    .nullish()
    .describe("Alias of configFile (snake_case)"),
});

export type MuninnVerifyContractInput = z.infer<
  typeof MuninnVerifyContractSchema
>;

/**
 * Helper to format Zod validation errors into a human-readable string.
 */
export function formatZodErrors(error: z.ZodError): string {
  if (error.issues && Array.isArray(error.issues) && error.issues.length > 0) {
    return error.issues
      .map((issue) => {
        const path = issue.path.join(".");
        return path ? `${path}: ${issue.message}` : issue.message;
      })
      .join(", ");
  }
  return error.message;
}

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

export const TOOL_REGISTRY: Record<string, ToolDefinition> = {
  muninn_save: {
    name: "muninn_save",
    description:
      "Save an observation (decision, convention, discovery, bugfix, architecture or note); supersede an active key without deleting its history.",
    schema: MuninnSaveSchema,
    handler: (service, input) => service.saveObservation(input),
  },
  muninn_search: {
    name: "muninn_search",
    description:
      "Search memory with prefix and substring fallback; compact by default.",
    schema: MuninnSearchSchema,
    handler: (service, input) => {
      const results = service.search(input);
      if (normalizeDetail(input.detail) === "full") return results;
      return compactSearchResults(results, extractSearchTerms(input.query));
    },
  },
  muninn_context: {
    name: "muninn_context",
    description:
      "Recent observations, optionally by category or topic.",
    schema: MuninnContextSchema,
    handler: (service, input) => {
      const observations = service.getContext(input);
      if (normalizeDetail(input.detail) === "full") return observations;
      return observations.map((observation) =>
        compactObservation(observation, [])
      );
    },
  },
  muninn_link_symbol: {
    name: "muninn_link_symbol",
    description:
      "Link a code symbol to an observation.",
    schema: MuninnLinkSymbolSchema,
    handler: (service, input) =>
      service.linkSymbol(
        input.observationId,
        input.symbol as SymbolInput | string
      ),
  },
  muninn_stats: {
    name: "muninn_stats",
    description:
      "Memory counts: projects, observations, entities, links.",
    schema: MuninnStatsSchema,
    handler: (service, input) =>
      input.allProjects
        ? service.getStats()
        : service.getStats(service.currentProject.id),
  },
  muninn_inspect_symbol: {
    name: "muninn_inspect_symbol",
    description:
      "Inspect one symbol: location, dependencies, neighbors, notes.",
    schema: MuninnInspectSymbolSchema,
    handler: (service, input) => {
      const projectId =
        input.projectId?.trim() || input.project_id?.trim() || undefined;
      const res = service.inspectSymbol(input.symbol, projectId);
      if (!res) {
        return {
          found: false,
          symbol: input.symbol,
          message: `Symbol "${input.symbol}" not found in Muninn entity index`,
        };
      }
      return {
        found: true,
        ...res,
      };
    },
  },
  muninn_bootstrap: {
    name: "muninn_bootstrap",
    description:
      "Session brief: project, handoff, decisions, graph freshness, counts.",
    schema: MuninnBootstrapSchema,
    handler: (service, input) =>
      service.getSessionBrief({
        paths: input.paths ?? undefined,
        budgetChars: briefBudgetFromInput(input),
        expandGraph: input.expandGraph ?? input.expand_graph,
        detail: input.detail ?? undefined,
        includeShadowed: input.includeShadowed ?? input.include_shadowed ?? undefined,
        includeExpired: input.includeExpired ?? input.include_expired ?? undefined,
        asOf: input.asOf ?? input.as_of ?? undefined,
      }).markdown,
  },
  muninn_kernel: {
    name: "muninn_kernel",
    description:
      "Budgeted distilled memory kernel (Markdown) for prompt injection.",
    schema: MuninnKernelSchema,
    handler: (service, input) =>
      service
        .getKernel({
          budget: input.budget ?? DEFAULT_KERNEL_BUDGET_TOKENS,
          asOf: input.asOf ?? input.as_of ?? undefined,
        })
        .markdown,
  },
  muninn_handoff: {
    name: "muninn_handoff",
    description:
      "Save, read, search, list history or close the session handoff.",
    schema: MuninnHandoffSchema,
    handler: (service, input) => {
      const rawAction = input.action ?? "checkpoint";
      const action = rawAction === "save" ? "checkpoint" : rawAction;
      const projectId =
        input.projectId?.trim() || input.project_id?.trim() || undefined;
      const allProjects = input.allProjects ?? input.all_projects ?? undefined;
      const includeSuperseded =
        input.includeSuperseded ?? input.include_superseded;
      const includeClosed = input.includeClosed ?? input.include_closed;
      const explicitStatus = input.status !== undefined && input.status !== null;
      const explicitInclude =
        (includeSuperseded !== undefined && includeSuperseded !== null) ||
        (includeClosed !== undefined && includeClosed !== null);

      if (action === "status") {
        const handoff = service.getActiveHandoff(projectId);
        if (handoff) return { handoff };
        const lastHandoff =
          service.listHandoffs({
            projectId,
            allProjects,
            status: "all",
            limit: 1,
          })[0] ?? null;
        return lastHandoff
          ? { handoff: null, lastHandoff }
          : { handoff: null };
      }
      if (action === "close") {
        return { closed: service.closeHandoff(projectId) };
      }
      if (action === "list" || action === "history") {
        const handoffs = service.listHandoffs({
          projectId,
          allProjects,
          limit: input.limit ?? undefined,
          includeSuperseded:
            action === "history" || (!explicitStatus && !explicitInclude)
              ? true
              : includeSuperseded ?? undefined,
          includeClosed: includeClosed ?? undefined,
          all: input.all ?? undefined,
          status: input.status ?? undefined,
        });
        return { handoffs, results: handoffs, count: handoffs.length };
      }
      if (action === "search") {
        const query = input.query?.trim();
        if (!query) {
          throw new Error("Handoff search query is required for action=search");
        }
        const results = service.searchHandoffs({
          query,
          projectId,
          allProjects,
          limit: input.limit ?? undefined,
          includeSuperseded: includeSuperseded ?? undefined,
          includeClosed: includeClosed ?? undefined,
          all: input.all ?? undefined,
          status: input.status ?? undefined,
        });
        return { query, results, handoffs: results };
      }
      if (action === "show" || action === "get") {
        const id = (
          input.id ??
          input.handoffId ??
          input.handoff_id ??
          ""
        ).trim();
        if (!id) {
          throw new Error("Handoff id is required for action=show");
        }
        return { handoff: service.getHandoff(id) };
      }
      if (!input.goal || !input.goal.trim()) {
        throw new Error("Handoff goal is required for checkpoint/end");
      }
      if (!input.state || !input.state.trim()) {
        throw new Error("Handoff state is required for checkpoint/end");
      }
      return {
        handoff: service.saveHandoff({
          goal: input.goal,
          state: input.state,
          agent: input.agent ?? undefined,
          sessionId: input.sessionId ?? input.session_id ?? undefined,
          branch: input.branch ?? undefined,
          filesTouched: input.filesTouched ?? input.files_touched ?? undefined,
          openQuestions: input.openQuestions ?? input.open_questions ?? undefined,
          nextSteps: input.nextSteps ?? input.next_steps ?? undefined,
          decisions: input.decisions ?? undefined,
          blockers: input.blockers ?? undefined,
        }),
      };
    },
  },
  muninn_project: {
    name: "muninn_project",
    description:
      "Resolve or switch the project; index it; report freshness.",
    schema: MuninnProjectSchema,
    handler: (service, input) => {
      const context = resolveProjectContext({
        explicitRoot: input.path,
      });
      return {
        action: input.action ?? "status",
        project: {
          name: context.name,
          rootPath: context.rootPath,
          uid: context.uid,
          kind: context.kind,
          gitRoot: context.gitRoot,
          gitRemote: context.gitRemote,
          markerPath: context.markerPath,
          source: context.source,
        },
        database: {
          path: memoryDbPath(context.uid),
          exists: fs.existsSync(memoryDbPath(context.uid)),
        },
        observations: (() => {
          try {
            return service.getStats(service.currentProject.id).observations;
          } catch {
            return null;
          }
        })(),
      };
    },
  },
  muninn_explore: {
    name: "muninn_explore",
    description:
      "Understand code in one call: ranked symbols, source, callers, callees.",
    schema: MuninnExploreSchema,
    handler: (service, input) =>
      buildExplore(
        service.db,
        service.currentProject.id,
        service.currentProject.root_path,
        input.query,
        { budget: input.budget ?? undefined, limit: input.limit ?? undefined }
      ),
  },
  muninn_graph: {
    name: "muninn_graph",
    description:
      "Query the code graph: node, callers, callees, impact, cycles, tests.",
    schema: MuninnGraphSchema,
    handler: (service, input) => {
      const db = service.db;
      const projectId = service.currentProject.id;
      const root = service.currentProject.root_path;
      const limit = input.limit ?? undefined;

      if (input.relation === "files") {
        return { relation: "files", files: getFileTree(db, projectId, { limit }) };
      }
      if (input.relation === "cycles") {
        return {
          relation: "cycles",
          cycles: findImportCycles(db, projectId, limit ?? 20),
        };
      }
      if (input.relation === "imports") {
        if (!input.file) throw new Error("file is required for relation=imports");
        return {
          relation: "imports",
          file: input.file,
          imports: getFileImports(db, projectId, input.file),
        };
      }
      if (input.relation === "tests") {
        const files = input.file ? [input.file] : [];
        return {
          relation: "tests",
          tests: getAffectedTests(db, projectId, files, limit ?? 50),
        };
      }

      const lookup = lookupSymbol(db, projectId, input.symbol ?? "");
      if (!lookup.symbol) {
        if (lookup.ambiguous.length > 0) {
          return {
            relation: input.relation,
            found: false,
            ambiguous: true,
            symbol: input.symbol ?? null,
            matches: lookup.ambiguous,
            message: `Symbol "${input.symbol ?? ""}" is ambiguous in the code graph. Qualify it with a file or class.`,
          };
        }
        return {
          relation: input.relation,
          found: false,
          symbol: input.symbol ?? null,
          suggestions: lookup.suggestions,
          message:
            "Symbol not found in the code graph. The index may be empty or stale: call muninn_project with action=index.",
        };
      }
      const symbol = lookup.symbol;
      if (input.relation === "callers" || input.relation === "callees") {
        const edges = getEdges(db, projectId, symbol.id, input.relation === "callers" ? "incoming" : "outgoing", {
          kinds: ["calls", "references", "extends", "implements"],
          limit,
        });
        return { relation: input.relation, symbol, edges };
      }
      if (input.relation === "impact") {
        return {
          relation: "impact",
          symbol,
          depth: input.depth ?? 2,
          affected: getImpact(db, projectId, symbol.id, { depth: input.depth, limit }),
        };
      }
      if (input.relation === "implementations") {
        return {
          relation: "implementations",
          symbol,
          implementations: getImplementations(db, projectId, symbol.id, { limit }),
        };
      }
      return {
        relation: "node",
        symbol,
        source: readSourceSlice(root, symbol.file_path, symbol.start_line, symbol.end_line, {
          maxLines: 120,
        }),
        callers: getEdges(db, projectId, symbol.id, "incoming", {
          kinds: ["calls", "references"],
          limit: limit ?? 20,
        }),
        callees: getEdges(db, projectId, symbol.id, "outgoing", {
          kinds: ["calls", "references"],
          limit: limit ?? 20,
        }),
        tests: getAffectedTests(db, projectId, [symbol.file_path], 20),
      };
    },
  },
  muninn_code_search: {
    name: "muninn_code_search",
    description:
      "Find symbols or files by name, with stemming and subwords.",
    schema: MuninnCodeSearchSchema,
    handler: (service, input) => ({
      symbols: searchSymbols(service.db, service.currentProject.id, input.query, {
        kind: input.kind ?? undefined,
        language: input.language ?? undefined,
        limit: input.limit ?? undefined,
      }),
    }),
  },
  muninn_verify_contract: {
    name: "muninn_verify_contract",
    description:
      "Type-check project files; return diagnostics with snippets.",
    schema: MuninnVerifyContractSchema,
    handler: (service, input) => {
      const baseDir = path.resolve(
        service.currentProject?.root_path ?? process.cwd()
      );
      const rawRoot =
        input.projectRoot?.trim() || input.project_root?.trim() || undefined;
      let targetRoot = baseDir;
      if (rawRoot) {
        const resolved = path.resolve(baseDir, rawRoot);
        const rel = path.relative(baseDir, resolved);
        if (rel.startsWith("..") || path.isAbsolute(rel)) {
          throw new Error(
            `Access denied: projectRoot "${rawRoot}" is outside permitted project root "${baseDir}"`
          );
        }
        targetRoot = resolved;
      }
      try {
        return verifyTypeScriptContracts(targetRoot, input.files ?? undefined, {
          configFile: input.configFile ?? input.tsconfig ?? null,
        });
      } catch (error) {
        if (
          error instanceof Error &&
          error.message.startsWith(TYPESCRIPT_REQUIRED_MESSAGE)
        ) {
          return {
            valid: false,
            errorsCount: 1,
            diagnostics: [
              {
                filePath: "tsconfig.json",
                line: 1,
                character: 1,
                code: "ENV",
                category: "error" as const,
                message: error.message,
                environment: true,
              },
            ],
            summary: { ENV: 1 },
            truncated: false,
          };
        }
        throw error;
      }
    },
  },
  muninn_diff: {
    name: "muninn_diff",
    description:
      "Read-only unified diff between two versions of a topic key.",
    schema: MuninnDiffSchema,
    handler: (service, input) =>
      service.diffObservation(input.key, {
        from: input.from ?? undefined,
        to: input.to ?? undefined,
        category: input.category ?? undefined,
        scope: input.scope ?? undefined,
      }),
  },
};

/**
 * Metadata definition for all Muninn MCP tools.
 */
export const MUNINN_TOOLS: Tool[] = Object.values(TOOL_REGISTRY).map(
  (tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: compactToolSchema(
      z.toJSONSchema(tool.schema, {
        unrepresentable: "any",
        io: "input",
      }) as Record<string, unknown>,
      tool.name
    ) as Tool["inputSchema"],
  })
);

export const TOOL_NAMES = [
  "muninn_save",
  "muninn_search",
  "muninn_context",
  "muninn_link_symbol",
  "muninn_stats",
  "muninn_inspect_symbol",
  "muninn_verify_contract",
  "muninn_bootstrap",
  "muninn_kernel",
  "muninn_handoff",
  "muninn_project",
  "muninn_explore",
  "muninn_graph",
  "muninn_code_search",
  "muninn_diff",
] as const;

export type ToolName = (typeof TOOL_NAMES)[number];

const PROTOTYPE_POLLUTION_KEYS = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

/**
 * Normalizes input arguments (handling snake_case fallbacks and null/undefined values),
 * hardened against prototype pollution by skipping __proto__, constructor, and prototype keys.
 */
/**
 * Argument keys whose values some MCP clients serialize as strings. Coercing them
 * before Zod validation keeps tool calls working across agents instead of
 * failing with "expected number, received string".
 */
const NUMERIC_ARG_KEYS = new Set([
  "limit",
  "budget",
  "budgetChars",
  "budget_chars",
  "depth",
  "maxFiles",
  "timeoutMs",
  "toolCallTimeoutMs",
  "recencyHalfLifeDays",
  "recency_half_life_days",
  "importance",
  "importanceWeight",
  "importance_weight",
  "maxTokens",
  "max_tokens",
]);

const BOOLEAN_ARG_KEYS = new Set([
  "all",
  "allProjects",
  "all_projects",
  "includeSuperseded",
  "include_superseded",
  "includeClosed",
  "include_closed",
  "includeExpired",
  "include_expired",
  "includeGlobal",
  "include_global",
  "includeShadowed",
  "include_shadowed",
  "expandGraph",
  "expand_graph",
  "full",
  "force",
  "close",
  "closed",
  "explain",
]);

function coerceArgumentValue(key: string, value: unknown): unknown {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (NUMERIC_ARG_KEYS.has(key)) {
      // "all" is a valid budget-value sentinel, not a number.
      if (
        (key === "budgetChars" ||
          key === "budget_chars" ||
          key === "budget") &&
        trimmed.toLowerCase() === SESSION_BRIEF_ALL_BUDGET
      ) {
        return SESSION_BRIEF_ALL_BUDGET;
      }
      if (/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(trimmed)) {
        return Number(trimmed);
      }
      return value;
    }
    if (BOOLEAN_ARG_KEYS.has(key)) {
      if (trimmed === "true") return true;
      if (trimmed === "false") return false;
      return value;
    }
    return value;
  }
  if (typeof value === "number" && BOOLEAN_ARG_KEYS.has(key)) {
    if (value === 0) return false;
    if (value === 1) return true;
  }
  return value;
}

export function normalizeArgs(
  args: Record<string, unknown> | undefined
): Record<string, unknown> {
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    return {};
  }
  const normalized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) {
    if (PROTOTYPE_POLLUTION_KEYS.has(key)) {
      continue;
    }
    if (value !== null && value !== undefined) {
      normalized[key] = value;
    }
  }
  if (normalized.topic_key !== undefined && normalized.topicKey === undefined) {
    normalized.topicKey = normalized.topic_key;
  }
  if (
    normalized.observation_id !== undefined &&
    normalized.observationId === undefined
  ) {
    normalized.observationId = normalized.observation_id;
  }
  if (
    normalized.all_projects !== undefined &&
    normalized.allProjects === undefined
  ) {
    normalized.allProjects = normalized.all_projects;
  }
  if (
    normalized.project_id !== undefined &&
    normalized.projectId === undefined
  ) {
    normalized.projectId = normalized.project_id;
  }
  if (
    normalized.project_root !== undefined &&
    normalized.projectRoot === undefined
  ) {
    normalized.projectRoot = normalized.project_root;
  }
  if (normalized.as_of !== undefined && normalized.asOf === undefined) {
    normalized.asOf = normalized.as_of;
  }
  if (
    normalized.expires_at !== undefined &&
    normalized.expiresAt === undefined
  ) {
    normalized.expiresAt = normalized.expires_at;
  }
  if (
    normalized.recency_half_life_days !== undefined &&
    normalized.recencyHalfLifeDays === undefined
  ) {
    normalized.recencyHalfLifeDays = normalized.recency_half_life_days;
  }
  if (
    normalized.importance_weight !== undefined &&
    normalized.importanceWeight === undefined
  ) {
    normalized.importanceWeight = normalized.importance_weight;
  }
  if (
    normalized.max_tokens !== undefined &&
    normalized.maxTokens === undefined
  ) {
    normalized.maxTokens = normalized.max_tokens;
  }
  if (
    normalized.tsconfig !== undefined &&
    normalized.configFile === undefined
  ) {
    normalized.configFile = normalized.tsconfig;
  }
  if (
    normalized.config_file !== undefined &&
    normalized.configFile === undefined
  ) {
    normalized.configFile = normalized.config_file;
  }
  if (
    normalized.supersedes_key !== undefined &&
    normalized.supersedes === undefined
  ) {
    normalized.supersedes = normalized.supersedes_key;
  }
  if (
    normalized.supersedes_topic_key !== undefined &&
    normalized.supersedesTopicKey === undefined
  ) {
    normalized.supersedesTopicKey = normalized.supersedes_topic_key;
  }
  if (
    normalized.include_superseded !== undefined &&
    normalized.includeSuperseded === undefined
  ) {
    normalized.includeSuperseded = normalized.include_superseded;
  }
  if (
    normalized.include_shadowed !== undefined &&
    normalized.includeShadowed === undefined
  ) {
    normalized.includeShadowed = normalized.include_shadowed;
  }
  if (
    normalized.include_expired !== undefined &&
    normalized.includeExpired === undefined
  ) {
    normalized.includeExpired = normalized.include_expired;
  }
  if (
    normalized.include_closed !== undefined &&
    normalized.includeClosed === undefined
  ) {
    normalized.includeClosed = normalized.include_closed;
  }
  if (
    normalized.handoff_id !== undefined &&
    normalized.handoffId === undefined
  ) {
    normalized.handoffId = normalized.handoff_id;
  }
  if (normalized.file !== undefined && normalized.files === undefined) {
    normalized.files = normalized.file;
  }
  if (
    normalized.budget_chars !== undefined &&
    normalized.budgetChars === undefined
  ) {
    normalized.budgetChars = normalized.budget_chars;
  }
  if (
    normalized.expand_graph !== undefined &&
    normalized.expandGraph === undefined
  ) {
    normalized.expandGraph = normalized.expand_graph;
  }
  for (const key of Object.keys(normalized)) {
    normalized[key] = coerceArgumentValue(key, normalized[key]);
  }
  return normalized;
}

/**
 * Type guard to check if an object satisfies the IMemoryService interface.
 */
export function isMemoryService(obj: unknown): obj is IMemoryService {
  return (
    typeof obj === "object" &&
    obj !== null &&
    "saveObservation" in obj &&
    typeof (obj as IMemoryService).saveObservation === "function" &&
    "search" in obj &&
    typeof (obj as IMemoryService).search === "function"
  );
}

export type MuninnServer = Server & {
  service: IMemoryService;
  memoryService: IMemoryService;
  getService(): IMemoryService;
  closeService(force?: boolean): void;
};

export interface McpServerHandle {
  server: MuninnServer;
  transport: BoundedStdioServerTransport;
  readonly service: IMemoryService;
  closeService(force?: boolean): void;
}

/**
 * Deadline for a single JSON-RPC write (AC-30.3 / ADR-30.3). The SDK transport
 * resolves `send()` on `'drain'`, which a *broken* stdout pipe never emits, so
 * an unbounded write would hang the pending request forever.
 */
export const MCP_WRITE_TIMEOUT_MS = 5000;

export interface BoundedStdioTransportOptions {
  /** Read-buffer ceiling (SDK default: 10 MB). */
  maxBufferSize?: number;
  /** Write deadline before the pending request is rejected; ≤ 0 disables it. */
  writeTimeoutMs?: number;
}

/**
 * `StdioServerTransport` with a *bounded* write path (REQ-30 / AC-30.3).
 *
 * `send()` races the SDK's write against (i) a short deadline and (ii) an error
 * on the output stream (EPIPE / ERR_STREAM_DESTROYED). Either one **rejects**,
 * so a broken parent pipe fails the pending request with a clear error instead
 * of awaiting a `'drain'` that can never arrive. The reader side (`start()`,
 * buffering, framing) is untouched.
 */
export class BoundedStdioServerTransport extends StdioServerTransport {
  private readonly output: Writable;
  private readonly writeTimeoutMs: number;

  constructor(
    stdin: Readable = process.stdin,
    stdout: Writable = process.stdout,
    options: BoundedStdioTransportOptions = {},
  ) {
    super(stdin, stdout, { maxBufferSize: options.maxBufferSize });
    this.output = stdout;
    this.writeTimeoutMs = options.writeTimeoutMs ?? MCP_WRITE_TIMEOUT_MS;
  }

  override send(message: JSONRPCMessage): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;

      const cleanup = () => {
        if (timer) {
          clearTimeout(timer);
          timer = undefined;
        }
        this.output.off("error", onError);
      };
      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };
      const succeed = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      };
      const onError = (err: Error) =>
        fail(
          new Error(
            `MCP stdio write failed (the MCP client pipe is closed): ${sanitizeTerminalText(err.message)}`,
          ),
        );

      // A broken pipe emits 'error' on stdout; without a listener that is an
      // unhandled exception, so the transport listens for its own writes too.
      this.output.on("error", onError);

      if (this.writeTimeoutMs > 0) {
        timer = setTimeout(
          () =>
            fail(
              new Error(
                `MCP stdio write timed out after ${this.writeTimeoutMs}ms (the MCP client stopped reading)`,
              ),
            ),
          this.writeTimeoutMs,
        );
        if (typeof timer.unref === "function") {
          timer.unref();
        }
      }

      try {
        super.send(message).then(succeed, (err: unknown) =>
          fail(err instanceof Error ? err : new Error(String(err))),
        );
      } catch (err) {
        fail(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }
}

/**
 * Instructions sent in the MCP `initialize` response.
 *
 * This is the activation path that does not depend on the agent reading a rules
 * file or choosing to call a tool: every MCP client receives the project name,
 * the root, and the four rules before the first prompt.
 */
/** Tools whose answers come from the derived code graph. */
const GRAPH_TOOLS = new Set([
  "muninn_explore",
  "muninn_graph",
  "muninn_code_search",
  "muninn_inspect_symbol",
]);

/** Do not probe the filesystem more than once per window per project. */
const AUTO_INDEX_MIN_INTERVAL_MS = 10_000;
/** Refuse to auto-index a cold or massively stale graph; the agent is told instead. */
export const AUTO_INDEX_MAX_STALE_FILES = 500;
const autoIndexChecks = new Map<string, number>();

/**
 * Keep the graph fresh without making the agent ask. The MCP server is the only
 * activation path every supported agent shares, so the refresh lives here: a
 * cheap fingerprint probe, a debounce window, a bounded incremental pass, and a
 * hard skip when the index is cold or too far behind.
 */
export async function maybeAutoIndex(
  service: IMemoryService,
  toolName: string,
  options: { now?: number; force?: boolean } = {}
): Promise<"skipped" | "fresh" | "indexed" | "blocked"> {
  if (process.env.MUNINN_AUTO_INDEX === "0") return "skipped";
  if (!GRAPH_TOOLS.has(toolName)) return "skipped";
  const projectId = service.currentProject.id;
  const now = options.now ?? Date.now();
  const last = autoIndexChecks.get(projectId) ?? 0;
  if (!options.force && now - last < AUTO_INDEX_MIN_INTERVAL_MS) return "skipped";
  autoIndexChecks.set(projectId, now);
  try {
    const freshness = checkIndexFreshness(service);
    if (freshness.files === 0) return "skipped";
    if (freshness.fresh) return "fresh";
    if (freshness.staleFiles > AUTO_INDEX_MAX_STALE_FILES) return "blocked";
    await indexProject(service, { mode: "changed" });
    return "indexed";
  } catch {
    return "skipped";
  }
}

export function buildServerInstructions(
  projectRoot?: string,
  sessionAware = false
): string {
  if (sessionAware) {
    return buildServerInstructionsFromRules(
      "Muninn is the persistent memory for this DSH session. The session's working directory is resolved when you call `muninn_bootstrap`."
    );
  }
  try {
    const context = resolveProjectContext({
      explicitRoot: projectRoot ?? process.cwd(),
    });
    return buildServerInstructionsFromRules(
      `Muninn is the persistent memory for the project "${context.name}" at ${context.rootPath}.`,
      [
        "If the working directory is not the project, call `muninn_project` action `use` with the project path first.",
      ]
    );
  } catch {
    return buildFallbackServerInstructions();
  }
}

/**
 * Creates and configures a Model Context Protocol (MCP) server for Muninn memory.
 */
export function createMcpServer(
  serviceOrOptions?: IMemoryService | MemoryServiceOptions
): MuninnServer {
  const injectedService = isMemoryService(serviceOrOptions)
    ? serviceOrOptions
    : undefined;
  const options = injectedService
    ? undefined
    : (serviceOrOptions as MemoryServiceOptions | undefined);

  let serviceInstance: IMemoryService | undefined = injectedService;
  // A desktop agent (or any client whose cwd is not the project) can switch the
  // active project for this server process with muninn_project { action: "use" }.
  let activeProjectRoot: string | undefined;
  // Once an agent pins a project explicitly, session autodetection stops
  // overriding it.
  let sessionPinned = false;
  const autoProjectRoot = (): string | null => {
    if (injectedService || sessionPinned || !sessionAutodetectEnabled()) {
      return null;
    }
    return resolveSessionWorkspace()?.projectRoot ?? null;
  };
  const effectiveOptions = (): MemoryServiceOptions | undefined => {
    if (!activeProjectRoot) return options;
    return { ...(options ?? {}), projectRoot: activeProjectRoot };
  };
  const getService = (): IMemoryService => {
    const autoRoot = autoProjectRoot();
    if (autoRoot && autoRoot !== activeProjectRoot) {
      if (serviceInstance) {
        serviceInstance.close?.(true);
        serviceInstance = undefined;
      }
      activeProjectRoot = autoRoot;
    }
    if (!serviceInstance) {
      serviceInstance = new MemoryService(effectiveOptions());
    }
    return serviceInstance;
  };
  const closeService = (force = true): void => {
    if (serviceInstance) {
      serviceInstance.close?.(force);
    }
  };

  const server = new Server(
    {
      name: "muninn-memory",
      version: "1.0.0",
    },
    {
      capabilities: {
        tools: {},
      },
      instructions: buildServerInstructions(
        options?.projectRoot,
        sessionAutodetectEnabled()
      ),
    }
  );

  // The writable service is lazy for a default server: bootstrap must be able to
  // run without creating or initializing a database. Accessing `service` (or
  // calling any non-bootstrap tool) initializes it exactly as before.
  const mcpServer = server as MuninnServer;
  Object.defineProperty(mcpServer, "service", {
    configurable: true,
    enumerable: true,
    get: getService,
  });
  Object.defineProperty(mcpServer, "memoryService", {
    configurable: true,
    enumerable: true,
    get: getService,
  });
  mcpServer.getService = getService;
  mcpServer.closeService = closeService;

  mcpServer.setRequestHandler(ListToolsRequestSchema, async () => {
    return {
      tools: MUNINN_TOOLS,
    };
  });

  mcpServer.setRequestHandler(CallToolRequestSchema, async (request) => {
    try {
      const { name } = request.params;
      const tool = TOOL_REGISTRY[name];
      if (!tool) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Error: Unknown tool "${name}"`,
            },
          ],
        };
      }

      const rawArgs = request.params.arguments;
      const args = normalizeArgs(rawArgs as Record<string, unknown> | undefined);

      const parsed = tool.schema.safeParse(args);
      if (!parsed.success) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Validation error: ${formatZodErrors(parsed.error)}`,
            },
          ],
        };
      }

      const jsonContent = (value: unknown) => ({
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(value, null, 2),
          },
        ],
      });

      if (name === "muninn_project") {
        const input = parsed.data as MuninnProjectInput;
        const action = input.action ?? "status";
        if (action === "list") {
          return jsonContent({
            projects: readRegistry().projects.map((entry) => ({
              ...entry,
              databasePath: memoryDbPath(entry.uid),
              databaseExists: fs.existsSync(memoryDbPath(entry.uid)),
            })),
          });
        }
        if (action === "index") {
          const indexService = getService();
          const summary = await indexProject(indexService, {
            mode: input.full ? "full" : "changed",
          });
          return jsonContent({
            action: "index",
            summary,
            status: getIndexStatus(indexService),
          });
        }
        const context = resolveProjectContext({
          explicitRoot:
            input.path ??
            activeProjectRoot ??
            options?.projectRoot ??
            process.cwd(),
        });
        if (action === "use") {
          if (injectedService) {
            return {
              isError: true,
              content: [
                {
                  type: "text" as const,
                  text: "Error: cannot switch projects on a server created with an injected service",
                },
              ],
            };
          }
          sessionPinned = true;
          activeProjectRoot = context.rootPath;
          if (serviceInstance) {
            serviceInstance.close?.(true);
            serviceInstance = undefined;
          }
          // Materialise the project (database + row + registry) on an explicit use.
          getService();
        }
        const databasePath = memoryDbPath(context.uid);
        const databaseExists = fs.existsSync(databasePath);
        let observations: number | null = null;
        if (databaseExists) {
          try {
            observations = getService().getStats().observations;
          } catch {
            observations = null;
          }
        }
        const workspace =
          sessionAutodetectEnabled() && !sessionPinned
            ? resolveSessionWorkspace()
            : null;
        return jsonContent({
          action,
          project: {
            name: context.name,
            rootPath: context.rootPath,
            uid: context.uid,
            kind: context.kind,
            gitRoot: context.gitRoot,
            gitRemote: context.gitRemote,
            markerPath: context.markerPath,
            source: context.source,
          },
          session: workspace
            ? {
                cwd: workspace.cwd,
                bound: workspace.projectRoot !== null,
                candidates: workspace.candidates,
                pinned: sessionPinned,
              }
            : null,
          storage: {
            directory: projectStorageDir(context.uid),
            databasePath,
            databaseExists,
            observations,
          },
          graph: databaseExists
            ? (() => {
                try {
                  const indexService = getService();
                  return {
                    ...getIndexStatus(indexService),
                    freshness: checkIndexFreshness(indexService),
                  };
                } catch {
                  return null;
                }
              })()
            : null,
        });
      }

      const isBootstrap = name === "muninn_bootstrap";
      if (isBootstrap && !injectedService) {
        const input = parsed.data as MuninnBootstrapInput;
        const workspace =
          sessionAutodetectEnabled() && !sessionPinned
            ? resolveSessionWorkspace()
            : null;
        const autoRoot = workspace?.projectRoot ?? null;
        if (autoRoot) activeProjectRoot = autoRoot;

        if (workspace && !workspace.projectRoot) {
          return {
            content: [
              {
                type: "text",
                text: renderWorkspaceGuidance(workspace),
              },
            ],
          };
        }

        const brief = readSessionBrief({
          dbPath: options?.dbPath,
          // An explicit `muninn_project { action: "use" }` pins the project, so the
          // brief must follow it instead of the server process's cwd (which is the
          // DSH profile directory, not the session workspace).
          projectRoot: autoRoot ?? activeProjectRoot ?? options?.projectRoot,
          db: options?.db,
          paths: input.paths ?? undefined,
          budgetChars: briefBudgetFromInput(input),
          expandGraph: input.expandGraph ?? input.expand_graph,
          detail: input.detail ?? undefined,
          includeShadowed: input.includeShadowed ?? input.include_shadowed ?? undefined,
          asOf: input.asOf ?? input.as_of ?? undefined,
        });
        return {
          content: [
            {
              type: "text",
              text: brief.markdown,
            },
          ],
        };
      }

      await maybeAutoIndex(getService(), name);
      const result = await tool.handler(getService(), parsed.data);
      return {
        content: [
          {
            type: "text",
            text:
              isBootstrap || name === "muninn_explore" || name === "muninn_kernel"
                ? String(result)
                : JSON.stringify(result, null, 2),
          },
        ],
      };
    } catch (err: unknown) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: `Error: ${err instanceof Error ? err.message : String(err)}`,
          },
        ],
      };
    }
  });

  return mcpServer;
}

/**
 * Starts the Muninn MCP server using the bounded {@link BoundedStdioServerTransport}.
 */
export async function startMcpServer(
  options?: MemoryServiceOptions | IMemoryService,
  transportOptions?: BoundedStdioTransportOptions,
): Promise<McpServerHandle> {
  const server = createMcpServer(options);
  const transport = new BoundedStdioServerTransport(
    process.stdin,
    process.stdout,
    transportOptions,
  );
  await server.connect(transport);

  const handle = { server, transport } as McpServerHandle;
  Object.defineProperty(handle, "service", {
    configurable: true,
    enumerable: true,
    get: () => server.getService(),
  });
  Object.defineProperty(handle, "closeService", {
    configurable: false,
    enumerable: false,
    value: (force = true) => server.closeService(force),
  });
  return handle;
}
