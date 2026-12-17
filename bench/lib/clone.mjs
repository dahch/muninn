import fs from "node:fs";
import path from "node:path";
import { mkdirp, rmrf, runProcess, truncate } from "./util.mjs";

const GIT_ENV = {
  GIT_TERMINAL_PROMPT: "0",
  GIT_PAGER: "cat",
};

export { GIT_ENV };

export async function git(args, cwd, options = {}) {
  const result = await runProcess({
    command: "git",
    args,
    cwd,
    env: { ...process.env, ...GIT_ENV, ...(options.env ?? {}) },
    timeoutMs: options.timeoutMs ?? 120_000,
    capture: true,
  });
  if (result.timedOut) {
    throw new Error(`git ${args.join(" ")} timed out after ${result.wallMs} ms`);
  }
  if (result.error) {
    throw new Error(`git ${args.join(" ")} failed: ${result.error.message}`);
  }
  if (result.exitCode !== 0) {
    throw new Error(
      `git ${args.join(" ")} exited ${result.exitCode}: ${truncate(
        result.stderr || result.stdout,
        4000
      )}`
    );
  }
  return result.stdout;
}

async function gitSucceeds(args, cwd) {
  const result = await runProcess({
    command: "git",
    args,
    cwd,
    env: { ...process.env, ...GIT_ENV },
    timeoutMs: 30_000,
    capture: true,
  });
  return !result.error && !result.timedOut && result.exitCode === 0;
}

/**
 * Clones the host repository and checks out the task base commit.
 *
 * The clone still contains every host ref at this point. `finalizeClone` turns
 * the prepared worktree into a single root commit and prunes the rest, so the
 * solution commit cannot be recovered from refs, reflogs or dangling objects.
 */
export async function createCleanClone({ hostRepo, baseRef, dest }) {
  if (fs.existsSync(dest)) {
    throw new Error(`refusing to clone into an existing path: ${dest}`);
  }
  mkdirp(path.dirname(dest));
  // `--local` normally hardlinks objects, which fails with EXDEV when the temp
  // directory is on another filesystem (for example /tmp on tmpfs). The clone
  // is still local; --no-hardlinks only copies the objects.
  const cloneArgs = ["clone", "--local", "--quiet"];
  if (fs.statSync(hostRepo).dev !== fs.statSync(path.dirname(dest)).dev) {
    cloneArgs.push("--no-hardlinks");
  }
  cloneArgs.push(hostRepo, dest);
  await git(cloneArgs, process.cwd(), {
    timeoutMs: 180_000,
  });
  await git(["checkout", "--detach", baseRef], dest);
  await git(["remote", "remove", "origin"], dest);
  await git(["config", "user.name", "Muninn Bench"], dest);
  await git(["config", "user.email", "bench@muninn.invalid"], dest);
  await git(["config", "commit.gpgsign", "false"], dest);
  return { dir: dest, baseRef };
}

/**
 * Replaces the clone history with one prepared root commit.
 *
 * A benchmark task may not let the agent recover the solution from the object
 * database, so every other ref is deleted, reflogs are expired and unreachable
 * objects are pruned. The fixed identity/date keep the prepared commit stable.
 */
export async function finalizeClone({
  dir,
  message = "bench: prepare environment",
  forbiddenRefs = [],
}) {
  const branch = "muninn-bench";
  await git(["checkout", "--orphan", branch], dir);
  await git(["add", "-A"], dir);
  const date = "2026-01-01T00:00:00 +0000";
  const env = {
    GIT_AUTHOR_NAME: "Muninn Bench",
    GIT_AUTHOR_EMAIL: "bench@muninn.invalid",
    GIT_COMMITTER_NAME: "Muninn Bench",
    GIT_COMMITTER_EMAIL: "bench@muninn.invalid",
    GIT_AUTHOR_DATE: date,
    GIT_COMMITTER_DATE: date,
  };
  await git(["commit", "--quiet", "--no-gpg-sign", "-m", message], dir, { env });

  const refs = (await git(["for-each-ref", "--format=%(refname)"], dir))
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  for (const ref of refs) {
    if (ref !== `refs/heads/${branch}`) {
      await git(["update-ref", "-d", ref], dir);
    }
  }
  await git(["reflog", "expire", "--expire=now", "--all"], dir);
  await git(["gc", "--prune=now", "--quiet"], dir);

  for (const ref of forbiddenRefs) {
    if (ref && (await gitSucceeds(["cat-file", "-e", `${ref}^{commit}`], dir))) {
      throw new Error(
        `solution leak: ${ref} is still reachable in the benchmark clone after pruning`
      );
    }
  }

  const baseline = (await git(["rev-parse", "HEAD"], dir)).trim();
  return { baseline, branch };
}

export async function gitStats({ dir, baseline }) {
  const numstat = await git(["diff", "--numstat", baseline, "--"], dir);
  let filesChanged = 0;
  let insertions = 0;
  let deletions = 0;
  const changed = [];
  for (const line of numstat.split("\n")) {
    if (!line.trim()) continue;
    const [added, removed, ...rest] = line.split("\t");
    const file = rest.join("\t");
    if (!file) continue;
    filesChanged += 1;
    changed.push(file);
    insertions += Number.isFinite(Number(added)) ? Number(added) : 0;
    deletions += Number.isFinite(Number(removed)) ? Number(removed) : 0;
  }
  const diffStat = await git(["diff", "--stat", baseline, "--"], dir);
  const status = await git(["status", "--porcelain=v1", "-z"], dir);
  const untracked = [];
  for (const entry of status.split("\0")) {
    if (entry.startsWith("?? ")) untracked.push(entry.slice(3));
  }
  const all = [...new Set([...changed, ...untracked])];
  const testsTouched = all.filter(
    (file) =>
      file.startsWith("test/") ||
      file.includes("/test/") ||
      /\.(test|spec)\.[cm]?[jt]sx?$/.test(file)
  );
  return {
    diffStat: truncate(diffStat.trim(), 6000),
    filesChanged,
    insertions,
    deletions,
    changed,
    untracked,
    testsTouched,
    statusPorcelain: truncate(status.replace(/\0/g, "\n").trim(), 6000),
  };
}

const MARKED_BLOCK =
  /<!--\s*muninn:rules:start\s*-->[\s\S]*?<!--\s*muninn:rules:end\s*-->\s*/g;
const LEGACY_BLOCK =
  /<!--\s*huginn:muninn-rules:start\s*-->[\s\S]*?<!--\s*huginn:muninn-rules:end\s*-->\s*/g;
const CLI_FALLBACK_BLOCK =
  /<!--\s*muninn:cli-fallback:start\s*-->[\s\S]*?<!--\s*muninn:cli-fallback:end\s*-->\s*/g;

/**
 * Removes Muninn-owned rules and project configuration from the control clone.
 * Unrelated prose in AGENTS.md is preserved.
 */
export function stripMuninnRules(dir) {
  const removed = [];
  let changed = false;
  const agentsPath = path.join(dir, "AGENTS.md");
  if (fs.existsSync(agentsPath)) {
    const before = fs.readFileSync(agentsPath, "utf8");
    const after = before
      .replace(MARKED_BLOCK, "")
      .replace(LEGACY_BLOCK, "")
      .replace(CLI_FALLBACK_BLOCK, "");
    if (after !== before) {
      fs.writeFileSync(agentsPath, after, "utf8");
      changed = true;
    }
  }
  const targets = [
    path.join(dir, ".mcp.json"),
    path.join(dir, ".muninn"),
    path.join(dir, ".commandcode", "mcp.json"),
    path.join(dir, ".claude", "rules", "muninn.md"),
    path.join(dir, ".cursor", "mcp.json"),
    path.join(dir, ".vscode", "mcp.json"),
    path.join(dir, ".agents", "mcp_config.json"),
    path.join(dir, ".devin", "mcp_config.json"),
  ];
  for (const target of targets) {
    if (fs.existsSync(target)) {
      rmrf(target);
      removed.push(path.relative(dir, target));
    }
  }
  return { changed, removed };
}
