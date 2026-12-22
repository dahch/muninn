/**
 * `muninn hook` — the agent-agnostic hook contract.
 *
 * MCP `initialize.instructions` is the primary activation path, but not every
 * agent exposes instructions or a rules file. Any agent that can run a command at
 * session start/end can use these two hooks without Muninn knowing its format:
 *
 *   muninn hook session-start   -> prints the session brief (read-only)
 *   muninn hook session-end     -> writes the session handoff from git state
 */
import fs from "node:fs";
import path from "node:path";
import chalk from "chalk";
import {
  DEFAULT_SESSION_BRIEF_BUDGET,
  SESSION_BRIEF_ALL_BUDGET,
  SESSION_BRIEF_BUDGET_RULE,
  MemoryService,
  readSessionBrief,
  resolveSessionBriefBudget,
  type SessionBriefBudget,
} from "../service/memory-service.js";
import { indexProject } from "../graph/index.js";
import { memoryDbPath, resolveProjectContext } from "../project/identity.js";
import { checkDocPath } from "../util/path-safety.js";
import { handleEndSessionCommand } from "./handoff.js";
import {
  resolveAutoHandoffRoot,
  runAutoHandoff,
  type RunAutoHandoffOptions,
} from "./auto-handoff.js";

export function printHookUsage(): void {
  console.log(`muninn hook — session hooks for any agent

Usage:
  muninn hook session-start [--project <path>] [--budget <n>|all] [--all] [--json]
  muninn hook session-end [--goal <t>] [--state <s>] [--next "a;b"]
                          [--question "x;y"] [--agent <name>] [--project <path>]
  muninn hook session-end [--project <path>] [--cwd <path>]
  muninn hook after-edit [--project <path>] [--quiet] [--json]

session-start prints the project brief (read-only, no database is created).
session-end reads Claude Code hook JSON from stdin ({session_id, transcript_path,
cwd, hook_event_name}) and writes a heuristic auto handoff from the transcript
and Git state; failures are logged to .muninn/hook.log and never break the
session. --goal/--state/--next write an explicit handoff instead.
after-edit refreshes the code graph incrementally; it is a no-op in a project
that has no Muninn database, so it is safe to wire into any edit hook.

Wire these into your agent's own hook mechanism; no per-agent format is assumed.
`);
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function logForArgs(
  args: Record<string, string | boolean | undefined>,
  message: string
): void {
  try {
    const root = resolveAutoHandoffRoot({
      projectRoot: optionalString(args["--project"]),
      cwd: optionalString(args["--cwd"]) ?? process.cwd(),
    });
    appendHookLog(root, message);
  } catch {
  }
}

function appendHookLog(root: string, message: string): void {
  try {
    const logPath = path.join(root, ".muninn", "hook.log");
    const checked = checkDocPath(logPath, {
      projectPath: root,
      label: "the hook log",
      action: "append",
    });
    if (!checked.ok) return;
    fs.mkdirSync(path.dirname(checked.path), { recursive: true, mode: 0o700 });
    const line = `[${new Date().toISOString()}] ${message
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 2000)}\n`;
    fs.appendFileSync(checked.path, line, { mode: 0o600 });
  } catch {
  }
}

export function readProcessStdin(): Promise<string> {
  const stdin = process.stdin;
  if (!stdin || stdin.isTTY || stdin.destroyed || stdin.readableEnded) {
    return Promise.resolve("");
  }
  return new Promise((resolve) => {
    let data = "";
    let finished = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (): void => {
      if (finished) return;
      finished = true;
      if (timer) clearTimeout(timer);
      stdin.removeListener("data", onData);
      stdin.removeListener("end", finish);
      stdin.removeListener("close", finish);
      stdin.removeListener("error", finish);
      try {
        stdin.pause();
      } catch {
      }
      const maybeUnref = (stdin as { unref?: () => void }).unref;
      if (typeof maybeUnref === "function") {
        try {
          maybeUnref.call(stdin);
        } catch {
        }
      }
      resolve(data);
    };
    const onData = (chunk: string | Buffer): void => {
      data += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    };
    timer = setTimeout(finish, 500);
    stdin.on("data", onData);
    stdin.once("end", finish);
    stdin.once("close", finish);
    stdin.once("error", finish);
    try {
      stdin.resume();
    } catch {
      finish();
    }
  });
}

export async function handleSessionEndHook(
  args: Record<string, string | boolean | undefined>,
  readStdin: () => Promise<string> = readProcessStdin
): Promise<void> {
  const projectArg = optionalString(args["--project"]);
  const cwdArg = optionalString(args["--cwd"]);
  let baseRootOptions: RunAutoHandoffOptions = {
    projectRoot: projectArg,
    cwd: cwdArg ?? process.cwd(),
  };
  try {
    const raw = await readStdin();
    if (raw.trim().length === 0) {
      throw new Error("empty hook JSON on stdin");
    }
    let payload: Record<string, unknown> = {};
    {
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch (err) {
        throw new Error(
          `invalid hook JSON on stdin: ${
            err instanceof Error ? err.message : String(err)
          }`
        );
      }
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        throw new Error("hook JSON on stdin must be an object");
      }
      payload = parsed as Record<string, unknown>;
    }
    const payloadCwd = optionalString(payload.cwd);
    const cwd = payloadCwd ?? cwdArg ?? process.cwd();
    baseRootOptions = { projectRoot: projectArg, cwd };
    const transcriptField = optionalString(payload.transcript_path);
    const transcriptArg = transcriptField ?? optionalString(args["--transcript"]);
    const transcriptPath =
      transcriptArg && !path.isAbsolute(transcriptArg)
        ? path.resolve(cwd, transcriptArg)
        : transcriptArg;

    const result = runAutoHandoff({
      projectRoot: projectArg,
      cwd,
      transcriptPath,
      dryRun: args["--dry-run"] === true,
      force: args["--force"] === true,
      sessionId:
        optionalString(payload.session_id) ?? optionalString(args["--session"]),
    });

    if (result.skipped) {
      console.error(
        `muninn: auto-handoff skipped (${result.reason ?? "active handoff exists"})`
      );
    } else if (result.created) {
      console.error(`muninn: auto-handoff saved (${result.id ?? ""})`);
    } else {
      console.error(`muninn: auto-handoff ${result.reason ?? "not saved"}`);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    try {
      const root = resolveAutoHandoffRoot(baseRootOptions);
      appendHookLog(root, `session-end error: ${message}`);
    } catch {
    }
  } finally {
    process.exitCode = 0;
  }
}

export async function handleHookCommand(
  subcommand: string | undefined,
  args: Record<string, string | boolean | undefined>
): Promise<void> {
  if (!subcommand || args["--help"] || args["-h"] || subcommand === "help") {
    printHookUsage();
    return;
  }

  if (subcommand === "session-start") {
    const projectRoot =
      typeof args["--project"] === "string" ? args["--project"] : undefined;
    const rawBudget =
      typeof args["--budget"] === "string" ? args["--budget"] : undefined;
    // The hook used to clamp silently (Math.min(…, 20_000)) and default to
    // 4,000, so a caller asking for 60,000 received a shorter brief with no
    // indication that the request had been rewritten. Both are gone: the shared
    // resolver either honors the request or explains how to get the whole brief.
    let budgetChars: SessionBriefBudget | undefined;
    if (
      args["--all"] === true ||
      rawBudget?.trim().toLowerCase() === SESSION_BRIEF_ALL_BUDGET
    ) {
      budgetChars = SESSION_BRIEF_ALL_BUDGET;
    } else if (rawBudget !== undefined) {
      try {
        budgetChars = resolveSessionBriefBudget(Number(rawBudget));
      } catch {
        // Flag-level wording, matching the CLI: the shared resolver's message
        // uses the API field name, which is not what a hook user typed.
        console.error(
          chalk.red(`Error: --budget must be ${SESSION_BRIEF_BUDGET_RULE}.`)
        );
        process.exitCode = 1;
        return;
      }
    } else {
      budgetChars = DEFAULT_SESSION_BRIEF_BUDGET;
    }
    const brief = readSessionBrief({ projectRoot, budgetChars });
    if (args["--json"]) {
      console.log(JSON.stringify(brief, null, 2));
      return;
    }
    console.log(brief.markdown);
    return;
  }

  if (subcommand === "session-end") {
    const explicit = [
      "--goal",
      "--state",
      "--next",
      "--question",
      "--blocker",
      "--decision",
    ].some((key) => args[key] !== undefined);
    if (explicit) {
      process.exitCode = 0;
      try {
        await handleEndSessionCommand(args);
        if (process.exitCode === 1) {
          logForArgs(args, "session-end error: explicit handoff failed");
        }
      } catch (err) {
        logForArgs(
          args,
          `session-end error: ${err instanceof Error ? err.message : String(err)}`
        );
      }
      process.exitCode = 0;
      return;
    }
    await handleSessionEndHook(args);
    process.exitCode = 0;
    return;
  }

  if (subcommand === "after-edit") {
    const projectRoot =
      typeof args["--project"] === "string" ? args["--project"] : undefined;
    const context = resolveProjectContext({
      explicitRoot: projectRoot ?? process.cwd(),
    });
    // Never create state from an edit hook: a project without memory stays
    // without memory until the user runs setup.
    if (!fs.existsSync(memoryDbPath(context.uid))) return;
    const service = new MemoryService({ projectRoot: context.rootPath });
    try {
      const summary = await indexProject(service, { mode: "changed" });
      if (args["--json"]) {
        console.log(JSON.stringify(summary, null, 2));
      } else if (!args["--quiet"] && (summary.changedFiles > 0 || summary.removedFiles > 0)) {
        console.log(
          `muninn: indexed ${summary.changedFiles} changed and ${summary.removedFiles} removed file(s) in ${summary.durationMs} ms`
        );
      }
    } finally {
      service.close(true);
    }
    return;
  }

  console.error(chalk.red(`Unknown hook: ${subcommand}`));
  printHookUsage();
  process.exitCode = 1;
}
