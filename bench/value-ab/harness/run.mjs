#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import {
  ARMS,
  ARM_IDS,
  RESULTS_DIR,
  SMOKE_DIR,
  TASKS,
  DEFAULT_MODEL,
  cleanEnv,
  cmdVersion,
  copyBase,
  findExecutable,
  inspectMuninnCli,
  killAllChildren,
  makeRunDir,
  mkdirp,
  nowIso,
  parseNdjson,
  prepareTempHome,
  prepareWithArm,
  prepareWithoutArm,
  randomSuffix,
  readJson,
  rmrf,
  runAgent,
  runHiddenTest,
  truncate,
  writeJson,
} from "./lib.mjs";

function parseArgs(argv) {
  const options = {
    command: null,
    tasks: "all",
    arms: "all",
    reps: 3,
    rep: null,
    resume: false,
    maxTurns: 40,
    timeoutSeconds: 600,
    model: DEFAULT_MODEL,
    keep: false,
    smokeTurns: 10,
    smokeTimeoutSeconds: 180,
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
      case "--tasks":
      case "--task":
        options.tasks = next();
        break;
      case "--arms":
      case "--arm":
        options.arms = next();
        break;
      case "--reps":
        options.reps = Number(next());
        break;
      case "--rep":
        options.rep = Number(next());
        break;
      case "--resume":
        options.resume = true;
        break;
      case "--max-turns":
        options.maxTurns = Number(next());
        break;
      case "--timeout":
        options.timeoutSeconds = Number(next());
        break;
      case "--model":
        options.model = next();
        break;
      case "--keep":
        options.keep = true;
        break;
      default:
        if (arg.startsWith("-")) {
          throw new Error(`unknown option: ${arg}`);
        }
        if (options.command === null) {
          options.command = arg;
        } else {
          throw new Error(`unexpected argument: ${arg}`);
        }
    }
  }
  if (!options.command) options.command = "help";
  return options;
}

function selectedTasks(selector) {
  const all = Object.keys(TASKS);
  if (!selector || selector === "all") return all;
  return selector
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean)
    .map((id) => {
      if (!TASKS[id]) {
        throw new Error(`unknown task "${id}"; available: ${all.join(", ")}`);
      }
      return id;
    });
}

function selectedArms(selector) {
  if (!selector || selector === "all") return [...ARM_IDS];
  return selector
    .split(",")
    .map((arm) => arm.trim())
    .filter(Boolean)
    .map((arm) => {
      if (!ARM_IDS.includes(arm)) {
        throw new Error(`unknown arm "${arm}"; available: ${ARM_IDS.join(", ")}`);
      }
      return arm;
    });
}

function armOrderForRep(rep) {
  if (rep % 3 === 0) return ["without", "v070", "v080"];
  if (rep % 3 === 1) return ["v070", "v080", "without"];
  return ["v080", "without", "v070"];
}

async function smoke(options, { cmdPath }) {
  mkdirp(SMOKE_DIR);
  const arms = selectedArms(options.arms);
  const results = [];
  for (const arm of arms) {
    const runId = `smoke-${arm}-${randomSuffix()}`;
    const runDir = makeRunDir(runId);
    const copy = path.join(runDir, "repo");
    const tempHome = path.join(runDir, "home");
    const binDir = path.join(runDir, "bin");
    const startedAt = nowIso();
    let prep = null;
    let cliInfo = null;
    const prepLogPath = path.join(SMOKE_DIR, `${arm}.prep.log`);
    const ndjsonPath = path.join(SMOKE_DIR, `${arm}.ndjson`);
    const stderrPath = path.join(SMOKE_DIR, `${arm}.stderr.log`);
    let result;
    try {
      copyBase(copy);
      prepareTempHome({ tempHome });
      let env;
      if (arm === "without") {
        prep = prepareWithoutArm({ copy });
        env = cleanEnv({ copy, tempHome });
      } else {
        cliInfo = inspectMuninnCli({ cli: ARMS[arm].cli });
        prep = await prepareWithArm({
          copy,
          tempHome,
          binDir,
          arm,
          muninnCli: cliInfo.cli,
        });
        env = prep.env;
      }
      fs.writeFileSync(prepLogPath, prep.prepLog ?? "", "utf8");

      const prompt =
        arm === "without"
          ? "Reply DONE."
          : "Call the muninn_stats tool once and reply DONE.";
      const { proc, parsed } = await runAgent({
        taskId: `smoke-${arm}`,
        prompt,
        copy,
        tempHome,
        env,
        cmdPath,
        model: options.model,
        maxTurns: options.smokeTurns,
        timeoutMs: options.smokeTimeoutSeconds * 1000,
        ndjsonPath,
        stderrPath,
      });
      const statsCalls = Object.entries(parsed.muninn.mcpToolCallsByName)
        .filter(([name]) => name.toLowerCase().includes("muninn_stats"))
        .reduce((sum, [, count]) => sum + count, 0);
      const baseOk =
        parsed.status === "parsed" &&
        proc.exitCode === 0 &&
        !proc.timedOut &&
        parsed.muninn.errored === 0;
      const armOk =
        arm === "without"
          ? parsed.muninn.mcpCalls === 0
          : statsCalls > 0 &&
            parsed.muninn.mcpCalls > 0 &&
            prep.muninnCli === ARMS[arm].cli;
      result = {
        schema: 1,
        runId,
        arm,
        startedAt,
        finishedAt: nowIso(),
        status: parsed.status,
        exitCode: proc.exitCode,
        signal: proc.signal,
        timedOut: proc.timedOut,
        wallMs: proc.wallMs,
        ok: baseOk && armOk,
        prompt,
        statsCalls,
        mcpLoaded: parsed.muninn.mcpCalls > 0,
        mcpErrors: parsed.muninn.errored,
        turns: parsed.turns,
        usage: parsed.usage,
        toolCalls: parsed.toolCalls,
        muninn: parsed.muninn,
        models: parsed.models,
        finalText: truncate(parsed.finalText ?? "", 1000),
        resultKeys: parsed.resultKeys,
        prep: {
          mode: prep.mode,
          setup: prep.setup ?? null,
          files: prep.files ?? null,
          hashes: prep.hashes ?? null,
          projectMcp: prep.projectMcp ?? null,
          seeds: prep.seeds ?? null,
          verification: prep.verification ?? null,
        },
        env: {
          arm,
          muninnCli: arm === "without" ? null : prep.muninnCli,
          muninnVersion: arm === "without" ? null : prep.muninnVersion,
          muninnCliSha256: arm === "without" ? null : prep.muninnCliSha256,
          model: options.model,
        },
        paths: { ndjsonPath, stderrPath, prepLogPath },
        notes: [],
      };
      if (parsed.malformedLines > 0) {
        result.notes.push(`malformed ndjson lines=${parsed.malformedLines}`);
      }
    } catch (error) {
      result = {
        schema: 1,
        runId,
        arm,
        startedAt,
        finishedAt: nowIso(),
        status: "error",
        exitCode: null,
        signal: null,
        timedOut: false,
        wallMs: 0,
        ok: false,
        prompt: null,
        statsCalls: 0,
        mcpLoaded: false,
        mcpErrors: null,
        turns: 0,
        usage: null,
        toolCalls: null,
        muninn: null,
        models: [],
        finalText: null,
        prep: null,
        env: {
          arm,
          muninnCli: cliInfo?.cli ?? ARMS[arm]?.cli ?? null,
          muninnVersion: cliInfo?.version ?? null,
          muninnCliSha256: cliInfo?.sha256 ?? null,
          model: options.model,
        },
        paths: { ndjsonPath, stderrPath, prepLogPath },
        notes: [`smoke error: ${error instanceof Error ? error.message : String(error)}`],
    };
    } finally {
      writeJson(path.join(SMOKE_DIR, `${arm}.json`), result);
      results.push(result);
      console.log(
        `smoke[${arm}]: status=${result.status} exit=${result.exitCode} ok=${result.ok} ` +
          `statsCalls=${result.statsCalls} mcpCalls=${result.muninn?.mcpCalls ?? 0} ` +
          `mcpErrors=${result.mcpErrors} cli=${result.env.muninnCli ?? "none"} ` +
          `version=${result.env.muninnVersion ?? "none"} ` +
          `turns=${result.turns} wallMs=${result.wallMs}`
      );
      killAllChildren();
      if (!options.keep) rmrf(runDir);
    }
  }
  return results;
}

function findExistingRun(taskId, arm, rep) {
  if (!fs.existsSync(RESULTS_DIR)) return null;
  const prefix = `${taskId}-${arm}-r${rep}-`;
  for (const file of fs.readdirSync(RESULTS_DIR)) {
    if (!file.startsWith(prefix) || !file.endsWith(".json")) continue;
    try {
      const candidate = readJson(path.join(RESULTS_DIR, file));
      if (candidate.task === taskId && candidate.arm === arm && candidate.rep === rep) {
        return candidate;
      }
    } catch {
      // ignore unreadable partial result
    }
  }
  return null;
}

async function bench(options, { cmdPath, cmdVer }) {
  mkdirp(RESULTS_DIR);
  const tasks = selectedTasks(options.tasks);
  const armsFilter = new Set(selectedArms(options.arms));
  const reps =
    options.rep !== null
      ? [options.rep]
      : Array.from({ length: options.reps }, (_, i) => i);
  const plan = [];
  for (const taskId of tasks) {
    for (const rep of reps) {
      const order = armOrderForRep(rep);
      for (const arm of order) {
        if (armsFilter.has(arm)) plan.push({ taskId, arm, rep });
      }
    }
  }

  const results = [];
  for (let index = 0; index < plan.length; index += 1) {
    const { taskId, arm, rep } = plan[index];
    if (options.resume) {
      const existing = findExistingRun(taskId, arm, rep);
      if (existing) {
        console.log(`[skip ${index + 1}/${plan.length}] ${taskId} ${arm} r${rep} ${existing.runId}`);
        results.push(existing);
        continue;
      }
    }
    const task = TASKS[taskId];
    const runId = `${taskId}-${arm}-r${rep}-${randomSuffix()}`;
    const runDir = makeRunDir(runId);
    const copy = path.join(runDir, "repo");
    const tempHome = path.join(runDir, "home");
    const binDir = path.join(runDir, "bin");
    const startedAt = nowIso();
    const start = Date.now();
    let cliInfo = null;
    let result;
    try {
      copyBase(copy);
      prepareTempHome({ tempHome });
      let prep;
      let env;
      if (ARMS[arm].muninn) {
        cliInfo = inspectMuninnCli({ cli: ARMS[arm].cli });
        prep = await prepareWithArm({
          copy,
          tempHome,
          binDir,
          arm,
          muninnCli: cliInfo.cli,
        });
        env = prep.env;
      } else {
        prep = prepareWithoutArm({ copy });
        env = cleanEnv({ copy, tempHome });
      }
      const prepLogPath = path.join(RESULTS_DIR, `${runId}.prep.log`);
      fs.writeFileSync(prepLogPath, prep.prepLog ?? "", "utf8");

      const ndjsonPath = path.join(RESULTS_DIR, `${runId}.ndjson`);
      const stderrPath = path.join(RESULTS_DIR, `${runId}.stderr.log`);
      const { proc, parsed } = await runAgent({
        taskId,
        prompt: task.prompt,
        copy,
        tempHome,
        env,
        cmdPath,
        model: options.model,
        maxTurns: options.maxTurns,
        timeoutMs: options.timeoutSeconds * 1000,
        ndjsonPath,
        stderrPath,
      });

      const hidden = await runHiddenTest({ taskId, copy, tempHome, runId });
      result = {
        schema: 1,
        runId,
        task: taskId,
        taskPrompt: task.prompt,
        arm,
        rep,
        startedAt,
        finishedAt: nowIso(),
        wallMs: proc.wallMs,
        resultDurationMs: parsed.resultDurationMs,
        status: parsed.status,
        exitCode: proc.exitCode,
        signal: proc.signal,
        timedOut: proc.timedOut,
        stopReason: parsed.stopReason,
        subtype: parsed.subtype,
        modelRequested: options.model,
        modelObserved: parsed.model,
        turns: parsed.turns,
        usage: parsed.usage,
        inputTokens: parsed.usage.inputTokens,
        outputTokens: parsed.usage.outputTokens,
        cacheReadTokens: parsed.usage.cacheReadTokens,
        toolCalls: parsed.toolCalls,
        muninn: parsed.muninn,
        hiddenTests: hidden,
        finalText: truncate(parsed.finalText ?? "", 2000),
        eventCount: parsed.eventCount,
        eventTypes: parsed.eventTypes,
        malformedLines: parsed.malformedLines,
        prep:
          prep.mode === "with"
            ? {
                mode: prep.mode,
                arm: prep.arm,
                muninnCli: prep.muninnCli,
                muninnVersion: prep.muninnVersion,
                muninnCliSha256: prep.muninnCliSha256,
                setup: prep.setup,
                files: prep.files,
                hashes: prep.hashes,
                projectMcp: prep.projectMcp,
                seeds: prep.seeds,
                verification: prep.verification,
                shim: prep.shim,
              }
            : { mode: prep.mode, removed: prep.removed },
        env: {
          node: process.version,
          platform: process.platform,
          arch: process.arch,
          tz: env.TZ,
          hiddenTestTz: "America/Los_Angeles",
          cmdVersion: cmdVer,
          model: options.model,
          maxTurns: options.maxTurns,
          timeoutSeconds: options.timeoutSeconds,
          arm,
          muninnCli: cliInfo?.cli ?? null,
          muninnVersion: cliInfo?.version ?? null,
          muninnCliSha256: cliInfo?.sha256 ?? null,
        },
        paths: { ndjsonPath, stderrPath, prepLogPath, hiddenLogPath: hidden.logPath },
        notes: [],
      };
    } catch (error) {
      let fallbackCli = null;
      if (ARMS[arm]?.muninn) {
        try {
          fallbackCli = inspectMuninnCli({ cli: ARMS[arm].cli });
        } catch {
          fallbackCli = null;
        }
      }
      result = {
        schema: 1,
        runId,
        task: taskId,
        taskPrompt: task.prompt,
        arm,
        rep,
        startedAt,
        finishedAt: nowIso(),
        wallMs: Date.now() - start,
        resultDurationMs: null,
        status: "error",
        exitCode: null,
        signal: null,
        timedOut: false,
        modelRequested: options.model,
        modelObserved: null,
        turns: 0,
        usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        toolCalls: { count: 0, byName: {} },
        muninn: {
          mcpCalls: 0,
          mcpCallsFromToolName: 0,
          mcpCallsFromCodemode: 0,
          toolNames: [],
          mcpToolCallsByName: {},
          completed: 0,
          errored: 0,
          bootstrap: false,
          bootstrapMcp: false,
          bootstrapCli: false,
          handoff: false,
          handoffMcp: false,
          handoffCli: false,
          cliCalls: 0,
          cliCommands: [],
          kernelToolCalls: 0,
          maxTokensArgCalls: 0,
          maxTokensArgMentionsInCodemode: 0,
          budgetArgCalls: 0,
          budgetArgMentionsInCodemode: 0,
          budgetArgs: [],
          cliKernelCalls: 0,
          cliMaxTokensCalls: 0,
          cliBudgetCalls: 0,
        },
        hiddenTests: {
          status: "error",
          passed: 0,
          failed: 0,
          total: 0,
          exitCode: null,
          timedOut: false,
          wallMs: 0,
          cases: [],
          logPath: null,
        },
        finalText: null,
        prep: null,
        env: {
          node: process.version,
          tz: "UTC",
          arm,
          muninnCli: cliInfo?.cli ?? fallbackCli?.cli ?? null,
          muninnVersion: cliInfo?.version ?? fallbackCli?.version ?? null,
          muninnCliSha256: cliInfo?.sha256 ?? fallbackCli?.sha256 ?? null,
        },
        paths: {},
        notes: [`harness error: ${error instanceof Error ? error.message : String(error)}`],
        harnessError: error instanceof Error ? error.stack ?? error.message : String(error),
      };
    } finally {
      const resultPath = path.join(RESULTS_DIR, `${runId}.json`);
      writeJson(resultPath, result);
      results.push(result);
      console.log(
        `[${index + 1}/${plan.length}] ${taskId} ${arm} r${rep} ` +
          `status=${result.status} exit=${result.exitCode} ` +
          `hidden=${result.hiddenTests.passed}/${result.hiddenTests.total} ` +
          `mcp=${result.muninn.mcpCalls} boot=${result.muninn.bootstrap} ` +
          `input=${result.inputTokens} turns=${result.turns} wall=${(result.wallMs / 1000).toFixed(1)}s`
      );
      killAllChildren();
      if (!options.keep) rmrf(runDir);
    }
  }
  return results;
}

function fmtNumber(value) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return "—";
  return Number(value).toLocaleString("en-US");
}

function mean(values) {
  const nums = values.filter((v) => Number.isFinite(Number(v))).map(Number);
  if (nums.length === 0) return null;
  return nums.reduce((a, b) => a + b, 0) / nums.length;
}

function summary() {
  if (!fs.existsSync(RESULTS_DIR)) {
    console.log("no results directory");
    return;
  }
  const files = fs
    .readdirSync(RESULTS_DIR)
    .filter(
      (file) =>
        file.endsWith(".json") && file !== "smoke.json" && !file.startsWith("aux-")
    )
    .sort();
  const runs = files.map((file) => readJson(path.join(RESULTS_DIR, file)));
  const taskOrder = Object.keys(TASKS);
  runs.sort(
    (a, b) =>
      taskOrder.indexOf(a.task) - taskOrder.indexOf(b.task) ||
      ((ARM_IDS.indexOf(a.arm) ?? 99) - (ARM_IDS.indexOf(b.arm) ?? 99)) ||
      a.rep - b.rep ||
      a.runId.localeCompare(b.runId)
  );

  console.log("## Per-run results\n");
  console.log(
    "| Task | Arm | Rep | Exit | Hidden | Status | Muninn MCP | Bootstrap | Input tok | Duration s | Turns | Tools | Model observed |"
  );
  console.log("|---|---|---:|---:|---:|---|---:|---|---:|---:|---:|---:|---|");
  for (const run of runs) {
    console.log(
      `| ${run.task} | ${run.arm} | ${run.rep} | ${run.exitCode ?? "—"} | ` +
        `${run.hiddenTests.passed}/${run.hiddenTests.total} | ${run.status} | ` +
        `${run.muninn.mcpCalls} | ${run.muninn.bootstrap ? "yes" : "no"} | ` +
        `${fmtNumber(run.inputTokens)} | ${(run.wallMs / 1000).toFixed(1)} | ${run.turns} | ` +
        `${run.toolCalls.count} | ${run.modelObserved ?? "—"} |`
    );
  }

  console.log("\n## Aggregates by task and arm\n");
  console.log(
    "| Task | Arm | n | Hidden pass | Muninn MCP mean | Bootstrap rate | Input tok mean | Duration s mean | Turns mean |"
  );
  console.log("|---|---|---:|---:|---:|---:|---:|---:|---:|");
  for (const taskId of taskOrder) {
    for (const arm of ARM_IDS) {
      const group = runs.filter((run) => run.task === taskId && run.arm === arm);
      if (group.length === 0) continue;
      const passCases = group.reduce(
        (acc, run) => ({ passed: acc.passed + run.hiddenTests.passed, total: acc.total + run.hiddenTests.total }),
        { passed: 0, total: 0 }
      );
      const bootRate = group.filter((run) => run.muninn.bootstrap).length / group.length;
      console.log(
        `| ${taskId} | ${arm} | ${group.length} | ${passCases.passed}/${passCases.total} | ` +
          `${(mean(group.map((r) => r.muninn.mcpCalls)) ?? 0).toFixed(1)} | ` +
          `${Math.round(bootRate * 100)}% | ` +
          `${fmtNumber(mean(group.map((r) => r.inputTokens)))} | ` +
          `${(mean(group.map((r) => r.wallMs / 1000)) ?? 0).toFixed(1)} | ` +
          `${(mean(group.map((r) => r.turns)) ?? 0).toFixed(1)} |`
      );
    }
  }
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`Error: ${error.message}`);
    process.exit(2);
  }
  if (options.command === "help") {
    console.log(`Usage:
  node harness/run.mjs smoke [--arms all|without,v070,v080] [--keep] [--model <id>]
  node harness/run.mjs bench [--tasks all|id,id] [--arms all|without,v070,v080] [--reps 3]
                             [--rep N] [--resume] [--max-turns 40] [--timeout 600]
                             [--model <id>] [--keep]
  node harness/run.mjs summary

Environment:
  MUNINN_CLI_V070  path to a built 0.7.0 dist/cli.js (required for arm v070)
  MUNINN_CLI_V080  path to a built 0.8.0 dist/cli.js (required for arm v080)
  MUNINN_CLI       compatibility default (../../dist/cli.js); v070/v080 use the vars above`);
    return;
  }
  process.once("SIGINT", () => {
    killAllChildren();
    process.exit(130);
  });
  process.once("SIGTERM", () => {
    killAllChildren();
    process.exit(143);
  });

  if (options.command === "summary") {
    summary();
    return;
  }
  if (options.command === "smoke" || options.command === "bench") {
    for (const arm of selectedArms(options.arms)) {
      if (ARMS[arm].muninn) ARMS[arm].cli;
    }
  }
  const cmdPath = findExecutable("cmd");
  if (!cmdPath) throw new Error("cmd is not on PATH");
  const cmdVer = await cmdVersion({ cmdPath });
  if (options.command === "smoke") {
    const smokeResults = await smoke(options, { cmdPath });
    if (!smokeResults.every((result) => result.ok)) {
      process.exitCode = 1;
    }
    return;
  }
  if (options.command === "bench") {
    await bench(options, { cmdPath, cmdVer });
    return;
  }
  throw new Error(`unknown command: ${options.command}`);
}

main().catch((error) => {
  console.error(error?.stack ?? error);
  process.exit(1);
});
