import fs from "node:fs";
import path from "node:path";
import chalk from "chalk";
import {
  MemoryService,
  MAX_SESSION_BRIEF_PATHS,
  SESSION_BRIEF_ALL_BUDGET,
  SESSION_BRIEF_BUDGET_RULE,
  readSessionBrief,
  resolveSessionBriefBudget,
  type Entity,
  type SessionBriefBudget,
  type SymbolInput,
} from "../service/memory-service.js";
import { initializeProjectMemory } from "../service/project-init.js";
import { applySearchBudget } from "../service/search-budget.js";
import { handleHandoffCommand } from "./handoff.js";
import { indexFilesIntoMuninn } from "../indexer/ast-indexer.js";
import { sanitizeTerminalText } from "../util/text.js";
import { plural } from "../util/plural.js";
import {
  DEFAULT_KERNEL_BUDGET_TOKENS,
  resolveKernelBudget,
} from "../service/kernel.js";
import {
  resolveExpiresAt,
  resolveObservationImportance,
} from "../service/observation-metadata.js";

const IGNORED_INDEX_DIRS = new Set([
  "node_modules",
  ".git",
  ".harness",
  ".huginn",
  ".muninn",
  "dist",
  "build",
  ".cache",
]);

const SOURCE_FILE_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
]);

export function findSourceFiles(dir: string): string[] {
  const results: string[] = [];
  function walk(current: string) {
    if (!fs.existsSync(current)) return;
    try {
      const entries = fs.readdirSync(current, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isDirectory()) {
          if (!IGNORED_INDEX_DIRS.has(entry.name)) {
            walk(path.join(current, entry.name));
          }
        } else if (entry.isFile()) {
          const ext = path.extname(entry.name).toLowerCase();
          if (SOURCE_FILE_EXTENSIONS.has(ext)) {
            results.push(path.join(current, entry.name));
          }
        }
      }
    } catch {
      // ignore read error
    }
  }
  walk(dir);
  return results;
}

function stringOption(
  args: Record<string, string | boolean | undefined>,
  name: string
): string | undefined {
  return typeof args[name] === "string" ? args[name] : undefined;
}

function rejectBareFlags(
  args: Record<string, string | boolean | undefined>,
  names: string[]
): void {
  for (const name of names) {
    if (args[name] === true) {
      throw new Error(`${name} requires a value`);
    }
  }
}

function splitListOption(value: string | undefined): string[] {
  if (!value) return [];
  return value
    .split(/[;,]\s*/)
    .map((item) => item.trim())
    .filter(Boolean);
}

function parseSymbolsOption(
  value: string | undefined
): Array<SymbolInput | string> | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      throw new Error(
        `--symbols JSON is invalid: ${err instanceof Error ? err.message : String(err)}`
      );
    }
    if (Array.isArray(parsed)) {
      return parsed as Array<SymbolInput | string>;
    }
    if (parsed && typeof parsed === "object") {
      return [parsed as SymbolInput];
    }
    throw new Error("--symbols JSON must be an array or object");
  }
  return splitListOption(trimmed);
}

function parseStoredTags(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) {
      return parsed
        .filter((value): value is string => typeof value === "string")
        .map((value) => value.trim())
        .filter(Boolean);
    }
    if (typeof parsed === "string" && parsed.trim()) {
      return [parsed.trim()];
    }
  } catch {
    // Legacy or hand-written non-JSON tags are ignored.
  }
  return [];
}

function formatObservationProvenance(entry: {
  agent?: string | null;
  tags?: string | null;
}): string | null {
  const parts: string[] = [];
  const agent = typeof entry.agent === "string" ? entry.agent.trim() : "";
  if (agent) parts.push(`${chalk.dim("agent:")} ${agent}`);
  const tags = parseStoredTags(entry.tags);
  if (tags.length > 0) parts.push(`${chalk.dim("tags:")} ${tags.join(", ")}`);
  return parts.length > 0 ? `  ${parts.join("  ")}` : null;
}

function extractRevertReason(raw: string | null | undefined): string | null {
  const prefix = "revert-reason:";
  const tag = parseStoredTags(raw).find((value) => value.startsWith(prefix));
  if (!tag) return null;
  const reason = tag.slice(prefix.length).trim();
  return reason || null;
}

function numericOption(
  value: string | boolean | undefined,
  name: string,
  fallback?: number
): number | undefined {
  if (value === undefined) return fallback;
  if (typeof value !== "string") {
    throw new Error(`${name} requires a positive integer`);
  }
  const parsed = Math.floor(Number(value));
  if (!Number.isFinite(parsed) || parsed < 1) {
    throw new Error(`${name} requires a positive integer`);
  }
  return parsed;
}

function scopeOption(
  value: string | undefined,
  allowAll: boolean
): "project" | "global" | "all" {
  const scope = (value ?? "project").trim().toLowerCase();
  if (scope === "project" || scope === "global") return scope;
  if (allowAll && scope === "all") return "all";
  throw new Error(
    allowAll
      ? "--scope must be project, global or all"
      : "--scope must be project or global"
  );
}

export function printMemoryUsage(): void {
  console.log(`muninn memory — Persistent codebase memory across spec-build cycles

Usage:
  muninn memory init [--db <path>] [--project <path>]
  muninn memory save --category <cat> --title <t> --content <c>
        [--key <k>] [--supersedes <k>] [--scope project|global]
        [--importance <1-5>] [--expires-at <ISO|YYYY-MM-DD> | --ttl <30d|12h|45m>]
        [--symbols a,b|<json>] [--agent <name>] [--session <id>]
        [--tags a,b] [--files a,b] [--json]
  muninn memory get <id> [--json]
  muninn memory prune --expired [--dry-run] [--json]
  muninn memory conflicts [--json]
  muninn memory entity prune [--unknown] [--dry-run] [--json]
  muninn memory entity list [--orphans] [--json]
  muninn memory list [--key <k>] [--category <cat>] [--history <k>]
        [--scope project|global|all] [--limit <n>] [--as-of <date>]
        [--include-expired] [--json]
  muninn memory diff <key> [--from <id|vN>] [--to <id|vN>]
        [--category <cat>] [--scope project|global] [--json]
  muninn memory revert <key> --to <id|vN> [--reason <text>]
        [--category <cat>] [--scope project|global] [--json]
  muninn memory promote <key> [--category <cat>] [--reason <text>] [--json]
  muninn memory search <query> [--category <cat>] [--limit <n>] [--project <path>]
        [--max-tokens <n>] [--global] [--all-scopes] [--include-expired] [--json] [--explain]
        [--as-of <YYYY-MM-DD|ISO>] [--recency-half-life <days>]
        [--importance-weight <n>]
  muninn memory sync [--import] [--file <path>] [--project <path>]
  muninn memory index [files...] [--project <path>] [--db <path>]
  muninn memory brief [--project <path>] [--paths a,b] [--budget <n>|all] [--all] [--all-scopes] [--include-expired] [--full] [--as-of <YYYY-MM-DD|ISO>] [--db <path>]
  muninn memory kernel [--budget <n>] [--project-only] [--stats] [--as-of <YYYY-MM-DD|ISO>] [--json] [--project <path>] [--db <path>]
  muninn memory dedup [--dry-run] [--project <path>] [--db <path>] [--json]
  muninn memory handoff [status|list|history|search <q>|show <id>]
        [--goal <t> --state <s>|--close] [--limit <n>] [--active] [--json]

Subcommands:
  init     Initialize SQLite database and verify schema
  save     Append a memory entry; --supersedes replaces an active key without
           deleting the previous entry from history
  get      Print one observation by id, including importance and expiresAt
  list     List current (active) entries, or one key's full history with --history
  prune    Remove expired observations (--expired, --dry-run, --json)
  conflicts List topic keys with more than one active, non-expired observation
           in the same category
  diff     Unified diff between two versions of a key (default: previous vs latest)
  revert   Append a new active version from an earlier one; --to selects the version
  promote  Copy the active project entry for a key to global scope, superseding
           the active global entry when one exists (project entry stays active)
  search   Search observations with explainable BM25 + topic key + recency +
           importance ranking (--importance-weight <n> multiplies
           (importance-3)/2; default 0.15, so importance 3 is neutral).
           --max-tokens <n> caps returned evidence across results to n estimated
           tokens (chars/4), selecting query-matching chunks first; truncated
           evidence ends with [truncated] and --json returns
           { maxTokens, usedTokens, truncated, results }
  sync     Export observations to disk (.jsonl) or import with --import
  index    Index AST symbols and dependencies into Muninn memory
  brief    Print a bounded read-only session brief (Markdown; --all for the
           complete brief past the 20,000-character ceiling)
  kernel   Print a deterministic token-budgeted memory kernel for prompt
           injection (default 2,000 estimated tokens; --json for the payload)
  handoff  Save, read, search, list history or close the session handoff
  dedup    Mark redundant observations superseded (seeded copies, identical bodies)
  entity   Inspect or prune ghost entities (placeholder file_path outside the graph)

Symbols accept \`{ name, filePath, type }\` objects (JSON on the CLI), \`file::name\`
strings such as \`src/pwa.js::registerPwa\`, or file paths. A bare name is accepted
only when it resolves to exactly one indexed symbol; otherwise the save fails
without writing the observation or its links.

A key is unique among active entries of the same category in a project. Writing a
second active entry with the same key without --supersedes is rejected; use
--history <key> to inspect the chain.
`);
}

export function printMcpUsage(): void {
  console.log(`muninn mcp — Model Context Protocol server for Muninn memory

Usage:
  muninn mcp run [--db <path>] [--project <path>]

Subcommands:
  run     Start the stdio MCP server for agent memory integration
`);
}

export async function handleMemoryCommand(
  subcommand: string | undefined,
  args: Record<string, string | boolean | undefined>,
  positionals?: string[]
): Promise<void> {
  const dbPath = typeof args["--db"] === "string" ? args["--db"] : undefined;
  const projectRoot =
    typeof args["--project"] === "string"
      ? args["--project"]
      : typeof args["--root"] === "string"
        ? args["--root"]
        : undefined;

  if (
    !subcommand ||
    args["--help"] ||
    args["-h"] ||
    subcommand === "help" ||
    subcommand === "--help" ||
    subcommand === "-h"
  ) {
    printMemoryUsage();
    return;
  }

  if (subcommand === "entity" || subcommand === "entities") {
    const action =
      positionals?.[0] ??
      (typeof args._positional === "string" &&
      args._positional !== subcommand
        ? args._positional
        : undefined);
    const normalizedAction = action?.trim();
    if (
      !normalizedAction ||
      normalizedAction === "help" ||
      args["--help"] ||
      args["-h"]
    ) {
      printMemoryUsage();
      return;
    }
    if (normalizedAction === "prune") {
      const service = new MemoryService({ dbPath, projectRoot });
      try {
        const report = service.pruneGhostEntities({
          dryRun: Boolean(args["--dry-run"]),
        });
        if (args["--json"]) {
          console.log(JSON.stringify(report, null, 2));
          return;
        }
        if (report.matched === 0) {
          console.log(chalk.green("✔ No ghost entities found."));
          return;
        }
        const linkCount = report.dryRun
          ? report.entities.reduce((sum, entity) => sum + entity.observation_links, 0)
          : report.observationLinksDeleted;
        const dependencyCount = report.dryRun
          ? report.entities.reduce((sum, entity) => sum + entity.dependency_links, 0)
          : report.dependencyLinksDeleted;
        const summary = `${
          report.dryRun ? "Would prune" : "Pruned"
        } ${plural(report.matched, "ghost entity", "ghost entities")} (${plural(
          linkCount,
          "observation link"
        )}, ${plural(dependencyCount, "dependency link")})`;
        console.log(
          report.dryRun ? chalk.yellow(summary) : chalk.green(`✔ ${summary}`)
        );
        for (const entity of report.entities.slice(0, 50)) {
          console.log(
            chalk.dim(
              `  - ${entity.identifier} [${entity.entity_type}] file_path=${entity.file_path ?? "NULL"} id=${entity.id} links=${entity.observation_links}`
            )
          );
        }
        if (report.entities.length > 50) {
          console.log(chalk.dim(`  … ${report.entities.length - 50} more`));
        }
        if (report.dryRun) {
          console.log(chalk.dim("  Dry run: nothing was written."));
        }
      } catch (err: unknown) {
        console.error(
          chalk.red(`Error: ${err instanceof Error ? err.message : String(err)}`)
        );
        process.exitCode = 1;
      } finally {
        service.close?.();
      }
      return;
    }
    if (normalizedAction === "list") {
      const service = new MemoryService({ dbPath, projectRoot });
      try {
        const orphans = Boolean(args["--orphans"] || args["--unknown"]);
        const entries = orphans
          ? service.findGhostEntities()
          : service.db
              .prepare<[string], Entity>(
                `SELECT id, project_id, entity_type, identifier, file_path
                 FROM entities
                 WHERE project_id = ?
                 ORDER BY identifier ASC, id ASC`
              )
              .all(service.currentProject.id);
        if (args["--json"]) {
          console.log(JSON.stringify(entries, null, 2));
          return;
        }
        if (entries.length === 0) {
          console.log(
            orphans ? "No ghost entities found." : "No entities found."
          );
          return;
        }
        console.log(
          chalk.bold(
            `${orphans ? "Ghost entities" : "Entities"} (${entries.length})`
          )
        );
        for (const entry of entries) {
          const links =
            "observation_links" in entry
              ? ` links=${entry.observation_links}`
              : "";
          console.log(
            `  ${entry.identifier} [${entry.entity_type}] file_path=${entry.file_path ?? "NULL"} id=${entry.id}${links}`
          );
        }
      } catch (err: unknown) {
        console.error(
          chalk.red(`Error: ${err instanceof Error ? err.message : String(err)}`)
        );
        process.exitCode = 1;
      } finally {
        service.close?.();
      }
      return;
    }
    console.error(chalk.red(`Unknown entity subcommand: ${normalizedAction}`));
    printMemoryUsage();
    process.exitCode = 1;
    return;
  }

  if (subcommand === "init") {
    const result = initializeProjectMemory({
      dbPath,
      projectRoot,
      noMarker: Boolean(args["--no-marker"]),
    });
    console.log(chalk.green("✔ Muninn memory database initialized"));
    console.log(`  Database: ${result.databasePath}`);
    console.log(`  Project:  ${result.projectName} (${result.projectRoot})`);
    console.log(`  UID:      ${result.uid}`);
    if (result.markerWritten && result.markerPath) {
      console.log(`  Marker:   ${result.markerPath}`);
    }
    console.log(`  Status:   Tables ready`);
    return;
  }

  if (subcommand === "dedup") {
    const service = new MemoryService({ dbPath, projectRoot });
    try {
      const report = service.dedupObservations({
        dryRun: Boolean(args["--dry-run"]),
      });
      if (args["--json"]) {
        console.log(JSON.stringify(report, null, 2));
        return;
      }
      if (report.superseded === 0) {
        console.log(chalk.green("✔ No redundant observations found."));
        return;
      }
      const verb = report.dryRun ? "would supersede" : "superseded";
      console.log(
        chalk.green(
          `✔ ${verb} ${report.superseded} redundant observation(s) in ${report.groups} group(s)`
        )
      );
      for (const entry of report.entries.slice(0, 20)) {
        console.log(
          chalk.dim(
            `  - ${entry.title} (${entry.reason}); kept ${entry.kept}, ${report.dryRun ? "would hide" : "hid"} ${entry.superseded}`
          )
        );
      }
      if (report.entries.length > 20) {
        console.log(chalk.dim(`  … ${report.entries.length - 20} more`));
      }
      if (report.dryRun) {
        console.log(chalk.dim("  Dry run: nothing was written."));
      }
    } finally {
      service.close?.(true);
    }
    return;
  }

  if (subcommand === "save") {
    const service = new MemoryService({ dbPath, projectRoot });
    try {
      rejectBareFlags(args, [
        "--category",
        "--title",
        "--content",
        "--key",
        "--supersedes",
        "--scope",
        "--importance",
        "--expires-at",
        "--ttl",
        "--symbols",
        "--agent",
        "--session",
        "--tags",
        "--files",
      ]);
      const category = stringOption(args, "--category")?.trim();
      const title = stringOption(args, "--title");
      const content = stringOption(args, "--content");
      if (!category) throw new Error("--category is required");
      if (!title || !title.trim()) {
        throw new Error("--title is required and cannot be empty");
      }
      if (!content || !content.trim()) {
        throw new Error("--content is required and cannot be empty");
      }
      const key = stringOption(args, "--key")?.trim() || undefined;
      const supersedes = stringOption(args, "--supersedes")?.trim() || undefined;
      const scope = scopeOption(stringOption(args, "--scope"), false) as
        | "project"
        | "global";
      const rawImportance = stringOption(args, "--importance");
      const importance =
        rawImportance !== undefined
          ? resolveObservationImportance(rawImportance, "--importance")
          : undefined;
      const rawExpiresAt = stringOption(args, "--expires-at");
      const rawTtl = stringOption(args, "--ttl");
      const expiresAt = resolveExpiresAt(
        { expiresAt: rawExpiresAt ?? null, ttl: rawTtl ?? null, now: Date.now() },
        { expiresAt: "--expires-at", ttl: "--ttl" }
      );
      const observation = service.saveObservation({
        category,
        title: title.trim(),
        content,
        topicKey: key ?? null,
        supersedes: supersedes ?? null,
        scope,
        symbols: parseSymbolsOption(stringOption(args, "--symbols")),
        agent: stringOption(args, "--agent"),
        sessionId: stringOption(args, "--session"),
        tags: splitListOption(stringOption(args, "--tags")),
        files: splitListOption(stringOption(args, "--files")),
        importance,
        expiresAt,
      });
      if (args["--json"]) {
        console.log(JSON.stringify(observation, null, 2));
        return;
      }
      console.log(
        chalk.green(
          `✔ Saved [${observation.category}] "${observation.title}" (id: ${observation.id}${observation.topic_key ? `, key: ${observation.topic_key}` : ""})`
        )
      );
      if (observation.supersedes) {
        console.log(chalk.dim(`  Supersedes: ${observation.supersedes}`));
      }
    } catch (err: unknown) {
      console.error(
        chalk.red(`Error: ${err instanceof Error ? err.message : String(err)}`)
      );
      process.exitCode = 1;
    } finally {
      service.close?.();
    }
    return;
  }

  if (subcommand === "diff") {
    const positionalKey =
      positionals?.[0] ??
      (typeof args._positional === "string" && args._positional !== "diff"
        ? args._positional
        : undefined);
    const key = positionalKey?.trim();
    if (!key) {
      console.error(chalk.red("Error: A topic key is required."));
      process.exitCode = 1;
      return;
    }
    const service = new MemoryService({ dbPath, projectRoot });
    try {
      rejectBareFlags(args, [
        "--from",
        "--to",
        "--category",
        "--scope",
      ]);
      const result = service.diffObservation(key, {
        from: stringOption(args, "--from"),
        to: stringOption(args, "--to"),
        category: stringOption(args, "--category"),
        scope: scopeOption(stringOption(args, "--scope"), false) as
          | "project"
          | "global",
      });
      if (args["--json"]) {
        console.log(JSON.stringify(result, null, 2));
        return;
      }
      const destination = service
        .getObservationHistory(result.key, {
          category: result.category,
          scope: result.scope,
        })
        .entries.find((entry) => entry.id === result.to.id);
      const revertReason = extractRevertReason(destination?.tags);
      if (revertReason) {
        console.log(`Revert reason: ${revertReason}`);
      }
      if (!result.titleChanged && !result.contentChanged) {
        console.log(
          `No changes between v${result.from.version} (${result.from.id}) and v${result.to.version} (${result.to.id}) for key "${result.key}" (${result.category}, ${result.scope}).`
        );
        return;
      }
      const summary =
        result.titleChanged && result.contentChanged
          ? "Title and content changed"
          : result.titleChanged
            ? "Only the title changed"
            : "Only the content changed";
      console.log(
        `${summary} for key "${result.key}" (${result.category}, ${result.scope}): v${result.from.version} -> v${result.to.version}`
      );
      console.log(result.diff);
    } catch (err: unknown) {
      console.error(
        chalk.red(`Error: ${err instanceof Error ? err.message : String(err)}`)
      );
      process.exitCode = 1;
    } finally {
      service.close?.();
    }
    return;
  }

  if (subcommand === "revert") {
    const positionalKey =
      positionals?.[0] ??
      (typeof args._positional === "string" && args._positional !== "revert"
        ? args._positional
        : undefined);
    const key = positionalKey?.trim();
    if (!key) {
      console.error(chalk.red("Error: A topic key is required."));
      process.exitCode = 1;
      return;
    }
    const service = new MemoryService({ dbPath, projectRoot });
    try {
      rejectBareFlags(args, ["--to", "--reason", "--category", "--scope"]);
      const to = stringOption(args, "--to")?.trim();
      if (!to) throw new Error("--to <id|vN> is required");
      const result = service.revertObservation(key, {
        to,
        reason: stringOption(args, "--reason"),
        category: stringOption(args, "--category"),
        scope: scopeOption(stringOption(args, "--scope"), false) as
          | "project"
          | "global",
      });
      if (args["--json"]) {
        console.log(JSON.stringify(result, null, 2));
        return;
      }
      if (!result.changed) {
        console.log(result.message);
        return;
      }
      console.log(chalk.green(`✔ ${result.message}`));
      if (result.reason) {
        console.log(chalk.dim(`  Reason: ${result.reason}`));
      }
    } catch (err: unknown) {
      console.error(
        chalk.red(`Error: ${err instanceof Error ? err.message : String(err)}`)
      );
      process.exitCode = 1;
    } finally {
      service.close?.();
    }
    return;
  }

  if (subcommand === "promote") {
    const positionalKey =
      positionals?.[0] ??
      (typeof args._positional === "string" && args._positional !== "promote"
        ? args._positional
        : undefined);
    const key = positionalKey?.trim();
    if (!key) {
      console.error(chalk.red("Error: A topic key is required."));
      process.exitCode = 1;
      return;
    }
    const service = new MemoryService({ dbPath, projectRoot });
    try {
      rejectBareFlags(args, ["--category", "--reason"]);
      const result = service.promoteObservation(key, {
        category: stringOption(args, "--category"),
        reason: stringOption(args, "--reason"),
      });
      if (args["--json"]) {
        console.log(JSON.stringify(result, null, 2));
        return;
      }
      if (!result.changed) {
        console.log(result.message);
        return;
      }
      console.log(chalk.green(`✔ ${result.message}`));
      console.log(
        chalk.dim(`  Source: project:${result.source.id}  Global: ${result.observation?.id ?? "-"}`)
      );
      if (result.reason) {
        console.log(chalk.dim(`  Reason: ${result.reason}`));
      }
    } catch (err: unknown) {
      console.error(
        chalk.red(`Error: ${err instanceof Error ? err.message : String(err)}`)
      );
      process.exitCode = 1;
    } finally {
      service.close?.();
    }
    return;
  }

  if (subcommand === "prune") {
    const service = new MemoryService({ dbPath, projectRoot });
    try {
      if (args["--expired"] !== true) {
        throw new Error("--expired is required (e.g. muninn memory prune --expired)");
      }
      const report = service.pruneExpiredObservations({
        dryRun: Boolean(args["--dry-run"]),
      });
      if (args["--json"]) {
        console.log(JSON.stringify(report, null, 2));
        return;
      }
      if (report.matched === 0) {
        console.log(chalk.green("✔ No expired observations found."));
        return;
      }
      const summary = `${
        report.dryRun ? "Would prune" : "Pruned"
      } ${plural(report.matched, "expired observation")}`;
      console.log(
        report.dryRun ? chalk.yellow(summary) : chalk.green(`✔ ${summary}`)
      );
      for (const observation of report.observations.slice(0, 50)) {
        console.log(
          chalk.dim(
            `  - ${observation.title} [${observation.category}] expires_at=${observation.expires_at} id=${observation.id}`
          )
        );
      }
      if (report.observations.length > 50) {
        console.log(chalk.dim(`  … ${report.observations.length - 50} more`));
      }
      if (report.dryRun) {
        console.log(chalk.dim("  Dry run: nothing was written."));
      }
    } catch (err: unknown) {
      console.error(
        chalk.red(`Error: ${err instanceof Error ? err.message : String(err)}`)
      );
      process.exitCode = 1;
    } finally {
      service.close?.();
    }
    return;
  }

  if (subcommand === "conflicts") {
    const service = new MemoryService({ dbPath, projectRoot });
    try {
      const conflicts = service.findConflicts();
      if (args["--json"]) {
        console.log(JSON.stringify(conflicts, null, 2));
        return;
      }
      if (conflicts.length === 0) {
        console.log(chalk.green("✔ No possible conflicts found."));
        return;
      }
      console.log(
        chalk.yellow(
          `${conflicts.length} possible conflict(s) — no rows were changed:`
        )
      );
      for (const conflict of conflicts) {
        console.log(
          `  - ${conflict.topicKey} [${conflict.category}] (${plural(
            conflict.count,
            "active observation"
          )})`
        );
        console.log(chalk.dim(`    ids: ${conflict.ids.join(", ")}`));
        console.log(chalk.dim(`    ${conflict.summary}`));
      }
    } catch (err: unknown) {
      console.error(
        chalk.red(`Error: ${err instanceof Error ? err.message : String(err)}`)
      );
      process.exitCode = 1;
    } finally {
      service.close?.();
    }
    return;
  }

  if (subcommand === "get") {
    const positionalId =
      positionals?.[0] ??
      (typeof args._positional === "string" && args._positional !== "get"
        ? args._positional
        : undefined);
    const id = (positionalId ?? stringOption(args, "--id"))?.trim();
    if (!id) {
      console.error(chalk.red("Error: An observation id is required."));
      process.exitCode = 1;
      return;
    }
    const service = new MemoryService({ dbPath, projectRoot });
    try {
      rejectBareFlags(args, ["--id"]);
      const observation = service.getObservation(id);
      if (!observation) {
        console.error(chalk.red(`Error: Observation not found: ${id}`));
        process.exitCode = 1;
        return;
      }
      if (args["--json"]) {
        console.log(JSON.stringify(observation, null, 2));
        return;
      }
      console.log(
        `${chalk.cyan(`[${observation.category.toUpperCase()}]`)} ${chalk.bold(observation.title)}`
      );
      console.log(
        `  ${chalk.dim("ID:")} ${observation.id}  ${chalk.dim("importance:")} ${observation.importance ?? 3}  ${chalk.dim("expiresAt:")} ${observation.expiresAt ?? "-"}`
      );
      console.log(observation.content);
    } catch (err: unknown) {
      console.error(
        chalk.red(`Error: ${err instanceof Error ? err.message : String(err)}`)
      );
      process.exitCode = 1;
    } finally {
      service.close?.();
    }
    return;
  }

  if (subcommand === "list") {
    const service = new MemoryService({ dbPath, projectRoot });
    try {
      rejectBareFlags(args, [
        "--history",
        "--key",
        "--category",
        "--scope",
        "--limit",
        "--as-of",
      ]);
      const historyKey = stringOption(args, "--history")?.trim();
      const key = stringOption(args, "--key")?.trim() || undefined;
      const category = stringOption(args, "--category")?.trim() || undefined;
      const scope = scopeOption(stringOption(args, "--scope"), true);
      const limit = numericOption(args["--limit"], "--limit");
      const rawAsOf = stringOption(args, "--as-of");
      const asOf = rawAsOf !== undefined ? rawAsOf.trim() : undefined;

      if (historyKey) {
        const history = service.getObservationHistory(historyKey, {
          category,
          scope,
          asOf,
        });
        if (args["--json"]) {
          console.log(JSON.stringify(history, null, 2));
          return;
        }
        if (history.entries.length === 0) {
          console.log(`No history found for key "${historyKey}".`);
          return;
        }
        console.log(
          chalk.bold(
            `History for key "${historyKey}" (oldest first, ${history.entries.length} entries${asOf ? `, as of ${asOf}` : ""})`
          )
        );
        for (const entry of history.entries) {
          const marker = entry.is_current
            ? chalk.green("(current)")
            : chalk.yellow(`(${entry.status})`);
          console.log(
            `\n${chalk.dim(entry.created_at)} ${marker} ${chalk.cyan(`[${entry.category.toUpperCase()}]`)} ${chalk.bold(entry.title)}`
          );
          console.log(
            `  ${chalk.dim("ID:")} ${entry.id}  ${chalk.dim("scope:")} ${entry.scope ?? "project"}`
          );
          console.log(
            `  ${chalk.dim("supersedes:")} ${entry.supersedes ?? "-"}  ${chalk.dim("superseded_by:")} ${entry.superseded_by ?? "-"}`
          );
          const provenance = formatObservationProvenance(entry);
          if (provenance) {
            console.log(provenance);
          }
          const preview =
            entry.content.length > 150
              ? `${entry.content.slice(0, 147)}...`
              : entry.content;
          console.log(`  ${preview.replace(/\n/g, " ")}`);
        }
        return;
      }

      const entries = service.listObservations({
        key,
        category,
        scope,
        limit,
        asOf,
        includeExpired: args["--include-expired"] === true,
      });
      if (args["--json"]) {
        console.log(JSON.stringify(entries, null, 2));
        return;
      }
      if (entries.length === 0) {
        console.log("No active observations found.");
        return;
      }
      console.log(
        chalk.bold(
          `Active memory (${scope}, ${entries.length} entries${asOf ? `, as of ${asOf}` : ""})`
        )
      );
      for (const entry of entries) {
        const marker = entry.is_current
          ? chalk.green("(current)")
          : chalk.yellow(`(${entry.status})`);
        console.log(
          `\n${marker} ${chalk.cyan(`[${entry.category.toUpperCase()}]`)} ${chalk.bold(entry.title)}`
        );
        console.log(
          `  ${chalk.dim("ID:")} ${entry.id}  ${chalk.dim("scope:")} ${entry.scope ?? "project"}${entry.topic_key ? `  ${chalk.dim("key:")} ${entry.topic_key}` : ""}`
        );
        const preview =
          entry.content.length > 150
            ? `${entry.content.slice(0, 147)}...`
            : entry.content;
        console.log(`  ${preview.replace(/\n/g, " ")}`);
      }
    } catch (err: unknown) {
      console.error(
        chalk.red(`Error: ${err instanceof Error ? err.message : String(err)}`)
      );
      process.exitCode = 1;
    } finally {
      service.close?.();
    }
    return;
  }

  if (subcommand === "search") {
    const queryPositional =
      positionals?.[0] ??
      (typeof args._positional === "string" && args._positional !== "search"
        ? args._positional
        : undefined);
    const query =
      typeof args["--query"] === "string" ? args["--query"] : queryPositional;

    if (!query || query.trim() === "") {
      console.error(chalk.red("Error: Search query is required."));
      process.exitCode = 1;
      return;
    }

    if (args["--as-of"] === true) {
      console.error(chalk.red("Error: --as-of requires a value"));
      process.exitCode = 1;
      return;
    }
    if (args["--recency-half-life"] === true) {
      console.error(chalk.red("Error: --recency-half-life requires a value"));
      process.exitCode = 1;
      return;
    }
    if (args["--importance-weight"] === true) {
      console.error(chalk.red("Error: --importance-weight requires a value"));
      process.exitCode = 1;
      return;
    }
    if (args["--max-tokens"] === true) {
      console.error(
        chalk.red("Error: --max-tokens requires a positive integer")
      );
      process.exitCode = 1;
      return;
    }
    const rawAsOf = stringOption(args, "--as-of");
    const asOf = rawAsOf !== undefined ? rawAsOf.trim() : undefined;
    let recencyHalfLifeDays: number | undefined;
    const rawHalfLife = stringOption(args, "--recency-half-life");
    if (rawHalfLife !== undefined) {
      const parsed = Number(rawHalfLife);
      if (!Number.isFinite(parsed) || parsed <= 0) {
        console.error(
          chalk.red("Error: --recency-half-life requires a positive number of days")
        );
        process.exitCode = 1;
        return;
      }
      recencyHalfLifeDays = parsed;
    }
    let importanceWeight: number | undefined;
    const rawImportanceWeight = stringOption(args, "--importance-weight");
    if (rawImportanceWeight !== undefined) {
      const parsed = Number(rawImportanceWeight.trim());
      if (
        !rawImportanceWeight.trim() ||
        !Number.isFinite(parsed) ||
        parsed < 0
      ) {
        console.error(
          chalk.red(
            "Error: --importance-weight requires a non-negative number (default 0.15; multiplies (importance-3)/2)"
          )
        );
        process.exitCode = 1;
        return;
      }
      importanceWeight = parsed;
    }
    let maxTokens: number | undefined;
    const rawMaxTokens = stringOption(args, "--max-tokens");
    if (rawMaxTokens !== undefined) {
      const trimmed = rawMaxTokens.trim();
      const parsed = Number(trimmed);
      if (
        !trimmed ||
        !Number.isInteger(parsed) ||
        parsed < 1 ||
        !Number.isSafeInteger(parsed)
      ) {
        console.error(
          chalk.red("Error: --max-tokens requires a positive integer")
        );
        process.exitCode = 1;
        return;
      }
      maxTokens = parsed;
    }

    const category =
      typeof args["--category"] === "string" ? args["--category"] : undefined;
    const parsedLimit =
      typeof args["--limit"] === "string"
        ? Math.floor(Number(args["--limit"]))
        : undefined;
    const limit = parsedLimit && parsedLimit > 0 ? parsedLimit : 10;
    const explain = args["--explain"] === true;

    const service = new MemoryService({ dbPath, projectRoot });
    try {
      const allScopes = Boolean(args["--all-scopes"]);
      const rawResults = service.search({
        query: query.trim(),
        category,
        limit,
        includeGlobal: Boolean(args["--global"]) || allScopes,
        includeShadowed: allScopes,
        includeExpired: args["--include-expired"] === true,
        asOf,
        recencyHalfLifeDays,
        importanceWeight,
        explain,
      });
      const bounded =
        maxTokens !== undefined
          ? applySearchBudget(rawResults, {
              query: query.trim(),
              maxTokens,
            })
          : null;
      const results = bounded ? bounded.results : rawResults;

      if (args["--json"]) {
        if (bounded) {
          console.log(
            JSON.stringify(
              {
                maxTokens: bounded.maxTokens,
                usedTokens: bounded.usedTokens,
                truncated: bounded.truncated,
                results: bounded.results,
              },
              null,
              2
            )
          );
        } else {
          console.log(JSON.stringify(results, null, 2));
        }
        return;
      }

      if (results.length === 0) {
        if (bounded && bounded.truncated) {
          console.log(
            `No observations fit within the ${bounded.maxTokens}-token evidence budget for "${query.trim()}".`
          );
        } else {
          console.log(`No observations found matching "${query.trim()}".`);
        }
        return;
      }

      if (asOf) {
        console.log(chalk.dim(`As of: ${asOf}`));
      }
      if (bounded) {
        console.log(
          chalk.dim(
            `Evidence budget: ${bounded.maxTokens} tokens (used ${bounded.usedTokens}${bounded.truncated ? ", truncated" : ""})`
          )
        );
      }
      console.log(
        chalk.bold(
          `Found ${results.length} result(s) for "${query.trim()}" (BM25 ranked):`
        )
      );

      for (const obs of results) {
        const categoryTag = chalk.cyan(`[${obs.category.toUpperCase()}]`);
        const score =
          typeof obs.score === "number" ? obs.score : obs.rank;
        const rankScore = chalk.gray(`(score: ${score.toFixed(3)})`);
        const statusTag = obs.status === "active"
          ? chalk.green("(current)")
          : chalk.yellow(`(${obs.status})`);
        const shadowTag = obs.shadowed
          ? ` ${chalk.magenta("(shadowed by project)")}`
          : "";
        console.log(
          `\n${categoryTag} ${chalk.bold(obs.title)} ${statusTag}${shadowTag} ${rankScore}`
        );

        if (explain) {
          const parts = [
            `bm25: ${(obs.bm25 ?? 0).toFixed(4)}`,
            `keyBoost: ${(obs.keyBoost ?? 0).toFixed(4)}`,
            `recencyFactor: ${(obs.recencyFactor ?? 0).toFixed(4)}`,
            `importanceBoost: ${(obs.importanceBoost ?? 0).toFixed(4)}`,
          ];
          if (obs.entityBoost !== undefined) {
            parts.push(`entityBoost: ${obs.entityBoost.toFixed(4)}`);
          }
          if (obs.truncated !== undefined) {
            parts.push(`truncated: ${obs.truncated}`);
          }
          parts.push(`score: ${score.toFixed(4)}`);
          console.log(`  ${chalk.dim(parts.join("  "))}`);
        }

        if (obs.topic_key) {
          console.log(`  ${chalk.dim("Topic:")} ${obs.topic_key}`);
        }
        if (obs.shadowed && obs.shadowedBy) {
          console.log(`  ${chalk.dim("Shadowed by:")} project:${obs.shadowedBy}`);
        }

        const preview =
          maxTokens !== undefined
            ? obs.content
            : obs.content.length > 150
              ? `${obs.content.slice(0, 147)}...`
              : obs.content;
        console.log(`  ${chalk.white(preview.replace(/\n/g, " "))}`);

        if (obs.entities && obs.entities.length > 0) {
          const symbols = obs.entities.map((e) => e.identifier).join(", ");
          console.log(`  ${chalk.dim("Symbols:")} ${chalk.yellow(symbols)}`);
        }
      }
    } catch (err: unknown) {
      console.error(
        chalk.red(`Error: ${err instanceof Error ? err.message : String(err)}`)
      );
      process.exitCode = 1;
    } finally {
      service.close?.();
    }
    return;
  }

  if (subcommand === "handoff") {
    await handleHandoffCommand(args, positionals);
    return;
  }

  if (subcommand === "sync") {
    const syncPositional =
      positionals?.[0] ??
      (typeof args._positional === "string" && args._positional !== "sync"
        ? args._positional
        : undefined);
    const filePath =
      typeof args["--file"] === "string" ? args["--file"] : syncPositional;

    const isImport = Boolean(args["--import"]);
    const service = new MemoryService({ dbPath, projectRoot });

    try {
      if (isImport) {
        const result = service.importFromDisk(filePath);
        console.log(
          `Imported ${result.imported} memories (skipped ${result.skipped} duplicates) from ${filePath ?? service.memoryExportPath()}.`
        );
      } else {
        const result = service.syncToDisk(filePath);
        console.log(`Synced ${result.count} memories to ${result.path}.`);
      }
    } finally {
      service.close?.();
    }
    return;
  }

  if (subcommand === "brief") {
    const rawPaths =
      typeof args["--paths"] === "string" ? args["--paths"] : undefined;
    const paths =
      rawPaths === undefined
        ? undefined
        : rawPaths
            .split(",")
            .map((p) => p.trim())
            .filter(Boolean);

    if (paths && paths.length > MAX_SESSION_BRIEF_PATHS) {
      console.error(
        chalk.red(
          `Error: At most ${MAX_SESSION_BRIEF_PATHS} paths may be requested.`
        )
      );
      process.exitCode = 1;
      return;
    }

    // One shared resolver: the CLI used to duplicate the ceiling check, so the
    // error text could drift from the service and MCP schema.
    let budgetChars: SessionBriefBudget | undefined;
    const rawBudget =
      typeof args["--budget"] === "string" ? args["--budget"] : undefined;
    if (
      args["--all"] === true ||
      rawBudget?.trim().toLowerCase() === SESSION_BRIEF_ALL_BUDGET
    ) {
      budgetChars = SESSION_BRIEF_ALL_BUDGET;
    } else if (rawBudget !== undefined) {
      try {
        budgetChars = resolveSessionBriefBudget(Number(rawBudget));
      } catch {
        console.error(
          chalk.red(`Error: --budget must be ${SESSION_BRIEF_BUDGET_RULE}.`)
        );
        process.exitCode = 1;
        return;
      }
    }

    if (args["--as-of"] === true) {
      console.error(chalk.red("Error: --as-of requires a value"));
      process.exitCode = 1;
      return;
    }
    const rawBriefAsOf = stringOption(args, "--as-of");
    const asOf = rawBriefAsOf !== undefined ? rawBriefAsOf.trim() : undefined;

    try {
      const brief = readSessionBrief({
        dbPath,
        projectRoot,
        paths,
        budgetChars,
        detail: args["--full"] === true ? "full" : undefined,
        includeShadowed: args["--all-scopes"] === true,
        includeExpired: args["--include-expired"] === true,
        asOf,
      });
      if (args["--json"]) {
        console.log(JSON.stringify(brief, null, 2));
        return;
      }
      console.log(brief.markdown);
    } catch (err: unknown) {
      console.error(
        chalk.red(
          `Error: ${err instanceof Error ? err.message : String(err)}`
        )
      );
      process.exitCode = 1;
    }
    return;
  }

  if (subcommand === "kernel") {
    try {
      rejectBareFlags(args, ["--budget", "--as-of"]);
      const rawBudget = stringOption(args, "--budget");
      let budget = DEFAULT_KERNEL_BUDGET_TOKENS;
      if (rawBudget !== undefined) {
        const trimmed = rawBudget.trim();
        const parsed = Number(trimmed);
        if (!trimmed || !Number.isFinite(parsed)) {
          throw new Error(
            "kernel budget must be a positive integer number of tokens (e.g. --budget 2000)"
          );
        }
        budget = resolveKernelBudget(parsed);
      }
      const rawAsOf = stringOption(args, "--as-of");
      const asOf = rawAsOf !== undefined ? rawAsOf.trim() : undefined;

      const service = new MemoryService({ dbPath, projectRoot });
      try {
        const result = service.getKernel({
          budget,
          projectOnly: args["--project-only"] === true,
          asOf,
        });
        if (args["--json"]) {
          const payload: Record<string, unknown> = {
            budget: result.budget,
            usedTokens: result.usedTokens,
            entries: result.entries,
            truncated: result.truncated,
            omitted: result.omitted,
            omittedExpired: result.omittedExpired,
          };
          if (result.asOf) payload.asOf = result.asOf;
          if (args["--stats"] === true) {
            payload.fullTokens = result.fullTokens;
            payload.savedTokens = result.savedTokens;
          }
          console.log(JSON.stringify(payload, null, 2));
          return;
        }
        console.log(result.markdown);
      } finally {
        service.close?.();
      }
    } catch (err: unknown) {
      console.error(
        chalk.red(`Error: ${err instanceof Error ? err.message : String(err)}`)
      );
      process.exitCode = 1;
    }
    return;
  }

  if (subcommand === "index") {
    const rawFiles =
      positionals && positionals.length > 0
        ? positionals
        : typeof args._positional === "string" && args._positional !== "index"
          ? [args._positional]
          : [];

    const service = new MemoryService({ dbPath, projectRoot });
    try {
      const root = service.currentProject.root_path || process.cwd();
      const targetFiles =
        rawFiles.length > 0 ? rawFiles : findSourceFiles(root);

      const result = indexFilesIntoMuninn(service, targetFiles, {
        projectRoot: root,
      });
      console.log(
        chalk.green(
          `✔ Indexed ${plural(result.indexedFiles, "file")} (${plural(result.indexedSymbols, "symbol")}, ${plural(result.indexedDependencies, "dependency link")}) into Muninn memory.`
        )
      );
    } finally {
      service.close?.();
    }
    return;
  }

  console.error(chalk.red(`Unknown subcommand: ${subcommand}`));
  printMemoryUsage();
  process.exitCode = 1;
}

/**
 * Logs to stderr without ever risking a second crash (ADR-30.3): once the
 * parent pipe is gone, even the diagnostic write can fail with EPIPE.
 */
function logToStderr(line: string): void {
  try {
    process.stderr.write(line.endsWith("\n") ? line : `${line}\n`);
  } catch {
    /* stderr is gone too — the process is exiting anyway */
  }
}

interface StdioGuards {
  /** Removes every listener this branch installed. */
  dispose(): void;
}

/**
 * Installs the stdio guards that keep `muninn mcp run` from crashing or hanging
 * when its parent goes away (REQ-30 / AC-30.3):
 *
 * - an `'error'` handler on `process.stdout` so an EPIPE from a closed parent
 *   pipe is logged and turned into a clean shutdown instead of an unhandled
 *   exception that kills the server mid-response;
 * - a no-op `'error'` handler on `process.stderr` for the same reason (a dead
 *   parent usually breaks both ends);
 * - `'end'`/`'close'` on `process.stdin` — the SDK transport only observes
 *   `'data'`/`'error'`, so without this bridge a parent disconnect is invisible
 *   and the server would keep running forever.
 */
function installStdioGuards(onStdoutFailure: () => void): StdioGuards {
  const onStdoutError = (err: Error) => {
    logToStderr(
      `[muninn] mcp run: stdout write failed (${sanitizeTerminalText(err.message)}); shutting down.`,
    );
    onStdoutFailure();
  };
  const onStderrError = () => {
    /* a broken stderr must never crash the JSON-RPC server */
  };

  process.stdout.on("error", onStdoutError);
  process.stderr.on("error", onStderrError);

  return {
    dispose() {
      process.stdout.off("error", onStdoutError);
      process.stderr.off("error", onStderrError);
    },
  };
}

export async function handleMcpCommand(
  subcommand: string | undefined,
  args: Record<string, string | boolean | undefined>
): Promise<void> {
  const dbPath = typeof args["--db"] === "string" ? args["--db"] : undefined;
  const projectRoot =
    typeof args["--project"] === "string"
      ? args["--project"]
      : typeof args["--root"] === "string"
        ? args["--root"]
        : undefined;

  if (
    !subcommand ||
    args["--help"] ||
    args["-h"] ||
    subcommand === "help" ||
    subcommand === "--help" ||
    subcommand === "-h"
  ) {
    printMcpUsage();
    return;
  }

  if (subcommand === "run") {
    const { startMcpServer } = await import("../mcp/server.js");
    const started = await startMcpServer({
      dbPath,
      projectRoot,
    });
    const { server, transport } = started;
    try {
      // Protocol failures were previously discarded (AC-30.3): surface them on
      // stderr (never stdout — that stream carries JSON-RPC) without aborting.
      if (server) {
        server.onerror = (err: Error) => {
          logToStderr(`[muninn] mcp run: protocol error: ${sanitizeTerminalText(err.message)}`);
        };
      }

      // Keep process alive while stdio transport is connected:
      await new Promise<void>((resolve) => {
        let finished = false;
        const onStdinClosed = () => {
          if ((process.env.MUNINN_DEBUG || process.env.HUGINN_DEBUG)) {
            logToStderr("[muninn] mcp run: stdin closed by the client; shutting down.");
          }
          done();
        };
        const guards = installStdioGuards(() => done());
        const done = () => {
          if (finished) return;
          finished = true;
          process.removeListener("SIGINT", done);
          process.removeListener("SIGTERM", done);
          process.stdin.removeListener("end", onStdinClosed);
          process.stdin.removeListener("close", onStdinClosed);
          guards.dispose();
          resolve();
        };
        if (transport) {
          transport.onclose = () => done();
        } else {
          done();
          return;
        }
        // The parent disappearing is a lifecycle event, not a hang: bridge EOF
        // (and an abruptly closed pipe) to the same shutdown path as onclose.
        process.stdin.on("end", onStdinClosed);
        process.stdin.on("close", onStdinClosed);
        process.on("SIGINT", done);
        process.on("SIGTERM", done);
      });
    } finally {
      if (typeof started.closeService === "function") {
        started.closeService();
      } else {
        // Compatibility with injected test doubles that predate the lazy handle.
        started.service?.close?.();
      }
      await server?.close?.();
    }
    return;
  }

  console.error(chalk.red(`Unknown subcommand: ${subcommand}`));
  printMcpUsage();
  process.exitCode = 1;
}
