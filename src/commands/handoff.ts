/**
 * `muninn memory handoff` and `muninn end-session`.
 *
 * The handoff is the record that makes a new session in a *different* agent cheap:
 * goal, current state, files touched, next steps, open questions and blockers.
 * `end-session` fills the mechanical parts (branch, changed files, last commit)
 * so the session can close with one command even when the agent forgot.
 */
import { spawnSync } from "node:child_process";
import chalk from "chalk";
import { MemoryService, type Handoff } from "../service/memory-service.js";
import { plural } from "../util/plural.js";
import { handleAutoHandoffCommand } from "./auto-handoff.js";

function splitList(value: string | boolean | undefined): string[] {
  if (typeof value !== "string") return [];
  return value
    .split(/[;,]\s*/)
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

function git(root: string, args: string[]): string {
  const result = spawnSync("git", args, { cwd: root, encoding: "utf8" });
  return result.status === 0 ? (result.stdout ?? "").trim() : "";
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

function positiveLimit(
  args: Record<string, string | boolean | undefined>
): number | undefined {
  const raw = args["--limit"];
  if (raw === undefined) return undefined;
  if (typeof raw !== "string") {
    throw new Error("--limit requires a positive integer");
  }
  const parsed = Math.floor(Number(raw));
  if (!Number.isFinite(parsed) || parsed < 1) {
    throw new Error("--limit requires a positive integer");
  }
  return parsed;
}

export function printHandoffUsage(): void {
  console.log(`muninn memory handoff — the "where we left off" record

Usage:
  muninn memory handoff status [--project <path>] [--json]
  muninn memory handoff list [--limit <n>] [--active] [--json]
  muninn memory handoff history [--limit <n>] [--json]
  muninn memory handoff search <query> [--limit <n>] [--active] [--json]
  muninn memory handoff show <id> [--json]
  muninn memory handoff --goal <text> --state <text>
        [--next "a;b"] [--question "x;y"] [--blocker "z"]
        [--files a,b] [--decision <id>] [--agent <name>] [--session <id>]
  muninn memory handoff --close [--project <path>] [--json]
  muninn memory handoff --list|--history|--search <q>|--show <id> [--json]

The active handoff is rendered first in "muninn memory brief", so a new session
in any agent starts from it instead of re-reading the repository. Closed and
superseded handoffs stay in the history and are searched with FTS5.
`);
}

export function printEndSessionUsage(): void {
  console.log(`muninn end-session — close a session with a handoff

Usage:
  muninn end-session [--goal <text>] [--state <text>]
        [--next "a;b"] [--question "x;y"] [--blocker "z"]
        [--agent <name>] [--session <id>] [--project <path>] [--db <path>]

Branch, changed files and the last commit are captured automatically into the
handoff state when --state is not given.
`);
}

function printHandoff(handoff: Handoff, rank?: number): void {
  const statusLabel =
    handoff.status === "active"
      ? chalk.green(`(${handoff.status})`)
      : chalk.yellow(`(${handoff.status})`);
  console.log(
    chalk.bold("Handoff"),
    chalk.dim(handoff.id),
    statusLabel,
    rank !== undefined ? chalk.gray(`rank: ${rank.toFixed(3)}`) : ""
  );
  console.log(`  Goal:  ${handoff.goal}`);
  console.log(`  State: ${handoff.state}`);
  if (handoff.agent) console.log(`  Agent: ${handoff.agent}`);
  if (handoff.tags.length > 0) console.log(`  Tags: ${handoff.tags.join(", ")}`);
  if (handoff.branch) console.log(`  Branch: ${handoff.branch}`);
  if (handoff.superseded_by) {
    console.log(`  Superseded by: ${handoff.superseded_by}`);
  }
  if (handoff.files_touched.length > 0) {
    console.log(`  Files: ${handoff.files_touched.join(", ")}`);
  }
  if (handoff.next_steps.length > 0) {
    console.log("  Next steps:");
    handoff.next_steps.forEach((step, index) => {
      console.log(`    ${index + 1}. ${step}`);
    });
  }
  if (handoff.open_questions.length > 0) {
    console.log("  Open questions:");
    for (const question of handoff.open_questions) console.log(`    - ${question}`);
  }
  if (handoff.blockers.length > 0) {
    console.log("  Blockers:");
    for (const blocker of handoff.blockers) console.log(`    - ${blocker}`);
  }
  console.log(
    chalk.dim(`  Created: ${handoff.created_at} · Updated: ${handoff.updated_at}`)
  );
}

export async function handleHandoffCommand(
  args: Record<string, string | boolean | undefined>,
  positionals: string[] = []
): Promise<void> {
  if (args["--help"] || args["-h"]) {
    printHandoffUsage();
    return;
  }
  if (positionals[0]?.toLowerCase() === "auto") {
    await handleAutoHandoffCommand(args);
    return;
  }
  const dbPath = typeof args["--db"] === "string" ? args["--db"] : undefined;
  const projectRoot =
    typeof args["--project"] === "string" ? args["--project"] : undefined;
  const service = new MemoryService({ dbPath, projectRoot });
  try {
    const [rawAction, ...rest] = positionals;
    const action = rawAction?.toLowerCase();

    const searchQuery =
      stringOption(args, "--query") ?? stringOption(args, "--search");
    const searchRequested =
      args["--query"] !== undefined ||
      args["--search"] !== undefined ||
      action === "search";
    const isSearch = searchRequested;
    const showOption = stringOption(args, "--show");
    const isShow =
      action === "show" ||
      action === "get" ||
      args["--show"] === true ||
      showOption !== undefined ||
      stringOption(args, "--id") !== undefined ||
      stringOption(args, "--handoff") !== undefined;
    const isList =
      action === "list" ||
      action === "history" ||
      args["--list"] === true ||
      args["--history"] === true;
    const isStatus = action === "status" || args["--status"] === true;
    const isClose = action === "close" || args["--close"] === true;

    if (isSearch) {
      rejectBareFlags(args, ["--query", "--search", "--limit"]);
      const query = (
        searchQuery ??
        (action === "search" ? rest.join(" ") : "")
      ).trim();
      if (!query) {
        throw new Error("Handoff search query is required.");
      }
      const limit = positiveLimit(args);
      const results = service.searchHandoffs({
        query,
        limit,
        status: args["--active"] === true ? "active" : undefined,
      });
      if (args["--json"]) {
        console.log(JSON.stringify(results, null, 2));
        return;
      }
      if (results.length === 0) {
        console.log(`No handoffs found matching "${query}".`);
        return;
      }
      console.log(
        chalk.bold(
          `Found ${plural(results.length, "handoff")} for "${query}" (BM25 ranked):`
        )
      );
      for (const result of results) {
        console.log("");
        printHandoff(result, result.rank);
      }
      return;
    }

    if (isShow) {
      rejectBareFlags(args, ["--id", "--handoff"]);
      const id = (
        (action === "show" || action === "get" ? rest[0] : undefined) ??
        showOption ??
        stringOption(args, "--id") ??
        stringOption(args, "--handoff") ??
        ""
      ).trim();
      if (!id) {
        throw new Error("Handoff id is required for show.");
      }
      const handoff = service.getHandoff(id);
      if (args["--json"]) {
        console.log(JSON.stringify(handoff, null, 2));
        return;
      }
      if (!handoff) {
        console.log(`No handoff found with id "${id}".`);
        return;
      }
      printHandoff(handoff);
      return;
    }

    if (isList) {
      rejectBareFlags(args, ["--limit"]);
      const limit = positiveLimit(args);
      const activeOnly = args["--active"] === true;
      const handoffs = service.listHandoffs({
        limit,
        status: activeOnly ? "active" : "all",
      });
      if (args["--json"]) {
        console.log(JSON.stringify(handoffs, null, 2));
        return;
      }
      if (handoffs.length === 0) {
        console.log(
          activeOnly
            ? "No active handoffs found."
            : "No handoffs found for this project."
        );
        return;
      }
      console.log(
        chalk.bold(
          `Handoffs (${handoffs.length}, ${activeOnly ? "active" : "newest first"})`
        )
      );
      for (const handoff of handoffs) {
        console.log("");
        printHandoff(handoff);
      }
      return;
    }

    if (isStatus) {
      const handoff = service.getActiveHandoff();
      if (args["--json"]) {
        console.log(JSON.stringify(handoff, null, 2));
        return;
      }
      if (!handoff) {
        const latest = service.listHandoffs({ status: "all", limit: 1 })[0];
        console.log("No active handoff for this project.");
        if (latest) {
          console.log(chalk.dim("Most recent handoff:"));
          printHandoff(latest);
        }
        return;
      }
      printHandoff(handoff);
      return;
    }

    if (isClose) {
      const active = service.getActiveHandoff();
      const closed = service.closeHandoff();
      const closedHandoff =
        closed && active ? service.getHandoff(active.id) : null;
      if (args["--json"]) {
        console.log(JSON.stringify({ closed, handoff: closedHandoff }, null, 2));
        return;
      }
      console.log(
        closed
          ? chalk.green("✔ Handoff closed")
          : "No active handoff to close."
      );
      if (closedHandoff) {
        printHandoff(closedHandoff);
        console.log(
          chalk.dim(
            "The handoff stays in history: muninn memory handoff list"
          )
        );
      }
      return;
    }

    const goal = typeof args["--goal"] === "string" ? args["--goal"].trim() : "";
    const state = typeof args["--state"] === "string" ? args["--state"].trim() : "";
    if (!goal || !state) {
      throw new Error(
        "--goal and --state are required (or use status/list/history/search/show/--close). Run 'muninn memory handoff --help' for the full usage."
      );
    }
    const handoff = service.saveHandoff({
      goal,
      state,
      agent: typeof args["--agent"] === "string" ? args["--agent"] : undefined,
      sessionId: typeof args["--session"] === "string" ? args["--session"] : undefined,
      branch: typeof args["--branch"] === "string" ? args["--branch"] : undefined,
      filesTouched: splitList(args["--files"]),
      nextSteps: splitList(args["--next"]),
      openQuestions: splitList(args["--question"]),
      blockers: splitList(args["--blocker"]),
      decisions: splitList(args["--decision"]),
    });
    if (args["--json"]) {
      console.log(JSON.stringify(handoff, null, 2));
      return;
    }
    console.log(chalk.green("✔ Handoff saved"));
    printHandoff(handoff);
  } catch (err: unknown) {
    console.error(
      chalk.red(`Error: ${err instanceof Error ? err.message : String(err)}`)
    );
    process.exitCode = 1;
  } finally {
    service.close?.();
  }
}

export async function handleEndSessionCommand(
  args: Record<string, string | boolean | undefined>
): Promise<void> {
  if (args["--help"] || args["-h"]) {
    printEndSessionUsage();
    return;
  }
  const dbPath = typeof args["--db"] === "string" ? args["--db"] : undefined;
  const projectRoot =
    typeof args["--project"] === "string" ? args["--project"] : undefined;
  const service = new MemoryService({ dbPath, projectRoot });
  try {
    const root = service.currentProject.root_path;
    const branch = git(root, ["rev-parse", "--abbrev-ref", "HEAD"]) || undefined;
    const lastCommit = git(root, ["log", "-1", "--format=%h %s"]) || undefined;
    const porcelain = git(root, ["status", "--porcelain"]);
    const files = porcelain
      .split("\n")
      .map((line) => line.slice(3).trim())
      .filter((line) => line.length > 0)
      .slice(0, 200);

    const goal =
      typeof args["--goal"] === "string" && args["--goal"].trim()
        ? args["--goal"].trim()
        : `Continue the work in ${service.currentProject.name}`;
    const state =
      typeof args["--state"] === "string" && args["--state"].trim()
        ? args["--state"].trim()
        : [
            `Session ended${branch ? ` on branch \`${branch}\`` : ""}.`,
            lastCommit ? `Last commit: \`${lastCommit}\`.` : "",
            files.length > 0
              ? `${plural(files.length, "file")} changed: ${files.slice(0, 20).join(", ")}${files.length > 20 ? ", …" : ""}.`
              : "No uncommitted changes.",
          ]
            .filter(Boolean)
            .join(" ");

    const handoff = service.saveHandoff({
      goal,
      state,
      agent: typeof args["--agent"] === "string" ? args["--agent"] : undefined,
      sessionId: typeof args["--session"] === "string" ? args["--session"] : undefined,
      branch,
      filesTouched: files,
      nextSteps: splitList(args["--next"]),
      openQuestions: splitList(args["--question"]),
      blockers: splitList(args["--blocker"]),
      decisions: splitList(args["--decision"]),
    });
    console.log(chalk.green("✔ Session handoff saved"));
    printHandoff(handoff);
    console.log(
      chalk.dim(
        "\nA new session in any agent that calls muninn_bootstrap will see this first."
      )
    );
  } finally {
    service.close?.();
  }
}
