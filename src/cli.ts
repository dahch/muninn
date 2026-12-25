#!/usr/bin/env node
/**
 * `muninn` — command-line surface for the Muninn memory engine.
 *
 * Three commands, one per consumer:
 *
 * - `muninn memory …` — init / search / sync / index the project database.
 * - `muninn mcp run`  — the stdio MCP server an agent runtime registers.
 * - `muninn check …`  — TypeScript execution-contract verification, the same
 *   pass the MCP `muninn_verify_contract` tool performs.
 *
 * The parser and the usage text are deliberately small and dependency-free:
 * this file is the only part of Muninn that has to be stable for other tools to
 * embed it.
 */
import { readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { handleMcpCommand, handleMemoryCommand } from "./commands/memory.js";
import { handleCheckCommand } from "./commands/check.js";
import { handleSetupCommand } from "./commands/setup.js";
import { handleMigrateCommand, handleProjectCommand } from "./commands/project.js";
import { handleEndSessionCommand, handleHandoffCommand } from "./commands/handoff.js";
import {
  handleAutoHandoffCommand,
  printAutoHandoffUsage,
} from "./commands/auto-handoff.js";
import { handleSeedCommand } from "./commands/seed.js";
import { handleGraphCommand, handleIndexCommand } from "./commands/graph.js";
import { handleDoctorCommand } from "./commands/doctor.js";
import { handleRestoreCommand, handleSnapshotCommand } from "./commands/snapshot.js";
import { handleHookCommand } from "./commands/hook.js";
import { handleHooksCommand } from "./commands/hooks.js";
import { handleTimelineCommand } from "./commands/timeline.js";
import { handleTuiCommand } from "./commands/tui.js";

function readPackageVersion(): string {
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    const raw = readFileSync(join(here, "..", "package.json"), "utf8");
    const pkg: unknown = JSON.parse(raw);
    const version = (pkg as { version?: unknown }).version;
    return typeof version === "string" ? version : "unknown";
  } catch {
    return "unknown";
  }
}

export const VERSION = readPackageVersion();

export interface ParsedArgs {
  [key: string]: string | boolean | undefined | string[];
  _command?: string;
  _positional?: string;
  _positionals?: string[];
}

/**
 * Flags that never consume the next argv entry as their value. `--import` is the
 * one that matters in practice: `muninn memory sync --import backup.jsonl` must
 * leave `backup.jsonl` as a positional, not swallow it into the flag.
 */
const BOOLEAN_FLAGS = new Set([
  "-h",
  "--help",
  "-v",
  "--version",
  "--import",
  "--json",
  "--all",
  "--no-marker",
  "--purge",
  "--close",
  "--full",
  "--global",
  "--watch",
  "--no-treesitter",
  "--quiet",
  "--force",
  "--dry-run",
  "--status",
  "--init",
  "--portable",
  "--no-portable",
  "--no-rules",
  "--list",
  "--no-color",
  "--include-superseded",
  "--include-closed",
  "--active",
  "--all-scopes",
  "--explain",
  "--include-expired",
  "--expired",
  "--unknown",
  "--orphans",
  "--project-only",
  "--stats",
  "--auto-handoff",
]);

/**
 * Parses argv into flags plus positionals.
 *
 * The first bare word is `_command`; every later bare word is appended to
 * `_positionals` (and mirrored in `_positional` as the last one), which is what
 * lets `memory search "vector search"` keep a multi-word query intact.
 */
export function parseArgs(argv: string[]): ParsedArgs {
  const out: ParsedArgs = { _positionals: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith("-") && arg !== "-") {
      const eq = arg.indexOf("=");
      let key = arg;
      let value: string | boolean = true;
      if (eq !== -1) {
        key = arg.slice(0, eq);
        value = arg.slice(eq + 1);
      } else if (!BOOLEAN_FLAGS.has(key)) {
        const next = argv[i + 1];
        if (
          next !== undefined &&
          (!next.startsWith("-") || /^-\d+(\.\d+)?$/.test(next))
        ) {
          value = next;
          i++;
        }
      }
      out[key] = value;
    } else if (out._command === undefined) {
      out._command = arg;
    } else {
      out._positional = arg;
      (out._positionals as string[]).push(arg);
    }
  }
  return out;
}

export function usage(): string {
  return `muninn — persistent semantic and symbol memory for coding agents.

Usage:
  muninn memory init [--db <path>] [--project <path>] [--no-marker]
  muninn memory save --category <cat> --title <t> --content <c>
        [--key <k>] [--supersedes <k>] [--scope project|global]
        [--importance <1-5>] [--expires-at <ISO|YYYY-MM-DD> | --ttl <30d|12h|45m>]
        [--symbols a,b|<json>] [--json]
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
  muninn memory handoff [status|list|history|search <q>|show <id>]
        [--goal <t> --state <s>|--close] [--limit <n>] [--active] [--json]
  muninn handoff auto [--transcript <path>] [--dry-run] [--json] [--force]
  muninn timeline [--type observation|handoff|supersession|all]
        [--scope project|global|all] [--order asc|desc] [--limit <n>] [--json]
  muninn tui [--project <path>] [--db <path>] [--no-color]
  muninn tui --script "j,enter,h,q" [--project <path>] [--db <path>]
  muninn seed [--project <path>] [--dry-run] [--json]
  muninn index [--project <path>] [--full] [--watch] [--json] [--max-files <n>] [--no-treesitter]
  muninn graph <relation> <symbol|file> [--depth <n>] [--limit <n>] [--json]
  muninn doctor [--project <path>] [--json]
  muninn snapshot [--project <path>] [--file <path>]
  muninn restore [--project <path>] [--file <path>]
  muninn hook <session-start|session-end|after-edit> [--project <path>] [--budget <n>|all] [--all] [--json]
  muninn hooks <status|install|uninstall> [--home <path>] [--dry-run] [--force]
  muninn end-session [--goal <t>] [--state <s>] [--next "a;b"] [--question "x;y"]
  muninn project resolve [path] [--json]
  muninn project list [--json]
  muninn project register [path]
  muninn project rename <name> [--project <path>]
  muninn project forget <uid|path> [--purge --force]
  muninn migrate [--from <db>] [--scan <dir>] [--dry-run] [--json]
  muninn check [files...] [--project <path>] [--tsconfig <path>]
  muninn mcp run [--db <path>] [--project <path>]
  muninn setup [--list] [--agent <id|all|id,id>] [--project <path>] [--home <path>]
               [--portable|--no-portable] [--no-rules] [--force] [--dry-run] [--status] [--init]

Commands:
  memory   query and manage the persistent codebase memory (init, save, list, diff,
           revert, search, sync, index, brief, kernel, handoff, entity prune)
  timeline derive chronological activity from observations, handoffs and supersessions
  tui      inspect memory, history, timeline and help in an interactive terminal
  seed     bootstrap memory from README, ADRs, manifests and the directory tree
  index    build or refresh the incremental code graph
  graph    query the code graph (search, node, callers, callees, impact, cycles, tests)
  doctor   diagnose the project, memory, code graph and every agent configuration
  snapshot write a portable memory snapshot into <project>/.muninn/memory.jsonl
  restore  merge a snapshot back, idempotently by observation id
  hook     agent-agnostic session-start / session-end / after-edit hooks
  hooks    install or remove Claude Code session hooks (opt-in)
  handoff  auto-generate a session handoff from transcript and Git state
  end-session  close a session with a handoff (branch, changed files, next steps)
  project  resolve and manage portable project identity (resolve, list, register, rename, forget)
  migrate  move legacy .huginn memory into portable per-project storage
  mcp      start the Muninn MCP server for agent memory integration (run)
  check    verify TypeScript execution contracts and pre-emit diagnostics
  setup    list, install, and diagnose Muninn agent and portable MCP configurations

Storage:
  Identity lives in <project>/.muninn/project.json (commit it). Memory lives in
  $MUNINN_HOME/projects/<uid>/memory.db (default ~/.muninn), one file per project,
  whether or not the project is a Git repository. --db overrides it (":memory:"
  is accepted). MUNINN_LEGACY_STORAGE=1 restores the pre-0.3 layout.
`;
}

/**
 * Runs the CLI. Exported (rather than inlined) so tests can drive it with an
 * explicit argv and assert on the routed handler.
 */
export async function main(argv: string[]): Promise<void> {
  const args = parseArgs(argv);
  const command = args._command;

  if (args["--version"] === true || args["-v"] === true || command === "version") {
    console.log(`muninn ${VERSION}`);
    return;
  }

  if (
    command === undefined ||
    command === "help" ||
    command === "--help" ||
    args["--help"] === true ||
    args["-h"] === true
  ) {
    console.log(usage());
    return;
  }

  if (command === "memory") {
    const positionals = (args._positionals as string[] | undefined) ?? [];
    const subcommand =
      typeof positionals[0] === "string"
        ? positionals[0]
        : typeof args._positional === "string"
          ? args._positional
          : undefined;
    await handleMemoryCommand(
      subcommand,
      args as Record<string, string | boolean | undefined>,
      positionals.slice(1),
    );
    return;
  }

  if (command === "timeline") {
    await handleTimelineCommand(
      args as Record<string, string | boolean | undefined>
    );
    return;
  }

  if (command === "tui") {
    await handleTuiCommand(
      args as Record<string, string | boolean | undefined>
    );
    return;
  }

  if (command === "mcp") {
    const positionals = (args._positionals as string[] | undefined) ?? [];
    const subcommand =
      typeof positionals[0] === "string"
        ? positionals[0]
        : typeof args._positional === "string"
          ? args._positional
          : undefined;
    await handleMcpCommand(subcommand, args as Record<string, string | boolean | undefined>);
    return;
  }

  if (command === "check") {
    const positionals = (args._positionals as string[] | undefined) ?? [];
    const files =
      positionals.length > 0
        ? positionals
        : typeof args._positional === "string" && args._positional !== "check"
          ? [args._positional]
          : [];
    await handleCheckCommand(files, args as Record<string, string | boolean | undefined>);
    return;
  }

  if (command === "setup") {
    await handleSetupCommand(args as Record<string, string | boolean | undefined>);
    return;
  }

  if (command === "project") {
    const positionals = (args._positionals as string[] | undefined) ?? [];
    const subcommand =
      typeof positionals[0] === "string"
        ? positionals[0]
        : typeof args._positional === "string"
          ? args._positional
          : undefined;
    await handleProjectCommand(
      subcommand,
      args as Record<string, string | boolean | undefined>,
      positionals.slice(1),
    );
    return;
  }

  if (command === "migrate") {
    await handleMigrateCommand(args as Record<string, string | boolean | undefined>);
    return;
  }

  if (command === "seed") {
    await handleSeedCommand(args as Record<string, string | boolean | undefined>);
    return;
  }

  if (command === "end-session") {
    await handleEndSessionCommand(args as Record<string, string | boolean | undefined>);
    return;
  }

  if (command === "handoff") {
    const positionals = (args._positionals as string[] | undefined) ?? [];
    const subcommand =
      typeof positionals[0] === "string"
        ? positionals[0]
        : typeof args._positional === "string"
          ? args._positional
          : undefined;
    if (!subcommand || subcommand === "help") {
      printAutoHandoffUsage();
      return;
    }
    if (subcommand.toLowerCase() !== "auto") {
      console.error(`Unknown handoff subcommand: ${subcommand}`);
      printAutoHandoffUsage();
      process.exitCode = 1;
      return;
    }
    await handleAutoHandoffCommand(
      args as Record<string, string | boolean | undefined>
    );
    return;
  }

  if (command === "index") {
    await handleIndexCommand(args as Record<string, string | boolean | undefined>);
    return;
  }

  if (command === "graph") {
    const positionals = (args._positionals as string[] | undefined) ?? [];
    await handleGraphCommand(positionals, args as Record<string, string | boolean | undefined>);
    return;
  }

  if (command === "doctor") {
    await handleDoctorCommand(args as Record<string, string | boolean | undefined>);
    return;
  }

  if (command === "snapshot") {
    await handleSnapshotCommand(args as Record<string, string | boolean | undefined>);
    return;
  }

  if (command === "restore") {
    await handleRestoreCommand(args as Record<string, string | boolean | undefined>);
    return;
  }

  if (command === "hook") {
    const positionals = (args._positionals as string[] | undefined) ?? [];
    const subcommand =
      typeof positionals[0] === "string"
        ? positionals[0]
        : typeof args._positional === "string"
          ? args._positional
          : undefined;
    await handleHookCommand(
      subcommand,
      args as Record<string, string | boolean | undefined>
    );
    return;
  }

  if (command === "hooks") {
    const positionals = (args._positionals as string[] | undefined) ?? [];
    const subcommand =
      typeof positionals[0] === "string"
        ? positionals[0]
        : typeof args._positional === "string"
          ? args._positional
          : undefined;
    await handleHooksCommand(
      subcommand,
      args as Record<string, string | boolean | undefined>
    );
    return;
  }

  console.error(`Unknown command: ${command}`);
  console.log(usage());
  process.exitCode = 1;
}

/**
 * True only when this module is the process entry point — under `node dist/cli.js`,
 * `bun dist/cli.js` or the installed `muninn` bin — and false when a test or a
 * consumer merely imports it.
 */
function isDirectRun(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isDirectRun()) {
  main(process.argv.slice(2)).catch((err: unknown) => {
    console.error(`muninn: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  });
}
