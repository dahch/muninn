import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createCleanClone, finalizeClone, git } from "../lib/clone.mjs";
import { parseNdjson } from "../lib/ndjson.mjs";
import { loadTask, runOne } from "../lib/run.mjs";
import { rmrf, runProcess } from "../lib/util.mjs";

const REAL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function makeRepo() {
  const dir = tempDir("muninn-bench-repo-");
  await git(["init", "-b", "main"], dir);
  await git(["config", "user.name", "Bench Test"], dir);
  await git(["config", "user.email", "bench@example.invalid"], dir);
  fs.writeFileSync(path.join(dir, "README.md"), "# fixture\n", "utf8");
  await git(["add", "README.md"], dir);
  await git(["commit", "--quiet", "-m", "base"], dir);
  const base = (await git(["rev-parse", "HEAD"], dir)).trim();
  await git(["checkout", "-b", "solution"], dir);
  fs.writeFileSync(path.join(dir, "solution.txt"), "do not leak\n", "utf8");
  await git(["add", "solution.txt"], dir);
  await git(["commit", "--quiet", "-m", "solution"], dir);
  const solution = (await git(["rev-parse", "HEAD"], dir)).trim();
  await git(["checkout", "main"], dir);
  return { dir, base, solution };
}

async function commitExists(repo, sha) {
  const result = await runProcess({
    command: "git",
    args: ["cat-file", "-e", `${sha}^{commit}`],
    cwd: repo,
    env: process.env,
    timeoutMs: 10_000,
    capture: true,
  });
  return result.exitCode === 0;
}

test("NDJSON parser extracts usage, tools, Muninn calls and reads before edit", () => {
  const lines = [
    { type: "event", event: { type: "run_start", sessionId: "s" } },
    { type: "event", event: { type: "turn_start", turnNumber: 1 } },
    {
      type: "event",
      event: { type: "model_request_start", model: "echo" },
    },
    {
      type: "event",
      event: {
        type: "tool_queued",
        toolCallId: "1",
        toolName: "mcp__muninn__muninn_bootstrap",
        input: {},
      },
    },
    {
      type: "event",
      event: {
        type: "tool_queued",
        toolCallId: "2",
        toolName: "read_file",
        input: { file_path: "README.md" },
      },
    },
    {
      type: "event",
      event: {
        type: "tool_queued",
        toolCallId: "3",
        toolName: "write_file",
        input: { file_path: "BENCH.txt" },
      },
    },
    {
      type: "event",
      event: { type: "message_end", content: [{ type: "text", text: "ok" }] },
    },
    {
      type: "result",
      subtype: "success",
      stopReason: "end_turn",
      usage: {
        inputTokens: 1000,
        outputTokens: 100,
        cacheReadTokens: 200,
        cacheWriteTokens: 0,
      },
      durationMs: 5,
      turnCount: 2,
      finalText: "ok",
    },
  ];
  const parsed = parseNdjson(`${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
  assert.equal(parsed.status, "parsed");
  assert.equal(parsed.usage.inputTokens, 1000);
  assert.equal(parsed.usage.outputTokens, 100);
  assert.equal(parsed.turns, 2);
  assert.equal(parsed.toolCalls.count, 3);
  assert.equal(parsed.muninn.mcpCalls, 1);
  assert.equal(parsed.muninn.bootstrap, true);
  assert.equal(parsed.readsBeforeFirstEdit.count, 1);
  assert.deepEqual(parsed.readsBeforeFirstEdit.paths, ["README.md"]);
  assert.equal(parsed.readsBeforeFirstEdit.firstEditTool, "write_file");

  const broken = parseNdjson('{"type":"event","event":{"type":"run_start"}}\nnot json\n');
  assert.equal(broken.status, "error");
  assert.equal(broken.malformedLines, 1);
});

test("clean clone prunes the solution and the base commit from the object database", async () => {
  const repo = await makeRepo();
  const clone = path.join(tempDir("muninn-bench-clone-"), "repo");
  const workspace = path.dirname(clone);
  try {
    await createCleanClone({ hostRepo: repo.dir, baseRef: repo.base, dest: clone });
    fs.writeFileSync(path.join(clone, "PREP.txt"), "prepared\n", "utf8");
    const finalized = await finalizeClone({
      dir: clone,
      message: "test prep",
      forbiddenRefs: [repo.solution, repo.base],
    });
    assert.equal(await commitExists(clone, repo.solution), false);
    assert.equal(await commitExists(clone, repo.base), false);
    assert.equal(fs.existsSync(path.join(clone, "PREP.txt")), true);
    const log = await git(["log", "--oneline", "--all"], clone);
    assert.equal(log.trim().split("\n").length, 1);
    const status = await git(["status", "--porcelain"], clone);
    assert.equal(status.trim(), "");
    assert.equal(finalized.baseline.length, 40);
  } finally {
    rmrf(repo.dir);
    rmrf(workspace);
  }
});

test("echo pipeline creates a clone, edits, parses and scores a command check", async () => {
  const repo = await makeRepo();
  const taskDir = tempDir("muninn-bench-task-");
  const outDir = tempDir("muninn-bench-out-");
  const workspace = tempDir("muninn-bench-ws-");
  try {
    fs.writeFileSync(path.join(taskDir, "prompt.md"), "Do the echo task.\n", "utf8");
    fs.writeFileSync(path.join(taskDir, "seed.json"), "[]\n", "utf8");
    fs.writeFileSync(
      path.join(taskDir, "check.mjs"),
      [
        'import fs from "node:fs";',
        'const text = fs.readFileSync("BENCH_ECHO.txt", "utf8");',
        'if (!text.startsWith("arm=")) { console.error(text); process.exit(1); }',
        'console.log("echo check ok");',
        "",
      ].join("\n"),
      "utf8"
    );
    fs.writeFileSync(
      path.join(taskDir, "task.json"),
      JSON.stringify(
        {
          id: "echo-smoke",
          title: "Echo smoke",
          type: "harness",
          baseRef: repo.base,
          solutionRef: repo.solution,
          prompt: "prompt.md",
          seed: "seed.json",
          checks: [
            { id: "echo-file", type: "command", script: "check.mjs", timeoutMs: 10_000 },
          ],
        },
        null,
        2
      ),
      "utf8"
    );
    const task = loadTask(taskDir);
    const result = await runOne({
      task,
      taskDir,
      hostRepo: repo.dir,
      arm: "without",
      agent: "echo",
      rep: 0,
      options: {
        outDir,
        model: null,
        maxTurns: 10,
        timeoutMs: 10_000,
        keep: false,
        benchRoot: REAL_ROOT,
      },
      workspace,
      nodeModulesPath: null,
      cmdPath: null,
    });
    assert.equal(result.status, "parsed");
    assert.equal(result.checksTotal, 1);
    assert.equal(result.checksPassed, 1);
    assert.equal(result.checks[0].status, "passed");
    assert.equal(result.usage.inputTokens, 1000);
    assert.equal(result.usage.outputTokens, 100);
    assert.equal(result.muninn.mcpCalls, 0);
    assert.equal(result.readsBeforeFirstEdit.count, 1);
    assert.ok(result.git.untracked.includes("BENCH_ECHO.txt"));
    assert.equal(fs.existsSync(result.resultPath), true);

    const withResult = await runOne({
      task,
      taskDir,
      hostRepo: repo.dir,
      arm: "with",
      agent: "echo",
      rep: 0,
      options: {
        outDir,
        model: null,
        maxTurns: 10,
        timeoutMs: 10_000,
        keep: false,
        benchRoot: REAL_ROOT,
      },
      workspace,
      nodeModulesPath: null,
      cmdPath: null,
    });
    assert.equal(withResult.status, "parsed");
    assert.equal(withResult.muninn.mcpCalls, 2);
    assert.equal(withResult.muninn.bootstrap, true);
    assert.equal(withResult.muninn.handoff, true);
    assert.equal(withResult.prep.mode, "echo-simulated");
    assert.equal(withResult.checksPassed, 1);
  } finally {
    rmrf(repo.dir);
    rmrf(taskDir);
    rmrf(outDir);
    rmrf(workspace);
  }
});
