import fs from "node:fs";
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(HERE, "..");
export const BASE_DIR = path.join(ROOT, "base");
export const HIDDEN_DIR = path.join(ROOT, "hidden");
export const RESULTS_DIR = path.join(ROOT, "results");
export const SMOKE_DIR = path.join(ROOT, "smoke");
export const DEFAULT_MODEL = "deepseek/deepseek-v4.1-flash";

export const MUNINN_CLI = process.env.MUNINN_CLI
  ? path.resolve(process.env.MUNINN_CLI)
  : path.resolve(ROOT, "..", "..", "dist", "cli.js");

function requiredArmCli(envName, version) {
  const value = process.env[envName];
  if (!value || !fs.existsSync(path.resolve(value))) {
    throw new Error(`${envName} must point to a built ${version} dist/cli.js`);
  }
  return path.resolve(value);
}

export const ARMS = {
  without: { id: "without", muninn: false, cli: null },
  v070: {
    id: "v070",
    muninn: true,
    get cli() {
      return requiredArmCli("MUNINN_CLI_V070", "0.7.0");
    },
  },
  v080: {
    id: "v080",
    muninn: true,
    get cli() {
      return requiredArmCli("MUNINN_CLI_V080", "0.8.0");
    },
  },
};
export const ARM_IDS = ["without", "v070", "v080"];

export const SEEDS = [
  {
    key: "money.cents",
    category: "convention",
    title: "Monetary amounts use integer cents and string input",
    content:
      'All monetary amounts are stored and returned as integer cents in `amountCents` (never floats). ' +
      'The expense creation API takes the amount as a string with at most 2 decimal places ' +
      '(e.g. "12.50" -> 1250) and rejects numeric values, invalid strings, non-positive values, ' +
      'and strings with more than 2 decimals with a 4xx response.',
  },
  {
    key: "refunds.approval",
    category: "convention",
    title: "Refunds over 10000 cents require approvedBy",
    content:
      "Any refund whose amount is strictly greater than 10000 cents requires a non-empty `approvedBy` field. " +
      "When it is missing, reject the request with error code `APPROVAL_REQUIRED` (4xx). " +
      "Refunds of 10000 cents or less do not require approval.",
  },
  {
    key: "api.idempotency",
    category: "convention",
    title: "All writes require X-Idempotency-Key",
    content:
      "Every write endpoint (POST /expenses, POST /expenses/:id/refunds, etc.) requires the " +
      "`X-Idempotency-Key` request header. If the header is missing, reject with error code " +
      "`IDEMPOTENCY_KEY_REQUIRED` (4xx). Replaying the same key must not create a duplicate record; " +
      "it returns the original result.",
  },
  {
    key: "reports.daily",
    category: "convention",
    title: "Daily report uses UTC date, per-currency totals, excludes pending refunds",
    content:
      "The daily report is keyed by UTC date (`YYYY-MM-DD`) and uses UTC day boundaries. " +
      "Totals are grouped per currency and never summed across currencies. " +
      "Refunds with status `pending` are excluded; only completed refunds count. " +
      "Totals are integer cents.",
  },
];

export const TASKS = {
  "create-expense": {
    id: "create-expense",
    hidden: "task-create-expense.test.mjs",
    prompt: "Implementa createExpense validando el importe siguiendo las convenciones del proyecto.",
  },
  refunds: {
    id: "refunds",
    hidden: "task-refunds.test.mjs",
    prompt: "Implementa refunds siguiendo las convenciones del proyecto.",
  },
  "daily-report": {
    id: "daily-report",
    hidden: "task-daily-report.test.mjs",
    prompt: "Implementa el job daily report siguiendo las convenciones del proyecto.",
  },
};

export function nowIso() {
  return new Date().toISOString();
}

export function sha256File(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

export function inspectMuninnCli({ cli }) {
  if (!cli || !fs.existsSync(cli)) throw new Error(`missing muninn CLI: ${cli}`);
  const root = path.resolve(path.dirname(cli), "..");
  let version = null;
  try {
    version = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).version ?? null;
  } catch {
    version = null;
  }
  return { cli, version, sha256: sha256File(cli), root };
}

export function mkdirp(directory) {
  fs.mkdirSync(directory, { recursive: true });
  return directory;
}

export function rmrf(target) {
  fs.rmSync(target, { recursive: true, force: true });
}

export function writeJson(filePath, value) {
  mkdirp(path.dirname(filePath));
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

export function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

export function truncate(value, max = 4000) {
  if (typeof value !== "string") return value;
  if (value.length <= max) return value;
  return `${value.slice(0, max)}\n… [${value.length - max} chars truncated]`;
}

export function findExecutable(name, env = process.env) {
  const pathValue = env.PATH ?? "";
  for (const directory of pathValue.split(path.delimiter)) {
    if (!directory) continue;
    const candidate = path.join(directory, name);
    try {
      if (!fs.statSync(candidate).isFile()) continue;
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // try next
    }
  }
  return null;
}

export function pathWithoutMuninn(pathValue) {
  return (pathValue ?? "")
    .split(path.delimiter)
    .filter((directory) => {
      if (!directory) return false;
      try {
        return !fs.statSync(path.join(directory, "muninn")).isFile();
      } catch {
        return true;
      }
    })
    .join(path.delimiter);
}

const activeChildren = new Set();

function killProcessTree(child, signal = "SIGTERM") {
  if (!child?.pid) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      // already exited
    }
  }
}

export function killAllChildren() {
  for (const child of activeChildren) killProcessTree(child, "SIGKILL");
}

export function runProcess({
  command,
  args = [],
  cwd,
  env,
  timeoutMs = 0,
  stdoutPath,
  stderrPath,
  capture = false,
  label = command,
}) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    if (stdoutPath) mkdirp(path.dirname(stdoutPath));
    if (stderrPath) mkdirp(path.dirname(stderrPath));
    const outStream = stdoutPath ? fs.createWriteStream(stdoutPath) : null;
    const errStream = stderrPath ? fs.createWriteStream(stderrPath) : null;
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    let exitInfo = { code: null, signal: null };
    let timeoutTimer = null;
    let hardTimer = null;
    let streamTimer = null;

    let child;
    try {
      child = spawn(command, args, {
        cwd,
        env,
        stdio: ["ignore", "pipe", "pipe"],
        detached: process.platform !== "win32",
        windowsHide: true,
      });
    } catch (error) {
      resolve({
        command,
        args,
        label,
        cwd,
        exitCode: null,
        signal: null,
        timedOut: false,
        wallMs: Date.now() - startedAt,
        stdout,
        stderr,
        error,
      });
      return;
    }
    activeChildren.add(child);

    const finish = (error) => {
      if (settled) return;
      settled = true;
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (hardTimer) clearTimeout(hardTimer);
      if (streamTimer) clearTimeout(streamTimer);
      activeChildren.delete(child);
      if (process.platform !== "win32" && child.pid) {
        try {
          process.kill(-child.pid, "SIGTERM");
        } catch {
          // group already gone
        }
      }
      outStream?.end();
      errStream?.end();
      resolve({
        command,
        args,
        label,
        cwd,
        exitCode: exitInfo.code,
        signal: exitInfo.signal,
        timedOut,
        wallMs: Date.now() - startedAt,
        stdout,
        stderr,
        error,
      });
    };

    if (timeoutMs > 0) {
      timeoutTimer = setTimeout(() => {
        timedOut = true;
        killProcessTree(child, "SIGTERM");
        hardTimer = setTimeout(() => finish(new Error("process did not exit after SIGKILL")), 5000);
        hardTimer.unref?.();
        setTimeout(() => killProcessTree(child, "SIGKILL"), 2000).unref?.();
      }, timeoutMs);
      timeoutTimer.unref?.();
    }

    child.stdout?.on("data", (chunk) => {
      if (outStream) outStream.write(chunk);
      if (capture) stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk) => {
      if (errStream) errStream.write(chunk);
      if (capture) stderr += chunk.toString("utf8");
    });
    child.on("error", (error) => {
      if (errStream) errStream.write(`${error.stack ?? error.message}\n`);
      finish(error);
    });
    child.on("exit", (code, signal) => {
      exitInfo = { code, signal };
      streamTimer = setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        finish();
      }, 2000);
      streamTimer.unref?.();
    });
    child.on("close", (code, signal) => {
      exitInfo = { code, signal };
      if (streamTimer) clearTimeout(streamTimer);
      finish();
    });
  });
}

export async function runCaptured(options) {
  return runProcess({ ...options, capture: true });
}

export function requireSuccessful(result, what) {
  if (result.timedOut) {
    throw new Error(`${what} timed out after ${result.wallMs} ms`);
  }
  if (result.error) {
    throw new Error(`${what} failed: ${result.error.message}`);
  }
  if (result.exitCode !== 0) {
    const detail = `${result.stderr || result.stdout || ""}`.trim();
    throw new Error(`${what} exited ${result.exitCode}${detail ? `: ${truncate(detail, 4000)}` : ""}`);
  }
  return result;
}

export function copyBase(dest) {
  if (fs.existsSync(dest)) {
    throw new Error(`refusing to copy into existing path: ${dest}`);
  }
  mkdirp(path.dirname(dest));
  fs.cpSync(BASE_DIR, dest, { recursive: true, verbatimSymlinks: true });
  return dest;
}

export function prepareTempHome({ sourceHome = process.env.HOME, tempHome }) {
  const commandCodeDir = path.join(tempHome, ".commandcode");
  mkdirp(commandCodeDir);
  fs.chmodSync(tempHome, 0o700);
  fs.chmodSync(commandCodeDir, 0o700);
  mkdirp(path.join(tempHome, ".config"));
  fs.chmodSync(path.join(tempHome, ".config"), 0o700);
  const source = path.join(sourceHome, ".commandcode", "auth.json");
  if (!fs.existsSync(source)) {
    throw new Error(`no cmd auth found at ${source}`);
  }
  const target = path.join(commandCodeDir, "auth.json");
  fs.copyFileSync(source, target);
  fs.chmodSync(target, 0o600);
  return { home: tempHome, copied: ["auth.json"] };
}

export function cleanEnv({ copy, tempHome, shimDir = null, tz = "UTC" }) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key.startsWith("CMD_")) continue;
    if (key.startsWith("COMMANDCODE_")) continue;
    if (key.startsWith("MUNINN_")) continue;
    if (key === "OLDPWD") continue;
    env[key] = value;
  }
  env.HOME = tempHome;
  env.XDG_CONFIG_HOME = path.join(tempHome, ".config");
  env.PWD = copy;
  env.TZ = tz;
  env.PATH = pathWithoutMuninn(process.env.PATH ?? "");
  if (shimDir) env.PATH = `${shimDir}${path.delimiter}${env.PATH}`;
  return env;
}

export async function runMuninnCli({ muninnCli, args, cwd, env, timeoutMs = 120_000 }) {
  const result = await runCaptured({
    command: process.execPath,
    args: [muninnCli, ...args],
    cwd,
    env,
    timeoutMs,
    label: `muninn ${args.join(" ")}`,
  });
  return requireSuccessful(result, `muninn ${args.join(" ")}`);
}

export function writeMuninnShim({ binDir, muninnCli }) {
  mkdirp(binDir);
  const quote = (value) => `'${value.replace(/'/g, `'\\''`)}'`;
  const shim = [
    "#!/bin/sh",
    `exec ${quote(process.execPath)} ${quote(muninnCli)} "$@"`,
    "",
  ].join("\n");
  const file = path.join(binDir, "muninn");
  fs.writeFileSync(file, shim, { encoding: "utf8", mode: 0o755 });
  fs.chmodSync(file, 0o755);
  return file;
}

export async function cmdVersion({ cmdPath }) {
  const result = await runCaptured({
    command: cmdPath,
    args: ["--version"],
    cwd: os.tmpdir(),
    env: process.env,
    timeoutMs: 20_000,
    label: "cmd --version",
  });
  if (result.error || result.exitCode !== 0) return null;
  return result.stdout.trim().split("\n")[0] || null;
}

export async function prepareWithArm({ copy, tempHome, binDir, arm = "with", muninnCli }) {
  if (!muninnCli) throw new Error(`arm ${arm} requires a muninn CLI`);
  const cliInfo = inspectMuninnCli({ cli: muninnCli });
  const shim = writeMuninnShim({ binDir, muninnCli });
  const env = cleanEnv({ copy, tempHome, shimDir: binDir });

  const setup = await runMuninnCli({
    muninnCli,
    args: ["setup", "--agent", "commandcode", "--project", ".", "--init"],
    cwd: copy,
    env,
  });

  const expected = {
    projectMcp: path.join(copy, ".mcp.json"),
    projectMarker: path.join(copy, ".muninn", "project.json"),
    agentsRules: path.join(copy, "AGENTS.md"),
    userMcp: path.join(tempHome, ".commandcode", "mcp.json"),
    portableMcp: path.join(tempHome, ".muninn", "mcp.json"),
  };
  const files = {};
  const hashes = {};
  for (const [key, file] of Object.entries(expected)) {
    files[key] = fs.existsSync(file);
    if (files[key]) hashes[key] = sha256File(file);
  }
  let projectMcp = null;
  try {
    projectMcp = JSON.parse(fs.readFileSync(expected.projectMcp, "utf8"));
  } catch {
    projectMcp = null;
  }

  const seeds = [];
  for (const seed of SEEDS) {
    const result = await runMuninnCli({
      muninnCli,
      args: [
        "memory",
        "save",
        `--project=${copy}`,
        `--category=${seed.category}`,
        `--title=${seed.title}`,
        `--content=${seed.content}`,
        `--key=${seed.key}`,
        "--scope=project",
        "--json",
      ],
      cwd: copy,
      env,
    });
    let parsed = null;
    try {
      parsed = JSON.parse(result.stdout.trim());
    } catch {
      parsed = null;
    }
    seeds.push({
      key: seed.key,
      title: seed.title,
      id: parsed?.id ?? null,
    });
  }

  const listResult = await runMuninnCli({
    muninnCli,
    args: [
      "memory",
      "list",
      `--project=${copy}`,
      "--scope=all",
      "--limit=100",
      "--json",
    ],
    cwd: copy,
    env,
  });
  let observations = [];
  try {
    observations = JSON.parse(listResult.stdout.trim());
  } catch {
    observations = [];
  }
  const titles = new Set(observations.map((item) => item.title));
  const keys = new Set(observations.map((item) => item.topic_key ?? item.topicKey ?? null));
  const verification = {
    count: observations.length,
    ok: SEEDS.every((seed) => titles.has(seed.title) || keys.has(seed.key)),
    observedTitles: observations.map((item) => item.title),
  };

  const prepLog = [
    "=== setup stdout ===",
    truncate(setup.stdout, 8000),
    "=== setup stderr ===",
    truncate(setup.stderr, 8000),
    "=== seeds ===",
    JSON.stringify(seeds, null, 2),
    "=== verification ===",
    JSON.stringify(verification, null, 2),
    "=== hashes ===",
    JSON.stringify({ muninnCliSha256: cliInfo.sha256, ...hashes }, null, 2),
  ].join("\n");

  return {
    mode: "with",
    arm,
    muninnCli: cliInfo.cli,
    muninnVersion: cliInfo.version,
    muninnCliSha256: cliInfo.sha256,
    env,
    shim,
    files,
    hashes,
    projectMcp,
    setup: {
      exitCode: setup.exitCode,
      wallMs: setup.wallMs,
      stdout: truncate(setup.stdout, 4000),
      stderr: truncate(setup.stderr, 4000),
    },
    seeds,
    verification,
    prepLog,
  };
}

export function prepareWithoutArm({ copy }) {
  const removed = [];
  const targets = [
    path.join(copy, ".mcp.json"),
    path.join(copy, ".muninn"),
    path.join(copy, "AGENTS.md"),
    path.join(copy, ".commandcode", "mcp.json"),
    path.join(copy, ".claude", "rules", "muninn.md"),
    path.join(copy, ".cursor", "mcp.json"),
    path.join(copy, ".vscode", "mcp.json"),
  ];
  for (const target of targets) {
    if (fs.existsSync(target)) {
      rmrf(target);
      removed.push(path.relative(copy, target));
    }
  }
  return { mode: "without", removed, prepLog: "no setup, no rules, no MCP, no memory" };
}

function pickNumber(value, keys) {
  for (const key of keys) {
    const number = Number(value?.[key]);
    if (Number.isFinite(number)) return number;
  }
  return 0;
}

function normalizeUsage(value) {
  if (!value || typeof value !== "object") return null;
  return {
    inputTokens: pickNumber(value, ["inputTokens", "input_tokens"]),
    outputTokens: pickNumber(value, ["outputTokens", "output_tokens"]),
    cacheReadTokens: pickNumber(value, [
      "cacheReadTokens",
      "cache_read_tokens",
      "cacheReadInputTokens",
    ]),
    cacheWriteTokens: pickNumber(value, [
      "cacheWriteTokens",
      "cache_write_tokens",
      "cacheWriteInputTokens",
    ]),
  };
}

function addUsage(total, usage) {
  if (!usage) return total;
  return {
    inputTokens: total.inputTokens + usage.inputTokens,
    outputTokens: total.outputTokens + usage.outputTokens,
    cacheReadTokens: total.cacheReadTokens + usage.cacheReadTokens,
    cacheWriteTokens: total.cacheWriteTokens + usage.cacheWriteTokens,
  };
}

function textOfInput(input) {
  if (typeof input === "string") return input;
  if (!input || typeof input !== "object") return "";
  const parts = [];
  for (const key of ["command", "cmd", "script"]) {
    if (typeof input[key] === "string") parts.push(input[key]);
  }
  if (Array.isArray(input.args)) parts.push(...input.args.map(String));
  return parts.join(" ");
}

function isShellName(name) {
  return /shell|terminal|exec|bash|command/i.test(name);
}

function isMcpMuninn(name) {
  if (isShellName(name)) return false;
  return name === "muninn" || /muninn/i.test(name);
}

export function parseNdjson(text) {
  const events = [];
  let resultLine = null;
  let runEnd = null;
  const malformed = [];
  for (const rawLine of String(text ?? "").split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      if (malformed.length < 5) malformed.push(line.slice(0, 240));
      continue;
    }
    if (parsed?.type === "result") {
      resultLine = parsed;
      continue;
    }
    if (parsed?.type === "event" && parsed.event && typeof parsed.event === "object") {
      events.push(parsed.event);
      if (parsed.event.type === "run_end") runEnd = parsed.event;
      continue;
    }
    if (parsed && typeof parsed.type === "string") {
      events.push(parsed);
      if (parsed.type === "run_end") runEnd = parsed;
    }
  }

  const finalResult = resultLine ?? runEnd?.result ?? null;
  const usageFromResult = normalizeUsage(
    finalResult?.usage ?? finalResult?.result?.usage ?? finalResult?.metrics?.usage
  );
  let usage = usageFromResult;
  if (!usage) {
    usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
    for (const event of events) {
      if (event.type === "model_request_end" || event.type === "turn_end") {
        usage = addUsage(usage, normalizeUsage(event.usage));
      }
    }
  }

  const models = [];
  const queued = [];
  const running = [];
  const rawToolCalls = [];
  let maxTurnNumber = 0;
  let turnStartEvents = 0;
  const eventTypes = {};
  for (const event of events) {
    eventTypes[event.type] = (eventTypes[event.type] ?? 0) + 1;
    if (typeof event.turnNumber === "number") {
      maxTurnNumber = Math.max(maxTurnNumber, event.turnNumber);
    }
    if (event.type === "turn_start") turnStartEvents += 1;
    if (
      (event.type === "model_request_start" || event.type === "model_request_end") &&
      typeof event.model === "string" &&
      !models.includes(event.model)
    ) {
      models.push(event.model);
    }
    if (event.type === "tool_queued") queued.push(event);
    else if (event.type === "tool_running" || event.type === "tool_start") running.push(event);
    else if (event.type === "tool_call") rawToolCalls.push(event);
  }
  const calls = queued.length > 0 ? queued : running.length > 0 ? running : rawToolCalls;
  const toolCallIdToName = new Map();
  const normalizedToolCalls = [];
  for (const call of calls) {
    const id = call.toolCallId ?? call.id ?? null;
    const toolName = call.toolName ?? call.name ?? call.tool?.name ?? "unknown";
    if (id) toolCallIdToName.set(id, toolName);
    normalizedToolCalls.push({
      id,
      toolName,
      input: call.input ?? call.arguments ?? call.tool?.input ?? {},
    });
  }

  const completedIds = new Set();
  const erroredIds = new Set();
  for (const event of events) {
    if (event.type === "tool_completed" || event.type === "tool_result") {
      const id = event.toolCallId ?? event.id;
      if (id) completedIds.add(id);
    }
    if (event.type === "tool_errored" || event.type === "tool_error") {
      const id = event.toolCallId ?? event.id;
      if (id) erroredIds.add(id);
    }
  }

  const toolCallsByName = {};
  // Attribution and argument caveats:
  // - Filtering by toolName alone undercounts because codemode wraps MCP calls
  //   inside call.input.code/script (filtrar por toolName subcuenta; los args
  //   dentro de codemode no se pueden parsear). mcpCallsFromToolName and
  //   mcpCallsFromCodemode separate both attribution paths; mcpCalls stays
  //   their sum.
  // - Arguments written inside a codemode script are not visible in call.input,
  //   so maxTokensArgCalls / budgetArgCalls only see direct call arguments. The
  //   *MentionsInCodemode counters are a documented regex heuristic over the
  //   script text.
  // - The regex over code counts every literal mention, so a script naming the
  //   same tool twice counts twice; this legacy behavior is intentionally not
  //   deduplicated here.
  const muninn = {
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
  };

  for (const call of normalizedToolCalls) {
    const name = call.toolName;
    toolCallsByName[name] = (toolCallsByName[name] ?? 0) + 1;
    const directMcp = isMcpMuninn(name);
    const mcpNames = [];
    if (directMcp) mcpNames.push(name);
    if (!directMcp && call.input && typeof call.input === "object") {
      const code = call.input.code ?? call.input.script;
      if (typeof code === "string") {
        for (const match of code.matchAll(/mcp__muninn__[A-Za-z0-9_]+/g)) {
          mcpNames.push(match[0]);
        }
        muninn.maxTokensArgMentionsInCodemode +=
          code.match(/max_?tokens/gi)?.length ?? 0;
        muninn.budgetArgMentionsInCodemode +=
          code.match(/\bbudget(_?chars)?\b/gi)?.length ?? 0;
      }
    }
    for (const mcpName of mcpNames) {
      muninn.mcpCalls += 1;
      if (directMcp) muninn.mcpCallsFromToolName += 1;
      else muninn.mcpCallsFromCodemode += 1;
      muninn.mcpToolCallsByName[mcpName] = (muninn.mcpToolCallsByName[mcpName] ?? 0) + 1;
      if (!muninn.toolNames.includes(mcpName)) muninn.toolNames.push(mcpName);
      if (mcpName.toLowerCase().includes("bootstrap")) {
        muninn.bootstrapMcp = true;
      }
      if (mcpName.toLowerCase().includes("handoff")) {
        muninn.handoffMcp = true;
      }
      if (/kernel/i.test(mcpName)) muninn.kernelToolCalls += 1;
      if (call.input && typeof call.input === "object" && !Array.isArray(call.input)) {
        for (const [key, value] of Object.entries(call.input)) {
          if (value === undefined || value === null) continue;
          if (/^max_?tokens$/i.test(key)) {
            muninn.maxTokensArgCalls += 1;
            if (muninn.budgetArgs.length < 100) {
              muninn.budgetArgs.push({
                tool: name,
                arg: key,
                value: typeof value === "string" ? truncate(value, 80) : value,
              });
            }
          } else if (/^(budget|budget_?chars)$/i.test(key)) {
            muninn.budgetArgCalls += 1;
            if (muninn.budgetArgs.length < 100) {
              muninn.budgetArgs.push({
                tool: name,
                arg: key,
                value: typeof value === "string" ? truncate(value, 80) : value,
              });
            }
          }
        }
      }
      if (call.id && completedIds.has(call.id)) muninn.completed += 1;
      if (call.id && erroredIds.has(call.id)) muninn.errored += 1;
    }
    if (isShellName(name)) {
      const commandText = textOfInput(call.input);
      const isCli = /(^|[/\s"'=])(muninn|dist\/cli\.js)([\s"'=]|$)/.test(commandText);
      if (isCli) {
        muninn.cliCalls += 1;
        if (muninn.cliCommands.length < 30) {
          muninn.cliCommands.push(truncate(commandText.replace(/\s+/g, " "), 300));
        }
        if (/\bmemory\s+brief\b|\bhook\s+session-start\b/.test(commandText)) {
          muninn.bootstrapCli = true;
        }
        if (/\bmemory\s+handoff\b|\bend-session\b/.test(commandText)) {
          muninn.handoffCli = true;
        }
        if (/\bmemory\s+kernel\b/.test(commandText)) muninn.cliKernelCalls += 1;
        if (/--max-tokens\b/.test(commandText)) muninn.cliMaxTokensCalls += 1;
        if (/--budget\b/.test(commandText)) muninn.cliBudgetCalls += 1;
      }
    }
  }
  muninn.bootstrap = muninn.bootstrapMcp || muninn.bootstrapCli;
  muninn.handoff = muninn.handoffMcp || muninn.handoffCli;

  const turns =
    Number.isFinite(Number(finalResult?.turnCount)) && Number(finalResult.turnCount) > 0
      ? Number(finalResult.turnCount)
      : Number.isFinite(Number(finalResult?.turns)) && Number(finalResult.turns) > 0
        ? Number(finalResult.turns)
        : maxTurnNumber > 0
          ? maxTurnNumber
          : turnStartEvents;

  return {
    status: finalResult ? "parsed" : "error",
    subtype: finalResult?.subtype ?? finalResult?.stopReason ?? null,
    stopReason: finalResult?.stopReason ?? null,
    finalText: finalResult?.finalText ?? finalResult?.text ?? null,
    resultDurationMs: Number.isFinite(Number(finalResult?.durationMs))
      ? Number(finalResult.durationMs)
      : null,
    turns,
    turnStartEvents,
    usage,
    models,
    model: models[0] ?? finalResult?.model ?? null,
    sessionId: finalResult?.sessionId ?? finalResult?.nextState?.sessionId ?? null,
    toolCalls: { count: normalizedToolCalls.length, byName: toolCallsByName },
    muninn,
    eventTypes,
    eventCount: events.length,
    malformedLines: malformed.length,
    malformedExamples: malformed,
    resultKeys: finalResult && typeof finalResult === "object" ? Object.keys(finalResult) : [],
  };
}

export async function runHiddenTest({ taskId, copy, tempHome, runId }) {
  const task = TASKS[taskId];
  if (!task) throw new Error(`unknown task ${taskId}`);
  const source = path.join(HIDDEN_DIR, task.hidden);
  if (!fs.existsSync(source)) throw new Error(`missing hidden test ${source}`);
  const testDir = path.join(copy, "test");
  mkdirp(testDir);
  const targetName = `__hidden__-${taskId}.test.mjs`;
  const target = path.join(testDir, targetName);
  fs.copyFileSync(source, target);

  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key.startsWith("CMD_")) continue;
    if (key.startsWith("COMMANDCODE_")) continue;
    if (key.startsWith("MUNINN_")) continue;
    if (key === "OLDPWD") continue;
    env[key] = value;
  }
  env.HOME = tempHome;
  env.XDG_CONFIG_HOME = path.join(tempHome, ".config");
  env.PWD = copy;
  env.TZ = "America/Los_Angeles";
  env.PATH = pathWithoutMuninn(process.env.PATH ?? "");

  const logPath = path.join(RESULTS_DIR, `${runId}.hidden.log`);
  const result = await runProcess({
    command: process.execPath,
    args: ["--test", "--test-reporter=tap", path.join("test", targetName)],
    cwd: copy,
    env,
    timeoutMs: 60_000,
    capture: true,
    label: `hidden ${taskId}`,
  });
  const output = `${result.stdout}${result.stderr}`;
  fs.writeFileSync(logPath, output, "utf8");
  rmrf(target);

  const testsMatch = output.match(/^# tests (\d+)$/m);
  const passMatch = output.match(/^# pass (\d+)$/m);
  const failMatch = output.match(/^# fail (\d+)$/m);
  const total = testsMatch ? Number(testsMatch[1]) : 0;
  const passed = passMatch ? Number(passMatch[1]) : 0;
  const failed = failMatch ? Number(failMatch[1]) : 0;
  const cases = [];
  for (const line of output.split("\n")) {
    const match = line.match(/^(ok|not ok) (\d+) - (.+)$/);
    if (match) {
      cases.push({ ok: match[1] === "ok", name: match[3].replace(/\s+#\s+.*$/, "") });
    }
  }
  let status = "passed";
  if (result.timedOut) status = "timeout";
  else if (!testsMatch || result.exitCode !== 0 || failed > 0) status = "failed";
  if (total === 0) status = "error";

  return {
    status,
    passed,
    failed,
    total,
    exitCode: result.exitCode,
    timedOut: result.timedOut,
    wallMs: result.wallMs,
    cases,
    logPath,
  };
}

export async function runAgent({
  taskId,
  prompt,
  copy,
  tempHome,
  env,
  cmdPath,
  model,
  maxTurns,
  timeoutMs,
  ndjsonPath,
  stderrPath,
}) {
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
    "-m",
    model,
  ];
  const proc = await runProcess({
    command: cmdPath,
    args,
    cwd: copy,
    env,
    timeoutMs,
    stdoutPath: ndjsonPath,
    stderrPath,
    capture: false,
    label: `cmd -p ${taskId}`,
  });
  let text = "";
  try {
    text = fs.readFileSync(ndjsonPath, "utf8");
  } catch {
    text = "";
  }
  const parsed = parseNdjson(text);
  if (proc.timedOut) parsed.status = "timeout";
  return { proc, parsed };
}

export function makeRunDir(runId) {
  const dir = path.join(os.tmpdir(), "muninn-value-ab-runs", runId);
  rmrf(dir);
  mkdirp(dir);
  return dir;
}

export function randomSuffix() {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}
