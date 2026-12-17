import fs from "node:fs";
import path from "node:path";
import { estimateCost } from "./ndjson.mjs";
import { mkdirp, runProcess, truncate } from "./util.mjs";

export function loadPricing(hostRepo) {
  const file = path.join(hostRepo, "bench", "pricing.json");
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function readVitestJson(file) {
  if (!fs.existsSync(file)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    return parsed;
  } catch {
    return null;
  }
}

function vitestTests(report) {
  if (!report) return [];
  const tests = [];
  for (const suite of report.testResults ?? []) {
    for (const assertion of suite.assertionResults ?? []) {
      tests.push({
        title: assertion.fullName ?? assertion.title ?? "(unnamed)",
        status: assertion.status ?? "unknown",
        failureMessages: (assertion.failureMessages ?? []).map((message) =>
          truncate(message, 4000)
        ),
      });
    }
  }
  return tests;
}

function vitestCounts(report) {
  if (!report) return null;
  return {
    total: Number(report.numTotalTests ?? 0),
    passed: Number(report.numPassedTests ?? 0),
    failed: Number(report.numFailedTests ?? 0),
    suites: Number(report.numTotalTestSuites ?? 0),
  };
}

export async function runChecks({
  task,
  taskDir,
  clone,
  outDir,
  runId,
  hostRepo,
  env,
}) {
  const checks = [];
  const vitest = path.join(hostRepo, "node_modules", "vitest", "vitest.mjs");
  const config = path.join(hostRepo, "bench", "lib", "vitest.config.mjs");
  const setup = path.join(hostRepo, "bench", "lib", "vitest-setup.ts");
  mkdirp(outDir);

  for (const check of task.checks ?? []) {
    const started = Date.now();
    const timeoutMs = check.timeoutMs ?? 120_000;
    const logPath = path.join(outDir, `${runId}.${check.id}.log`);

    if (check.type === "command" || check.script) {
      const script = path.join(taskDir, check.script);
      if (!fs.existsSync(script)) {
        const output = `check script not found: ${script}`;
        fs.writeFileSync(logPath, output, "utf8");
        checks.push({
          id: check.id,
          type: "command",
          status: "error",
          durationMs: Date.now() - started,
          exitCode: null,
          tests: [],
          output,
          logPath,
        });
        continue;
      }
      const result = await runProcess({
        command: process.execPath,
        args: [script],
        cwd: clone,
        env,
        timeoutMs,
        capture: true,
        label: `check ${check.id}`,
      });
      const output = truncate(`${result.stdout}${result.stderr}`, 16_000);
      fs.writeFileSync(logPath, output, "utf8");
      const status = result.timedOut
        ? "error"
        : result.error || result.exitCode !== 0
          ? "failed"
          : "passed";
      checks.push({
        id: check.id,
        type: "command",
        status,
        durationMs: Date.now() - started,
        exitCode: result.exitCode,
        timedOut: result.timedOut,
        tests: [],
        output,
        logPath,
      });
      continue;
    }

    if (check.type !== "vitest" || !check.file) {
      const output = `unsupported check definition: ${JSON.stringify(check)}`;
      fs.writeFileSync(logPath, output, "utf8");
      checks.push({
        id: check.id,
        type: check.type ?? "unknown",
        status: "error",
        durationMs: Date.now() - started,
        exitCode: null,
        tests: [],
        output,
        logPath,
      });
      continue;
    }

    const source = path.join(taskDir, check.file);
    if (!fs.existsSync(source)) {
      const output = `check file not found: ${source}`;
      fs.writeFileSync(logPath, output, "utf8");
      checks.push({
        id: check.id,
        type: "vitest",
        status: "error",
        durationMs: Date.now() - started,
        exitCode: null,
        tests: [],
        output,
        logPath,
      });
      continue;
    }
    const testDir = path.join(clone, "test");
    mkdirp(testDir);
    const targetName = `bench-hidden-${task.id}-${check.id}.test.ts`;
    const target = path.join(testDir, targetName);
    fs.copyFileSync(source, target);
    const reportPath = path.join(outDir, `${runId}.${check.id}.vitest.json`);
    const result = await runProcess({
      command: process.execPath,
      args: [
        vitest,
        "run",
        path.join("test", targetName),
        "--config",
        config,
        "--reporter=json",
        "--outputFile",
        reportPath,
      ],
      cwd: clone,
      env: {
        ...env,
        BENCH_CLONE_ROOT: clone,
        BENCH_HOST_SETUP: setup,
      },
      timeoutMs,
      capture: true,
      label: `vitest ${check.id}`,
    });
    const report = readVitestJson(reportPath);
    const counts = vitestCounts(report);
    const tests = vitestTests(report);
    const output = truncate(`${result.stdout}${result.stderr}`, 24_000);
    fs.writeFileSync(logPath, output, "utf8");
    const failed = (counts?.failed ?? 0) > 0 || (counts?.total ?? 0) === 0;
    const status = result.timedOut
      ? "error"
      : result.error || result.exitCode !== 0 || failed
        ? "failed"
        : "passed";
    checks.push({
      id: check.id,
      type: "vitest",
      status,
      durationMs: Date.now() - started,
      exitCode: result.exitCode,
      timedOut: result.timedOut,
      counts,
      tests,
      output,
      logPath,
      reportPath,
      hiddenTest: path.join("test", targetName),
    });
  }

  const passed = checks.filter((check) => check.status === "passed").length;
  return { checks, checksPassed: passed, checksTotal: checks.length };
}

export function costFor({ pricing, model, usage }) {
  if (!pricing || !model) return null;
  const entry = pricing[model] ?? pricing[model.split("/").at(-1)];
  return estimateCost(usage, entry);
}
