#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { listTasks, runBench } from "./lib/run.mjs";
import { killAllChildren, rmrf } from "./lib/util.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..");
const TASKS_DIR = path.join(HERE, "tasks");
const DEFAULT_OUT = path.join(HERE, "results");

function usage() {
  console.log(`Muninn paired A/B benchmark

Usage:
  node bench/run.mjs --task <id|all|id,id> [options]

Options:
  --arm with|without|both   Which arm(s) to run (default: both)
  --agent cmd|echo          Agent adapter (default: cmd)
  --reps <n>                Repetitions per task/arm (default: 1)
  --model <id>              cmd model id (recorded; passed with -m)
  --max-turns <n>           cmd turn cap (default: task value or 60)
  --timeout <seconds>       Per-run wall timeout (default: task value or 900)
  --out <dir>               Results directory (default: bench/results)
  --keep                    Keep clones, seed stores and the node_modules cache
  --no-summary              Do not rewrite <out>/summary.md
  --list                    List tasks and exit
  -h, --help                Show this help

Examples:
  node bench/run.mjs --task rules-refresh --arm both --agent cmd \\
    --model deepseek/deepseek-v4.1-flash --reps 1 --max-turns 30
  node bench/run.mjs --task all --arm both --reps 3 --model <model-id>
  node bench/run.mjs --task timeline --agent echo --arm without

The with arm builds the Muninn CLI from the task's base commit, installs the
project rules, seeds an isolated MUNINN_HOME and wires .mcp.json for cmd. The
without arm strips the Muninn rules/configuration and has no Muninn on PATH.
Every run clones the local repository, checks out baseRef and prunes the
solution commit before the agent starts.`);
}

function parseArgs(argv) {
  const options = {
    task: null,
    arm: "both",
    agent: "cmd",
    reps: 1,
    model: null,
    maxTurns: null,
    timeoutSeconds: null,
    out: DEFAULT_OUT,
    keep: false,
    noSummary: false,
    list: false,
    help: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = () => {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("--")) {
        throw new Error(`${arg} requires a value`);
      }
      index += 1;
      return value;
    };
    switch (arg) {
      case "--task":
        options.task = next();
        break;
      case "--arm":
        options.arm = next();
        break;
      case "--agent":
        options.agent = next();
        break;
      case "--reps":
        options.reps = Number(next());
        break;
      case "--model":
        options.model = next();
        break;
      case "--max-turns":
        options.maxTurns = Number(next());
        break;
      case "--timeout":
        options.timeoutSeconds = Number(next());
        break;
      case "--out":
        options.out = path.resolve(process.cwd(), next());
        break;
      case "--keep":
        options.keep = true;
        break;
      case "--no-summary":
        options.noSummary = true;
        break;
      case "--list":
        options.list = true;
        break;
      case "-h":
      case "--help":
        options.help = true;
        break;
      default:
        throw new Error(`unknown option: ${arg}`);
    }
  }
  if (!["with", "without", "both"].includes(options.arm)) {
    throw new Error("--arm must be with, without or both");
  }
  if (!["cmd", "echo"].includes(options.agent)) {
    throw new Error("--agent must be cmd or echo");
  }
  if (!Number.isInteger(options.reps) || options.reps < 1) {
    throw new Error("--reps must be a positive integer");
  }
  if (options.maxTurns !== null && (!Number.isInteger(options.maxTurns) || options.maxTurns < 1)) {
    throw new Error("--max-turns must be a positive integer");
  }
  if (
    options.timeoutSeconds !== null &&
    (!Number.isFinite(options.timeoutSeconds) || options.timeoutSeconds <= 0)
  ) {
    throw new Error("--timeout must be a positive number of seconds");
  }
  return options;
}

function selectTasks(allTasks, selector) {
  if (!selector) throw new Error("--task is required (use --list to see the tasks)");
  if (selector === "all") return allTasks;
  const ids = selector
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean);
  const selected = ids.map((id) => {
    const task = allTasks.find((candidate) => candidate.id === id);
    if (!task) {
      throw new Error(`unknown task "${id}"; available: ${allTasks.map((item) => item.id).join(", ")}`);
    }
    return task;
  });
  return [...new Map(selected.map((task) => [task.id, task])).values()];
}

function printTasks(tasks) {
  console.log("Tasks:");
  for (const task of tasks) {
    console.log(
      `  ${task.id.padEnd(22)} ${String(task.type ?? "task").padEnd(10)} ${task.title ?? ""}`
    );
    console.log(`    base ${task.baseRef}${task.solutionRef ? ` · solution ${task.solutionRef}` : ""}`);
    console.log(
      `    checks: ${(task.checks ?? []).map((check) => `${check.id}:${check.type ?? "vitest"}`).join(", ") || "none"} · seed: ${task.seed.length}`
    );
  }
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`Error: ${error.message}`);
    usage();
    process.exit(2);
  }
  if (options.help) {
    usage();
    return;
  }
  const outputDir = options.out;
  const allTasks = listTasks(TASKS_DIR);
  if (options.list) {
    printTasks(allTasks);
    return;
  }
  const tasks = selectTasks(allTasks, options.task);
  const arms = options.arm === "both" ? ["with", "without"] : [options.arm];
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "muninn-bench-"));
  const cleanup = () => {
    killAllChildren();
    if (!options.keep) rmrf(workspace);
  };
  process.once("SIGINT", () => {
    cleanup();
    process.exit(130);
  });
  process.once("SIGTERM", () => {
    cleanup();
    process.exit(143);
  });

  try {
    const outcome = await runBench({
      tasks,
      arms,
      agent: options.agent,
      reps: options.reps,
      hostRepo: REPO_ROOT,
      workspace,
      options: {
        outDir: outputDir,
        model: options.model,
        maxTurns: options.maxTurns,
        timeoutMs: options.timeoutSeconds ? Math.round(options.timeoutSeconds * 1000) : null,
        keep: options.keep,
        noSummary: options.noSummary,
      },
    });
    if (!options.noSummary) {
      console.log(`\nSummary: ${outcome.summary.file}`);
    }
    if (options.keep) {
      console.log(`Workspace kept: ${outcome.workspace}`);
    }
    const failures = outcome.results.filter(
      (result) => result.harnessError || result.status === "error" || result.status === "timeout"
    );
    if (failures.length > 0) {
      console.error(`\n${failures.length} run(s) ended in error/timeout (see the result JSON files).`);
      process.exitCode = 1;
    }
  } catch (error) {
    cleanup();
    console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(`Error: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
  process.exitCode = 1;
});
