import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createCleanClone, finalizeClone, gitStats, stripMuninnRules } from "./clone.mjs";
import { costFor, loadPricing, runChecks } from "./checks.mjs";
import { parseNdjsonFile } from "./ndjson.mjs";
import {
  cleanupWorkspace,
  cmdVersion,
  linkNodeModules,
  prepareNodeModulesCache,
  prepareTempHome,
  prepareWithArm,
  prepareWithoutArm,
} from "./muninn.mjs";
import { writeSummary } from "./summary.mjs";
import {
  findExecutable,
  mkdirp,
  nowIso,
  pathWithoutMuninn,
  pathWithPrefix,
  readJson,
  rmrf,
  runProcess,
  truncate,
  writeJson,
} from "./util.mjs";

export function loadTask(taskDir) {
  const file = path.join(taskDir, "task.json");
  if (!fs.existsSync(file)) throw new Error(`missing task.json in ${taskDir}`);
  const definition = readJson(file);
  const promptPath = path.resolve(taskDir, definition.prompt ?? "prompt.md");
  const seedPath = path.resolve(taskDir, definition.seed ?? "seed.json");
  const prompt = fs.readFileSync(promptPath, "utf8").trim();
  const seed = fs.existsSync(seedPath) ? readJson(seedPath) : [];
  if (!definition.id) throw new Error(`task in ${taskDir} has no id`);
  if (!definition.baseRef) throw new Error(`task ${definition.id} has no baseRef`);
  return {
    ...definition,
    dir: taskDir,
    prompt,
    seed,
    checks: definition.checks ?? [],
  };
}

export function listTasks(tasksDir) {
  if (!fs.existsSync(tasksDir)) return [];
  return fs
    .readdirSync(tasksDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.join(tasksDir, entry.name))
    .filter((dir) => fs.existsSync(path.join(dir, "task.json")))
    .map((dir) => loadTask(dir))
    .sort((left, right) => left.id.localeCompare(right.id));
}

function makeBaseEnv({ clone, tempHome }) {
  const env = {
    ...process.env,
    HOME: tempHome,
    XDG_CONFIG_HOME: path.join(tempHome, ".config"),
    PWD: clone,
  };
  delete env.OLDPWD;
  delete env.MUNINN_HOME;
  delete env.MUNINN_AUTO_INDEX;
  delete env.MUNINN_LEGACY_STORAGE;
  env.PATH = pathWithoutMuninn(process.env.PATH ?? "");
  return env;
}

function makeEchoEnv({ clone, arm, prompt }) {
  const env = { ...process.env, PWD: clone, BENCH_ARM: arm, BENCH_PROMPT: prompt };
  delete env.OLDPWD;
  delete env.MUNINN_HOME;
  delete env.MUNINN_AUTO_INDEX;
  delete env.MUNINN_LEGACY_STORAGE;
  env.PATH = pathWithoutMuninn(process.env.PATH ?? "");
  if (arm === "with") {
    env.PATH = pathWithPrefix(path.join(path.dirname(clone), "bin"), env.PATH);
  }
  return env;
}

function cmdArgs({ prompt, model, maxTurns }) {
  const args = [
    "-p",
    prompt,
    "--output-format",
    "json",
    "--no-session",
    "--yolo",
    "--skip-onboarding",
    "--no-auto-update",
    "--no-skills",
    "--max-turns",
    String(maxTurns),
  ];
  if (model) args.push("-m", model);
  return args;
}

function prepSummary(prep) {
  if (!prep) return null;
  if (prep.mode === "control") {
    return { mode: "control", stripped: prep.stripped };
  }
  if (prep.mode === "echo-simulated") {
    return { mode: "echo-simulated" };
  }
  return {
    mode: prep.mode,
    buildMs: prep.build?.buildMs ?? null,
    mcp: prep.mcp ?? null,
    rules: prep.rules
      ? {
          stdout: truncate(prep.rules.stdout, 2000),
          stderr: truncate(prep.rules.stderr, 2000),
        }
      : null,
    seed: prep.seed
      ? {
          saved: prep.seed.saved,
          verification: prep.seed.verification,
          muninnHome: prep.seed.muninnHome,
        }
      : null,
  };
}

function errorResult({
  task,
  arm,
  agent,
  rep,
  model,
  startedAt,
  error,
  outDir,
  runId,
  notes = [],
}) {
  const result = {
    schema: 1,
    runId,
    task: task.id,
    taskTitle: task.title ?? null,
    taskType: task.type ?? null,
    arm,
    agent,
    rep,
    modelRequested: agent === "echo" ? "echo" : model ?? null,
    modelObserved: agent === "echo" ? "echo" : null,
    baseRef: task.baseRef ?? null,
    solutionRef: task.solutionRef ?? null,
    startedAt,
    finishedAt: nowIso(),
    wallMs: 0,
    totalWallMs: 0,
    status: "error",
    exitCode: null,
    signal: null,
    timedOut: false,
    stopReason: null,
    subtype: null,
    turns: 0,
    usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
    costUsd: null,
    toolCalls: { count: 0, byName: {} },
    muninn: { mcpCalls: 0, cliCalls: 0, bootstrap: false, handoff: false, toolNames: [] },
    readsBeforeFirstEdit: { count: 0, paths: [], firstEditTool: null },
    git: null,
    checks: [],
    checksPassed: 0,
    checksTotal: 0,
    prep: null,
    env: { node: process.version, platform: process.platform, arch: process.arch },
    notes: [error, ...notes],
    harnessError: error,
    ndjsonPath: null,
    stderrPath: null,
    resultPath: path.join(outDir, `${runId}.json`),
  };
  writeJson(result.resultPath, result);
  return result;
}

export async function runOne({
  task,
  taskDir,
  hostRepo,
  arm,
  agent,
  rep,
  options,
  workspace,
  nodeModulesPath,
  cmdPath,
}) {
  const outDir = options.outDir;
  const benchRoot = options.benchRoot ?? hostRepo;
  mkdirp(outDir);
  const runId = `${task.id}-${arm}-${agent}-r${rep}-${Date.now().toString(36)}-${Math.random()
    .toString(36)
    .slice(2, 6)}`;
  const runDir = path.join(workspace, "runs", runId);
  const clone = path.join(runDir, "repo");
  const muninnHome = path.join(runDir, "muninn-home");
  const binDir = path.join(runDir, "bin");
  const tempHome = path.join(runDir, "cmd-home");
  const startedAt = nowIso();
  const start = Date.now();
  const pricing = options.pricing ?? null;
  const keep = Boolean(options.keep);
  mkdirp(runDir);

  try {
    await createCleanClone({ hostRepo, baseRef: task.baseRef, dest: clone });
    if (nodeModulesPath) {
      linkNodeModules({ clone, nodeModulesPath });
    }

    let prep;
    let agentEnv;
    let auth = null;
    let baseEnv = null;
    let tempHomeInfo = null;

    if (agent === "cmd") {
      tempHomeInfo = prepareTempHome({
        sourceHome: options.sourceHome ?? process.env.HOME,
        tempHome,
      });
      baseEnv = makeBaseEnv({ clone, tempHome });
      auth = tempHomeInfo.copied;
      if (arm === "with") {
        prep = await prepareWithArm({
          agent,
          clone,
          tempHome,
          muninnHome,
          binDir,
          baseEnv,
          seed: task.seed,
          cmdPath,
        });
        agentEnv = prep.env;
      } else {
        prep = prepareWithoutArm({ clone });
        agentEnv = baseEnv;
      }
    } else if (agent === "echo") {
      agentEnv = makeEchoEnv({ clone, arm, prompt: task.prompt });
      if (arm === "with") {
        prep = await prepareWithArm({
          agent,
          clone,
          tempHome,
          muninnHome,
          binDir,
          baseEnv: agentEnv,
          seed: task.seed,
          cmdPath,
        });
        agentEnv = prep.env;
      } else {
        prep = prepareWithoutArm({ clone });
      }
    } else {
      throw new Error(`unsupported agent: ${agent}`);
    }

    const finalized = await finalizeClone({
      dir: clone,
      message: "bench: prepare environment",
      forbiddenRefs: [task.solutionRef, task.baseRef].filter(Boolean),
    });

    const ndjsonPath = path.join(outDir, `${runId}.ndjson`);
    const stderrPath = path.join(outDir, `${runId}.stderr.log`);
    let agentRun;
    if (agent === "cmd") {
      agentRun = await runProcess({
        command: cmdPath ?? "cmd",
        args: cmdArgs({
          prompt: task.prompt,
          model: options.model,
          maxTurns: options.maxTurns ?? task.maxTurns ?? 60,
        }),
        cwd: clone,
        env: agentEnv,
        timeoutMs: options.timeoutMs ?? task.timeoutMs ?? 900_000,
        stdoutPath: ndjsonPath,
        stderrPath,
        capture: false,
        label: "cmd -p",
      });
    } else {
      agentRun = await runProcess({
        command: process.execPath,
        args: [path.join(benchRoot, "bench", "agents", "echo.mjs")],
        cwd: clone,
        env: agentEnv,
        timeoutMs: options.timeoutMs ?? 60_000,
        stdoutPath: ndjsonPath,
        stderrPath,
        capture: false,
        label: "echo agent",
      });
    }

    let parsed;
    if (fs.existsSync(ndjsonPath) && fs.statSync(ndjsonPath).size > 0) {
      parsed = parseNdjsonFile(ndjsonPath);
    } else {
      parsed = {
        status: "error",
        subtype: null,
        stopReason: null,
        finalText: null,
        durationMs: null,
        turns: 0,
        usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
        models: [],
        model: null,
        sessionId: null,
        systemPromptTokens: null,
        toolCalls: { count: 0, byName: {} },
        muninn: { mcpCalls: 0, cliCalls: 0, bootstrap: false, handoff: false, toolNames: [] },
        readsBeforeFirstEdit: { count: 0, paths: [], firstEditTool: null },
        eventTypes: {},
        eventCount: 0,
        malformedLines: 0,
        malformedExamples: [],
      };
    }

    const status = agentRun.timedOut
      ? "timeout"
      : agentRun.error
        ? "error"
        : parsed.status === "parsed" && parsed.subtype !== "error"
          ? "parsed"
          : "error";
    const notes = [];
    if (parsed.malformedLines > 0) {
      notes.push(`${parsed.malformedLines} malformed NDJSON line(s) ignored`);
    }
    if (parsed.subtype === "max_turns" || parsed.stopReason === "max_turns") {
      notes.push("agent hit --max-turns; the result line is still a valid parsed run");
    }
    if (agentRun.exitCode !== 0 && parsed.status === "parsed") {
      notes.push(`agent exited ${agentRun.exitCode} but emitted a result line`);
    }
    if (prep?.mcp && prep.mcp.wired === false) {
      notes.push("MCP wiring failed; the with arm fell back to the Muninn CLI rules");
    }
    if (prep?.seed?.verification && prep.seed.verification.ok === false) {
      notes.push("seed memory verification reported a problem");
    }

    const git = await gitStats({ dir: clone, baseline: finalized.baseline });
    let checkResult = { checks: [], checksPassed: 0, checksTotal: 0 };
    if (clone) {
      checkResult = await runChecks({
        task,
        taskDir,
        clone,
        outDir,
        runId,
        hostRepo: benchRoot,
        env: agentEnv,
      });
    }

    const observedModel = parsed.model ?? (agent === "echo" ? "echo" : null);
    const costUsd = costFor({
      pricing,
      model: observedModel ?? options.model,
      usage: parsed.usage,
    });
    const result = {
      schema: 1,
      runId,
      task: task.id,
      taskTitle: task.title ?? null,
      taskType: task.type ?? null,
      arm,
      agent,
      rep,
      modelRequested: agent === "echo" ? "echo" : options.model ?? null,
      modelObserved: observedModel,
      baseRef: task.baseRef,
      solutionRef: task.solutionRef ?? null,
      startedAt,
      finishedAt: nowIso(),
      wallMs: agentRun.wallMs,
      totalWallMs: Date.now() - start,
      status,
      exitCode: agentRun.exitCode,
      signal: agentRun.signal,
      timedOut: agentRun.timedOut,
      stopReason: parsed.stopReason,
      subtype: parsed.subtype,
      turns: parsed.turns,
      usage: parsed.usage,
      costUsd,
      toolCalls: parsed.toolCalls,
      muninn: parsed.muninn,
      readsBeforeFirstEdit: parsed.readsBeforeFirstEdit,
      git,
      checks: checkResult.checks,
      checksPassed: checkResult.checksPassed,
      checksTotal: checkResult.checksTotal,
      prep: {
        ...prepSummary(prep),
        authCopied: auth,
        tempHome: agent === "cmd" ? tempHome : null,
      },
      env: {
        node: process.version,
        platform: process.platform,
        arch: process.arch,
        cmdVersion: agent === "cmd" ? options.cmdVersion ?? null : null,
        pathHasMuninn: Boolean(findExecutable("muninn", agentEnv)),
        baseline: finalized.baseline,
        clone: keep ? clone : null,
      },
      notes,
      ndjsonPath,
      stderrPath,
      resultPath: path.join(outDir, `${runId}.json`),
      kept: keep,
    };
    writeJson(result.resultPath, result);
    return result;
  } catch (error) {
    const result = errorResult({
      task,
      arm,
      agent,
      rep,
      model: options.model,
      startedAt,
      error: error instanceof Error ? error.stack ?? error.message : String(error),
      outDir,
      runId,
    });
    return result;
  } finally {
    if (!keep) rmrf(runDir);
  }
}

export async function runBench({
  tasks,
  arms,
  agent,
  reps,
  options,
  hostRepo,
  workspace,
}) {
  const outDir = options.outDir;
  mkdirp(outDir);
  const taskOrder = tasks.map((task) => task.id);
  const workspaceDir = workspace ?? fs.mkdtempSync(path.join(os.tmpdir(), "muninn-bench-"));
  const needsNodeModules =
    agent === "cmd" ||
    tasks.some((task) => (task.checks ?? []).some((check) => check.type === "vitest"));
  let nodeModulesPath = null;
  let cache = null;
  let cmdPath = null;
  let version = null;
  try {
    if (needsNodeModules) {
      cache = prepareNodeModulesCache({ hostRepo, workspace: workspaceDir });
      nodeModulesPath = cache.path;
    }
    if (agent === "cmd") {
      cmdPath = findExecutable("cmd", process.env);
      if (!cmdPath) throw new Error('cmd is not in PATH; the "cmd" agent needs the Command Code CLI');
      version = await cmdVersion({ cmdPath, env: process.env });
    }
    const pricing = loadPricing(hostRepo);
    const results = [];
    for (const task of tasks) {
      for (let rep = 0; rep < reps; rep += 1) {
        const order = rep % 2 === 0 ? arms : [...arms].reverse();
        for (const arm of order) {
          const result = await runOne({
            task,
            taskDir: task.dir,
            hostRepo,
            arm,
            agent,
            rep,
            options: {
              ...options,
              pricing,
              cmdVersion: version,
              sourceHome: process.env.HOME,
            },
            workspace: workspaceDir,
            nodeModulesPath,
            cmdPath,
          });
          results.push(result);
          const checks =
            result.checksTotal > 0
              ? `${result.checksPassed}/${result.checksTotal} checks`
              : "no checks";
          console.log(
            `[${task.id}/${arm}/${agent}/r${rep}] ${result.status} · ${checks} · ${result.usage?.inputTokens ?? 0} in / ${result.usage?.outputTokens ?? 0} out · ${Math.round(
              (result.wallMs ?? 0) / 1000
            )}s`
          );
        }
      }
    }
    const summary = options.noSummary
      ? null
      : writeSummary({ outDir, taskOrder });
    return {
      results,
      summary,
      workspace: workspaceDir,
      cache,
      cmdPath,
      cmdVersion: version,
    };
  } finally {
    if (!options.keep) cleanupWorkspace(workspaceDir);
  }
}
