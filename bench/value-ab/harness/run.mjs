#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import {
  RESULTS_DIR,
  TASKS,
  DEFAULT_MODEL,
  MUNINN_CLI,
  cleanEnv,
  cmdVersion,
  copyBase,
  findExecutable,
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
    arms: "both",
    reps: 2,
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
  if (!selector || selector === "both") return ["with", "without"];
  return selector
    .split(",")
    .map((arm) => arm.trim())
    .filter(Boolean)
    .map((arm) => {
      if (!["with", "without"].includes(arm)) {
        throw new Error(`unknown arm "${arm}"`);
      }
      return arm;
    });
}

async function smoke(options, { cmdPath }) {
  const runId = `smoke-${randomSuffix()}`;
  const runDir = makeRunDir(runId);
  const copy = path.join(runDir, "repo");
  const tempHome = path.join(runDir, "home");
  const binDir = path.join(runDir, "bin");
  const startedAt = nowIso();
  try {
    mkdirp(RESULTS_DIR);
    copyBase(copy);
    prepareTempHome({ tempHome });
    const prep = await prepareWithArm({ copy, tempHome, binDir });
    const prepLogPath = path.join(RESULTS_DIR, "smoke.prep.log");
    fs.writeFileSync(prepLogPath, prep.prepLog, "utf8");

    const prompt = "Call the muninn_stats tool once and reply DONE.";
    const ndjsonPath = path.join(RESULTS_DIR, "smoke.ndjson");
    const stderrPath = path.join(RESULTS_DIR, "smoke.stderr.log");
    const { proc, parsed } = await runAgent({
      taskId: "smoke",
      prompt,
      copy,
      tempHome,
      env: prep.env,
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
    const ok = statsCalls > 0 && parsed.status === "parsed" && !proc.timedOut;
    const result = {
      schema: 1,
      runId,
      startedAt,
      finishedAt: nowIso(),
      status: parsed.status,
      exitCode: proc.exitCode,
      signal: proc.signal,
      timedOut: proc.timedOut,
      wallMs: proc.wallMs,
      ok,
      statsCalls,
      mcpLoaded: parsed.muninn.mcpCalls > 0,
      turns: parsed.turns,
      usage: parsed.usage,
      toolCalls: parsed.toolCalls,
      muninn: parsed.muninn,
      models: parsed.models,
      finalText: truncate(parsed.finalText ?? "", 1000),
      resultKeys: parsed.resultKeys,
      prep: {
        mode: prep.mode,
        setup: prep.setup,
        files: prep.files,
        projectMcp: prep.projectMcp,
        seeds: prep.seeds,
        verification: prep.verification,
      },
      paths: { ndjsonPath, stderrPath, prepLogPath },
      notes: [],
    };
    writeJson(path.join(RESULTS_DIR, "smoke.json"), result);
    console.log(
      `smoke: status=${result.status} exit=${result.exitCode} ok=${result.ok} ` +
        `statsCalls=${statsCalls} mcpCalls=${parsed.muninn.mcpCalls} ` +
        `mcpTools=${JSON.stringify(parsed.muninn.toolNames)} ` +
        `inputTokens=${parsed.usage.inputTokens} turns=${parsed.turns} wallMs=${proc.wallMs}`
    );
    if (parsed.malformedLines > 0) {
      console.log(`smoke: malformed ndjson lines=${parsed.malformedLines}`);
    }
    return result;
  } finally {
    killAllChildren();
    if (!options.keep) rmrf(runDir);
  }
}

async function bench(options, { cmdPath, cmdVer }) {
  mkdirp(RESULTS_DIR);
  const tasks = selectedTasks(options.tasks);
  const armsFilter = new Set(selectedArms(options.arms));
  const plan = [];
  for (const taskId of tasks) {
    for (let rep = 0; rep < options.reps; rep += 1) {
      const order = rep % 2 === 0 ? ["with", "without"] : ["without", "with"];
      for (const arm of order) {
        if (armsFilter.has(arm)) plan.push({ taskId, arm, rep });
      }
    }
  }

  const results = [];
  for (let index = 0; index < plan.length; index += 1) {
    const { taskId, arm, rep } = plan[index];
    const task = TASKS[taskId];
    const runId = `${taskId}-${arm}-r${rep}-${randomSuffix()}`;
    const runDir = makeRunDir(runId);
    const copy = path.join(runDir, "repo");
    const tempHome = path.join(runDir, "home");
    const binDir = path.join(runDir, "bin");
    const startedAt = nowIso();
    const start = Date.now();
    let result;
    try {
      copyBase(copy);
      prepareTempHome({ tempHome });
      let prep;
      let env;
      if (arm === "with") {
        prep = await prepareWithArm({ copy, tempHome, binDir });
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
                setup: prep.setup,
                files: prep.files,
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
          muninnCli: MUNINN_CLI,
        },
        paths: { ndjsonPath, stderrPath, prepLogPath, hiddenLogPath: hidden.logPath },
        notes: [],
      };
    } catch (error) {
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
        env: { node: process.version, tz: "UTC" },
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
      (a.arm === b.arm ? 0 : a.arm === "with" ? -1 : 1) ||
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
    for (const arm of ["with", "without"]) {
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
  node harness/run.mjs smoke [--keep] [--model <id>]
  node harness/run.mjs bench [--tasks all|id,id] [--arms both|with|without] [--reps 2]
                             [--max-turns 40] [--timeout 600] [--model <id>] [--keep]
  node harness/run.mjs summary`);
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
  const cmdPath = findExecutable("cmd");
  if (!cmdPath) throw new Error("cmd is not on PATH");
  const cmdVer = await cmdVersion({ cmdPath });
  if (options.command === "smoke") {
    await smoke(options, { cmdPath });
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
