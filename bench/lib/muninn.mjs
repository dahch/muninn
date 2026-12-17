import fs from "node:fs";
import path from "node:path";
import { findExecutable, mkdirp, requireSuccessful, rmrf, runCaptured, runProcess, truncate } from "./util.mjs";
import { stripMuninnRules } from "./clone.mjs";

export async function prepareNodeModulesCache({ hostRepo, workspace }) {
  const source = path.join(hostRepo, "node_modules");
  if (!fs.existsSync(source)) {
    throw new Error(
      `host node_modules is missing at ${source}; run "npm ci" in the repository before the benchmark`
    );
  }
  const destination = path.join(workspace, "node_modules");
  if (fs.existsSync(destination)) {
    return { path: destination, copied: false, copyMs: 0 };
  }
  const started = Date.now();
  try {
    fs.cpSync(source, destination, {
      recursive: true,
      force: true,
      dereference: false,
      verbatimSymlinks: true,
    });
  } catch (error) {
    throw new Error(`could not copy node_modules into the benchmark workspace: ${error.message}`);
  }
  return { path: destination, copied: true, copyMs: Date.now() - started };
}

export function linkNodeModules({ clone, nodeModulesPath }) {
  if (!nodeModulesPath) return null;
  const link = path.join(clone, "node_modules");
  if (fs.existsSync(link) || fs.lstatSync(link, { throwIfNoEntry: false })) {
    rmrf(link);
  }
  fs.symlinkSync(nodeModulesPath, link, "dir");
  return link;
}

export function prepareTempHome({ sourceHome, tempHome }) {
  const commandCodeDir = path.join(tempHome, ".commandcode");
  mkdirp(commandCodeDir);
  fs.chmodSync(tempHome, 0o700);
  fs.chmodSync(commandCodeDir, 0o700);
  fs.mkdirSync(path.join(tempHome, ".config"), { recursive: true, mode: 0o700 });
  const copied = [];
  const sourceDir = path.join(sourceHome, ".commandcode");
  for (const name of ["auth.json", "config.json"]) {
    const source = path.join(sourceDir, name);
    if (!fs.existsSync(source)) continue;
    const target = path.join(commandCodeDir, name);
    fs.copyFileSync(source, target);
    fs.chmodSync(target, 0o600);
    copied.push(name);
  }
  if (!copied.includes("auth.json")) {
    throw new Error(
      `no cmd auth found at ${path.join(sourceDir, "auth.json")}; run "cmd login" first`
    );
  }
  return { home: tempHome, copied };
}

export async function runMuninnCli({ clone, args, env, timeoutMs = 120_000 }) {
  const result = await runCaptured({
    command: process.execPath,
    args: [path.join(clone, "dist", "cli.js"), ...args],
    cwd: clone,
    env,
    timeoutMs,
    label: `muninn ${args.join(" ")}`,
  });
  return requireSuccessful(result, `muninn ${args.join(" ")}`);
}

export async function buildMuninn({ clone, env, timeoutMs = 240_000 }) {
  const npm = findExecutable("npm", env) ?? "npm";
  const started = Date.now();
  const result = await runCaptured({
    command: npm,
    args: ["run", "build"],
    cwd: clone,
    env,
    timeoutMs,
    label: "npm run build",
  });
  requireSuccessful(result, "npm run build");
  return {
    buildMs: Date.now() - started,
    stdout: truncate(result.stdout, 4000),
    stderr: truncate(result.stderr, 4000),
  };
}

export async function installRules({ clone, tempHome, env }) {
  const result = await runMuninnCli({
    clone,
    args: [
      "setup",
      "--agent",
      "commandcode",
      "--components",
      "rules",
      "--project",
      clone,
      "--home",
      tempHome,
    ],
    env,
  });
  return { stdout: truncate(result.stdout, 4000), stderr: truncate(result.stderr, 4000) };
}

export async function wireMcp({ clone, env, cmdPath }) {
  // Absolute node + clone dist: the MCP client may not inherit the shim PATH,
  // and an absolute command is the configuration that was verified to load the
  // project server with --yolo. The shim remains for the agent's shell CLI.
  const entry = JSON.stringify({
    command: process.execPath,
    args: [
      path.join(clone, "dist", "cli.js"),
      "mcp",
      "run",
      "--project",
      clone,
    ],
  });
  const result = await runCaptured({
    command: cmdPath ?? "cmd",
    args: ["mcp", "add-json", "muninn", entry, "-s", "project"],
    cwd: clone,
    env,
    timeoutMs: 60_000,
    label: "cmd mcp add-json",
  });
  if (result.timedOut || result.error || result.exitCode !== 0) {
    return {
      wired: false,
      error: truncate(result.stderr || result.stdout || result.error?.message || "unknown error", 2000),
    };
  }
  return { wired: true, path: path.join(clone, ".mcp.json") };
}

export function appendCliFallbackRules({ clone }) {
  const file = path.join(clone, "AGENTS.md");
  const note = [
    "<!-- muninn:cli-fallback:start -->",
    "## Muninn CLI (MCP unavailable in this run)",
    "",
    "The Muninn MCP server is not wired in this run. Use the `muninn` CLI:",
    "",
    "- `muninn memory brief --project .` for the session brief.",
    '- `muninn memory search "<query>" --project .` for decisions and conventions.',
    "- `muninn memory save --category <cat> --title <t> --content <c> --key <key>` to record a decision.",
    "- `muninn memory save ... --supersedes <key>` to replace an active key without deleting history.",
    "- `muninn memory list --history <key> --project .` to inspect a version chain.",
    "- `muninn timeline --project . --json` for chronological activity.",
    "- `muninn graph <relation> <symbol|file> --project .` for the code graph.",
    "- `muninn check [files...] --project .` to verify TypeScript contracts.",
    "",
    "<!-- muninn:cli-fallback:end -->",
    "",
  ].join("\n");
  fs.appendFileSync(file, note, "utf8");
  return note;
}

export function writeMuninnShim({ binDir, clone }) {
  mkdirp(binDir);
  const quote = (value) => `'${value.replace(/'/g, `'\\''`)}'`;
  const shim = [
    "#!/bin/sh",
    `exec ${quote(process.execPath)} ${quote(path.join(clone, "dist", "cli.js"))} "$@"`,
    "",
  ].join("\n");
  const file = path.join(binDir, "muninn");
  fs.writeFileSync(file, shim, { encoding: "utf8", mode: 0o755 });
  fs.chmodSync(file, 0o755);
  return file;
}

export async function seedMemory({ clone, muninnHome, seed, env }) {
  mkdirp(muninnHome);
  const cliEnv = { ...env, MUNINN_HOME: muninnHome };
  await runMuninnCli({
    clone,
    args: ["memory", "init", "--project", clone],
    env: cliEnv,
  });

  const saved = [];
  for (const entry of seed ?? []) {
    if (entry.kind === "observation") {
      const args = [
        "memory",
        "save",
        `--project=${clone}`,
        `--category=${entry.category}`,
        `--title=${entry.title}`,
        `--content=${entry.content}`,
        "--json",
      ];
      if (entry.key) args.push(`--key=${entry.key}`);
      if (entry.scope) args.push(`--scope=${entry.scope}`);
      const result = await runMuninnCli({ clone, args, env: cliEnv });
      let parsed = null;
      try {
        parsed = JSON.parse(result.stdout.trim());
      } catch {
        parsed = null;
      }
      saved.push({
        kind: "observation",
        key: entry.key ?? parsed?.topic_key ?? null,
        title: entry.title,
        id: parsed?.id ?? null,
      });
    } else if (entry.kind === "handoff") {
      const args = [
        "memory",
        "handoff",
        `--goal=${entry.goal}`,
        `--state=${entry.state}`,
      ];
      await runMuninnCli({ clone, args, env: cliEnv });
      saved.push({ kind: "handoff", goal: entry.goal });
    } else {
      throw new Error(`unknown seed kind: ${String(entry.kind)}`);
    }
  }

  const verification = { attempted: true, ok: true, note: null, observed: [] };
  try {
    const list = await runMuninnCli({
      clone,
      args: [
        "memory",
        "list",
        `--project=${clone}`,
        "--scope=all",
        "--limit=100",
        "--json",
      ],
      env: cliEnv,
    });
    const observations = JSON.parse(list.stdout.trim());
    const titles = new Set(observations.map((item) => item.title));
    for (const entry of seed ?? []) {
      if (entry.kind === "observation") {
        verification.observed.push({ title: entry.title, present: titles.has(entry.title) });
        if (!titles.has(entry.title)) verification.ok = false;
      }
    }
    const brief = await runMuninnCli({
      clone,
      args: ["memory", "brief", `--project=${clone}`, "--budget=all"],
      env: cliEnv,
    });
    for (const entry of seed ?? []) {
      if (entry.kind === "handoff" && !brief.stdout.includes(entry.goal)) {
        verification.ok = false;
        verification.observed.push({ kind: "handoff", goal: entry.goal, present: false });
      }
    }
  } catch (error) {
    verification.ok = false;
    verification.note = truncate(error.message, 2000);
  }
  return { saved, verification, muninnHome };
}

export async function prepareWithArm({
  agent,
  clone,
  tempHome,
  muninnHome,
  binDir,
  baseEnv,
  seed,
  cmdPath,
}) {
  if (agent === "echo") {
    const env = { ...baseEnv, MUNINN_HOME: muninnHome, PATH: `${binDir}${path.delimiter}${baseEnv.PATH ?? ""}` };
    writeMuninnShim({ binDir, clone });
    return { mode: "echo-simulated", env, mcp: { wired: false }, seed: null };
  }

  const build = await buildMuninn({ clone, env: baseEnv });
  const rules = await installRules({ clone, tempHome, env: baseEnv });
  const mcp = await wireMcp({ clone, env: baseEnv, cmdPath });
  if (!mcp.wired) appendCliFallbackRules({ clone });
  const seeded = await seedMemory({ clone, muninnHome, seed, env: baseEnv });
  writeMuninnShim({ binDir, clone });

  const env = {
    ...baseEnv,
    MUNINN_HOME: muninnHome,
    PATH: `${binDir}${path.delimiter}${baseEnv.PATH ?? ""}`,
  };
  return { mode: "muninn", env, build, rules, mcp, seed: seeded };
}

export function prepareWithoutArm({ clone }) {
  const stripped = stripMuninnRules(clone);
  return { mode: "control", stripped };
}

export async function cmdVersion({ cmdPath, env }) {
  const result = await runCaptured({
    command: cmdPath ?? "cmd",
    args: ["--version"],
    cwd: process.cwd(),
    env,
    timeoutMs: 20_000,
    label: "cmd --version",
  });
  if (result.error || result.exitCode !== 0) {
    return null;
  }
  return result.stdout.trim().split("\n")[0] || null;
}

export function cleanupWorkspace(workspace) {
  rmrf(workspace);
}
