#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "muninn-smoke-"));

function ok(message) {
  console.log(`ok: ${message}`);
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    ...options,
  });
  if (result.error) {
    throw new Error(`${command} could not start: ${result.error.message}`);
  }
  return result;
}

function outputOf(result) {
  return `${result.stderr || ""}${result.stdout || ""}`.trim();
}

function walkFiles(dir) {
  const files = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...walkFiles(full));
    else if (entry.isFile()) files.push(full);
  }
  return files;
}

function discoverInitArgs(helpText) {
  for (const line of helpText.split("\n")) {
    const match = /^muninn\s+([a-z][a-z0-9-]*(?:\s+[a-z][a-z0-9-]*)*\s+init)\b/.exec(line.trim());
    if (match) return match[1].split(/\s+/);
  }
  if (/\bmuninn\s+memory\s+init\b/.test(helpText)) return ["memory", "init"];
  throw new Error("could not discover an init command from installed muninn --help output");
}

async function smoke() {
  const repoCli = path.join(repoRoot, "dist", "cli.js");
  if (!fs.existsSync(repoCli)) {
    throw new Error("dist/cli.js not found; run npm run build first");
  }
  ok("repo build present (dist/cli.js)");

  const packDir = path.join(tmpRoot, "pack");
  fs.mkdirSync(packDir, { recursive: true });
  const pack = run("npm", ["pack", "--pack-destination", packDir], {
    cwd: repoRoot,
    env: { ...process.env, NO_COLOR: "1" },
  });
  if (pack.status !== 0) throw new Error(`npm pack failed: ${outputOf(pack)}`);
  const tgzNames = fs.readdirSync(packDir).filter((name) => name.endsWith(".tgz"));
  if (tgzNames.length !== 1) {
    throw new Error(`expected exactly one .tgz from npm pack, found ${tgzNames.length}`);
  }
  const tgzPath = path.join(packDir, tgzNames[0]);
  ok(`npm pack produced ${tgzNames[0]}`);

  const listing = run("tar", ["-tzf", tgzPath]);
  if (listing.status !== 0) throw new Error(`tar -tzf failed: ${outputOf(listing)}`);
  const entries = listing.stdout.split("\n").map((line) => line.trim()).filter(Boolean);
  const entrySet = new Set(entries);
  const required = [
    "package/dist/db/schema.sql",
    "package/dist/cli.js",
    "package/package.json",
    "package/README.md",
    "package/LICENSE",
  ];
  const missing = required.filter((entry) => !entrySet.has(entry));
  const forbiddenPrefixes = [
    "package/src/",
    "package/test/",
    "package/bench/",
    "package/.github/",
    "package/node_modules/",
  ];
  const forbidden = entries.filter(
    (entry) =>
      forbiddenPrefixes.some((prefix) => entry.startsWith(prefix)) ||
      entry === "package/.env" ||
      entry.endsWith(".tgz") ||
      entry.endsWith(".ndjson.gz"),
  );
  if (missing.length > 0 || forbidden.length > 0) {
    console.log("tarball entries:");
    for (const entry of entries) console.log(`  ${entry}`);
    const reasons = [];
    if (missing.length > 0) reasons.push(`missing required entries: ${missing.join(", ")}`);
    if (forbidden.length > 0) reasons.push(`forbidden entries present: ${forbidden.join(", ")}`);
    throw new Error(`tarball content check failed (${reasons.join("; ")})`);
  }
  ok(`tarball entries valid (${entries.length} entries; required files present, no forbidden paths)`);

  const extractDir = path.join(tmpRoot, "extract");
  fs.mkdirSync(extractDir, { recursive: true });
  const extract = run("tar", ["-xzf", tgzPath, "-C", extractDir]);
  if (extract.status !== 0) throw new Error(`tar -xzf failed: ${outputOf(extract)}`);
  const extractedCli = path.join(extractDir, "package", "dist", "cli.js");
  const firstLine = fs.readFileSync(extractedCli, "utf8").split(/\r?\n/, 1)[0];
  if (firstLine !== "#!/usr/bin/env node") {
    throw new Error(`dist/cli.js shebang is wrong: expected "#!/usr/bin/env node", got "${firstLine}"`);
  }
  ok('dist/cli.js starts with "#!/usr/bin/env node"');
  const mode = fs.statSync(extractedCli).mode;
  if ((mode & 0o111) === 0) {
    throw new Error(`dist/cli.js is not executable (mode ${(mode & 0o777).toString(8)})`);
  }
  ok(`dist/cli.js is executable (mode ${(mode & 0o777).toString(8)})`);

  const consumerDir = path.join(tmpRoot, "consumer");
  fs.mkdirSync(consumerDir, { recursive: true });
  const init = run("npm", ["init", "-y"], {
    cwd: consumerDir,
    env: { ...process.env, NO_COLOR: "1" },
  });
  if (init.status !== 0) throw new Error(`npm init -y failed: ${outputOf(init)}`);
  const installEnv = { ...process.env, NO_COLOR: "1" };
  delete installEnv.NODE_ENV;
  const install = run("npm", ["install", "--no-audit", "--no-fund", tgzPath], {
    cwd: consumerDir,
    env: installEnv,
  });
  if (install.status !== 0) {
    const detail = (install.stderr || install.stdout || "").trim().split("\n").slice(-6).join(" | ");
    throw new Error(`npm install of the packed tarball failed (network/registry access needed): ${detail}`);
  }
  ok("npm install of the packed tarball succeeded in a fresh consumer dir");

  const consumerTypescript = path.join(consumerDir, "node_modules", "typescript");
  if (fs.existsSync(consumerTypescript)) {
    throw new Error(
      "typescript must be absent after installing the packed tarball (optional peer)",
    );
  }
  ok("node_modules/typescript is absent in the fresh consumer");

  const consumerTreesitter = path.join(consumerDir, "node_modules", "web-tree-sitter");
  if (fs.existsSync(consumerTreesitter)) {
    throw new Error(
      "web-tree-sitter must be absent after installing the packed tarball (optional peer)",
    );
  }
  ok("node_modules/web-tree-sitter is absent in the fresh consumer");

  const consumerWasm = path.join(
    consumerDir,
    "node_modules",
    "@vscode",
    "tree-sitter-wasm",
  );
  if (fs.existsSync(consumerWasm)) {
    throw new Error(
      "@vscode/tree-sitter-wasm must be absent after installing the packed tarball (optional peer)",
    );
  }
  ok("node_modules/@vscode/tree-sitter-wasm is absent in the fresh consumer");

  const consumerMcpSdk = path.join(
    consumerDir,
    "node_modules",
    "@modelcontextprotocol",
    "sdk",
  );
  if (!fs.existsSync(consumerMcpSdk)) {
    throw new Error(
      "@modelcontextprotocol/sdk must remain present in the fresh consumer",
    );
  }
  ok("node_modules/@modelcontextprotocol/sdk is present in the fresh consumer");

  const installedManifestPath = path.join(
    consumerDir,
    "node_modules",
    "@dahch",
    "muninn",
    "package.json",
  );
  if (!fs.existsSync(installedManifestPath)) {
    throw new Error(`installed package manifest missing: ${installedManifestPath}`);
  }
  const installedManifest = JSON.parse(
    fs.readFileSync(installedManifestPath, "utf8"),
  );
  if (installedManifest.dependencies?.typescript) {
    throw new Error("installed package still declares typescript in dependencies");
  }
  if (installedManifest.peerDependenciesMeta?.typescript?.optional !== true) {
    throw new Error("installed package must mark typescript as an optional peer");
  }
  for (const dep of ["web-tree-sitter", "@vscode/tree-sitter-wasm"]) {
    if (installedManifest.dependencies?.[dep] || installedManifest.optionalDependencies?.[dep]) {
      throw new Error(
        `installed package still declares ${dep} in default install dependencies`,
      );
    }
    if (!installedManifest.peerDependencies?.[dep]) {
      throw new Error(`installed package must declare ${dep} as a peer dependency`);
    }
    if (installedManifest.peerDependenciesMeta?.[dep]?.optional !== true) {
      throw new Error(`installed package must mark ${dep} as an optional peer`);
    }
  }
  const consumerLockPath = path.join(consumerDir, "package-lock.json");
  if (!fs.existsSync(consumerLockPath)) {
    throw new Error(`consumer lockfile missing: ${consumerLockPath}`);
  }
  const consumerLock = JSON.parse(fs.readFileSync(consumerLockPath, "utf8"));
  for (const forbidden of [
    "node_modules/typescript",
    "node_modules/web-tree-sitter",
    "node_modules/@vscode/tree-sitter-wasm",
  ]) {
    if (
      consumerLock.packages &&
      Object.prototype.hasOwnProperty.call(consumerLock.packages, forbidden)
    ) {
      throw new Error(`consumer lockfile resolved ${forbidden}`);
    }
  }
  const installedPackages = Object.keys(consumerLock.packages ?? {}).filter(
    (key) => key.startsWith("node_modules/"),
  ).length;
  const installedBytes = walkFiles(path.join(consumerDir, "node_modules")).reduce(
    (total, file) => total + fs.statSync(file).size,
    0,
  );
  const installedMB = installedBytes / (1024 * 1024);
  console.log(
    `  installed tree: ${installedPackages} packages, ${installedMB.toFixed(1)} MB`,
  );
  if (installedPackages > 99) {
    throw new Error(
      `installed tree has ${installedPackages} packages (expected <= 99)`,
    );
  }
  if (installedMB > 60) {
    throw new Error(
      `installed tree is ${installedMB.toFixed(1)} MB (expected <= 60 MB)`,
    );
  }
  ok(
    `installed tree has ${installedPackages} packages / ${installedMB.toFixed(1)} MB (<= 99 packages, <= 60 MB)`,
  );
  const directTreeNames = new Set([
    ...Object.keys(installedManifest.dependencies ?? {}),
    ...Object.keys(installedManifest.optionalDependencies ?? {}),
    ...Object.keys(installedManifest.peerDependencies ?? {}),
  ]);
  if (directTreeNames.size > 10) {
    throw new Error(
      `installed dependency tree declares ${directTreeNames.size} packages (expected <= 10)`,
    );
  }
  ok(
    `installed dependency tree omits TypeScript/tree-sitter peers with ${directTreeNames.size} direct package(s) (<= 10)`,
  );

  const binPath = path.join(consumerDir, "node_modules", ".bin", "muninn");
  if (!fs.existsSync(binPath)) throw new Error(`installed binary missing: ${binPath}`);
  const repoPkg = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"));
  const expectedVersion = `muninn ${repoPkg.version}`;
  const binEnv = { ...process.env, NO_COLOR: "1" };
  const version = run(binPath, ["--version"], { cwd: consumerDir, env: binEnv });
  if (version.status !== 0) {
    throw new Error(`installed muninn --version exited ${version.status}: ${outputOf(version)}`);
  }
  const versionText = version.stdout.trim();
  if (versionText !== expectedVersion) {
    throw new Error(`installed muninn --version mismatch: expected "${expectedVersion}", got "${versionText}"`);
  }
  ok(`installed muninn --version prints "${versionText}"`);

  const help = run(binPath, ["--help"], { cwd: consumerDir, env: binEnv });
  if (help.status !== 0) {
    throw new Error(`installed muninn --help exited ${help.status}: ${outputOf(help)}`);
  }
  if (help.stdout.trim().length === 0) throw new Error("installed muninn --help returned empty stdout");
  console.log("  help (first lines):");
  for (const line of help.stdout.split("\n").slice(0, 3)) console.log(`    ${line}`);
  ok("installed muninn --help exited 0 with non-empty stdout");

  const initArgs = discoverInitArgs(help.stdout);
  const initRoot = path.join(tmpRoot, "init");
  const projectDir = path.join(initRoot, "project");
  const homeDir = path.join(initRoot, "home");
  fs.mkdirSync(projectDir, { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });
  const isolatedEnv = {
    ...process.env,
    NO_COLOR: "1",
    HOME: homeDir,
    XDG_CONFIG_HOME: path.join(homeDir, ".config"),
    XDG_DATA_HOME: path.join(homeDir, ".local", "share"),
    MUNINN_HOME: path.join(homeDir, ".muninn"),
  };
  const initRun = run(binPath, initArgs, { cwd: projectDir, env: isolatedEnv });
  if (initRun.status !== 0) {
    throw new Error(`installed muninn ${initArgs.join(" ")} exited ${initRun.status}: ${outputOf(initRun)}`);
  }
  ok(`installed muninn ${initArgs.join(" ")} exited 0 in isolated HOME/project`);

  const dbFiles = walkFiles(initRoot).filter((file) => /\.(sqlite3?|db)$/i.test(file));
  if (dbFiles.length === 0) {
    throw new Error(`no SQLite database file (.sqlite/.db) was created under ${initRoot}`);
  }
  ok(`init created database ${dbFiles.map((file) => path.relative(initRoot, file)).join(", ")}`);

  const installedPkgDir = path.join(consumerDir, "node_modules", "@dahch", "muninn");
  const dbCheckScript = path.join(consumerDir, "check-db.mjs");
  fs.writeFileSync(
    dbCheckScript,
    `import { createRequire } from "node:module";
import path from "node:path";
const [pkgDir, dbPath] = process.argv.slice(2);
const require = createRequire(path.join(pkgDir, "package.json"));
const Database = require("better-sqlite3");
const db = new Database(dbPath, { readonly: true, fileMustExist: true });
const tables = db
  .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
  .all()
  .map((row) => row.name);
db.close();
console.log(JSON.stringify(tables));
`,
  );
  const dbCheck = run(process.execPath, [dbCheckScript, installedPkgDir, dbFiles[0]], {
    cwd: consumerDir,
    env: isolatedEnv,
  });
  if (dbCheck.status !== 0) {
    throw new Error(`SQLite validation failed: ${outputOf(dbCheck)}`);
  }
  let tables;
  try {
    tables = JSON.parse(dbCheck.stdout.trim());
  } catch {
    throw new Error(`SQLite validation produced unexpected output: ${dbCheck.stdout.trim()}`);
  }
  if (!Array.isArray(tables) || tables.length === 0) {
    throw new Error("initialized SQLite database has no tables");
  }
  const shown = tables.slice(0, 5).join(", ");
  ok(`SQLite database is readable with ${tables.length} tables (${shown}${tables.length > 5 ? ", ..." : ""})`);

  const apiProject = path.join(tmpRoot, "api-project");
  const apiHome = path.join(tmpRoot, "api-home");
  fs.mkdirSync(apiProject, { recursive: true });
  fs.mkdirSync(apiHome, { recursive: true });
  const apiEnv = {
    ...process.env,
    NO_COLOR: "1",
    HOME: apiHome,
    XDG_CONFIG_HOME: path.join(apiHome, ".config"),
    XDG_DATA_HOME: path.join(apiHome, ".local", "share"),
    MUNINN_HOME: path.join(apiHome, ".muninn"),
  };
  const apiScript = path.join(consumerDir, "consumer-api.mjs");
  fs.writeFileSync(
    apiScript,
    `import fs from "node:fs";
import path from "node:path";
const [pkgDir] = process.argv.slice(2);
const pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, "package.json"), "utf8"));
if (!pkg.name || !pkg.main || !pkg.types || !pkg.exports?.["."]) {
  throw new Error("installed package.json is missing name/main/types/exports");
}
if (!fs.existsSync(path.join(pkgDir, pkg.main))) throw new Error("main target missing: " + pkg.main);
if (!fs.existsSync(path.join(pkgDir, pkg.types))) throw new Error("types target missing: " + pkg.types);
for (const [subpath, target] of Object.entries(pkg.exports)) {
  const entry = typeof target === "string" ? { import: target } : target;
  if (entry.import && !fs.existsSync(path.join(pkgDir, entry.import))) {
    throw new Error("export " + subpath + " import target missing: " + entry.import);
  }
  if (entry.types && !fs.existsSync(path.join(pkgDir, entry.types))) {
    throw new Error("export " + subpath + " types target missing: " + entry.types);
  }
  const specifier = subpath === "." ? pkg.name : pkg.name + "/" + subpath.replace(/^\\.\\//, "");
  await import(specifier);
}
const api = await import(pkg.name);
if (typeof api.MemoryService !== "function") throw new Error("main export MemoryService is missing");
const memory = new api.MemoryService({ dbPath: ":memory:", projectRoot: process.cwd() });
const tables = memory.db
  .prepare("SELECT count(*) AS count FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
  .get().count;
memory.close();
console.log(JSON.stringify({ main: pkg.main, types: pkg.types, tables, exports: Object.keys(pkg.exports).length }));
`,
  );
  const apiCheck = run(process.execPath, [apiScript, installedPkgDir], {
    cwd: apiProject,
    env: apiEnv,
  });
  if (apiCheck.status !== 0) {
    throw new Error(`consumer import of @dahch/muninn failed: ${outputOf(apiCheck)}`);
  }
  let apiSummary;
  try {
    apiSummary = JSON.parse(apiCheck.stdout.trim());
  } catch {
    throw new Error(`consumer import produced unexpected output: ${apiCheck.stdout.trim()}`);
  }
  ok(
    `consumer import of @dahch/muninn works (main=${apiSummary.main}, types=${apiSummary.types}, exports=${apiSummary.exports}, in-memory tables=${apiSummary.tables})`,
  );

  console.log("SMOKE OK");
}

try {
  await smoke();
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  console.log(`SMOKE FAIL: ${message}`);
  process.exitCode = 1;
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}
