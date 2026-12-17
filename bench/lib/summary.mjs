import fs from "node:fs";
import path from "node:path";
import { mkdirp } from "./util.mjs";

function mean(values) {
  const finite = values.filter((value) => Number.isFinite(value));
  if (finite.length === 0) return null;
  return finite.reduce((sum, value) => sum + value, 0) / finite.length;
}

function fmt(value, digits = 0) {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  return value.toLocaleString("en-US", {
    maximumFractionDigits: digits,
    minimumFractionDigits: 0,
  });
}

function fmtPercent(value) {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  return `${Math.round(value * 100)}%`;
}

function fmtDelta(withValue, withoutValue, { percent = true, digits = 0 } = {}) {
  if (!Number.isFinite(withValue) || !Number.isFinite(withoutValue)) return "—";
  const delta = withValue - withoutValue;
  const sign = delta > 0 ? "+" : "";
  const absolute = `${sign}${fmt(delta, digits)}`;
  if (!percent || withoutValue === 0) return absolute;
  const relative = (delta / Math.abs(withoutValue)) * 100;
  const relativeSign = relative > 0 ? "+" : "";
  return `${absolute} (${relativeSign}${Math.round(relative)}%)`;
}

function groupKey(run) {
  return [
    run.task ?? "unknown",
    run.arm ?? "unknown",
    run.agent ?? "unknown",
    run.modelObserved ?? run.modelRequested ?? "unknown",
  ].join("\u0000");
}

function armRank(arm) {
  return arm === "with" ? 0 : arm === "without" ? 1 : 2;
}

function statusCounts(runs) {
  const counts = { parsed: 0, error: 0, timeout: 0 };
  for (const run of runs) counts[run.status] = (counts[run.status] ?? 0) + 1;
  return `${counts.parsed}/${counts.error}/${counts.timeout}`;
}

function groupStats(runs) {
  const checksAllPass = runs.filter(
    (run) => run.checksTotal > 0 && run.checksPassed === run.checksTotal
  ).length;
  const checksCases = runs.reduce(
    (total, run) => ({
      passed: total.passed + (run.checksPassed ?? 0),
      total: total.total + (run.checksTotal ?? 0),
    }),
    { passed: 0, total: 0 }
  );
  return {
    n: runs.length,
    checksAllPass,
    checksCases,
    statuses: statusCounts(runs),
    inputTokens: mean(runs.map((run) => run.usage?.inputTokens)),
    outputTokens: mean(runs.map((run) => run.usage?.outputTokens)),
    cacheReadTokens: mean(runs.map((run) => run.usage?.cacheReadTokens)),
    wallS: mean(runs.map((run) => (run.wallMs ?? 0) / 1000)),
    turns: mean(runs.map((run) => run.turns)),
    tools: mean(runs.map((run) => run.toolCalls?.count)),
    mcpCalls: mean(runs.map((run) => run.muninn?.mcpCalls)),
    cliCalls: mean(runs.map((run) => run.muninn?.cliCalls)),
    bootstrap: runs.filter((run) => run.muninn?.bootstrap).length / runs.length,
    handoff: runs.filter((run) => run.muninn?.handoff).length / runs.length,
    reads: mean(runs.map((run) => run.readsBeforeFirstEdit?.count)),
    files: mean(runs.map((run) => (run.git?.filesChanged ?? 0) + (run.git?.untracked?.length ?? 0))),
    insertions: mean(runs.map((run) => run.git?.insertions)),
    deletions: mean(runs.map((run) => run.git?.deletions)),
    cost: mean(runs.map((run) => run.costUsd)),
    costRuns: runs.filter((run) => Number.isFinite(run.costUsd)).length,
  };
}

function byTask(runs, taskOrder) {
  const groups = new Map();
  for (const run of runs) {
    const key = groupKey(run);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(run);
  }
  const rows = [...groups.entries()].map(([key, groupRuns]) => {
    const [task, arm, agent, model] = key.split("\u0000");
    return { task, arm, agent, model, runs: groupRuns, stats: groupStats(groupRuns) };
  });
  const orderIndex = new Map(taskOrder.map((task, index) => [task, index]));
  rows.sort((left, right) => {
    const taskDelta =
      (orderIndex.get(left.task) ?? 10_000) - (orderIndex.get(right.task) ?? 10_000) ||
      left.task.localeCompare(right.task);
    if (taskDelta !== 0) return taskDelta;
    const armDelta = armRank(left.arm) - armRank(right.arm);
    if (armDelta !== 0) return armDelta;
    return (
      left.agent.localeCompare(right.agent) ||
      left.model.localeCompare(right.model)
    );
  });
  return rows;
}

function tableRows(rows) {
  const lines = [
    "| Task | Arm | Agent | Model | n | Checks | Status P/E/T | Input tok | Output tok | Cache read | Wall s | Turns | Tools | Muninn MCP | Muninn CLI | Bootstrap | Handoff | Reads before edit | Diff | Cost USD |",
    "|---|---|---|---|---:|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|---:|",
  ];
  for (const row of rows) {
    const stats = row.stats;
    const checks = stats.checksCases.total > 0
      ? `${stats.checksAllPass}/${stats.n} (${stats.checksCases.passed}/${stats.checksCases.total})`
      : "—";
    const diff = `${fmt(stats.files, 1)}f +${fmt(stats.insertions, 0)}/-${fmt(stats.deletions, 0)}`;
    lines.push(
      `| ${row.task} | ${row.arm} | ${row.agent} | ${row.model} | ${stats.n} | ${checks} | ${stats.statuses} | ${fmt(stats.inputTokens)} | ${fmt(stats.outputTokens)} | ${fmt(stats.cacheReadTokens)} | ${fmt(stats.wallS, 1)} | ${fmt(stats.turns, 1)} | ${fmt(stats.tools, 1)} | ${fmt(stats.mcpCalls, 1)} | ${fmt(stats.cliCalls, 1)} | ${fmtPercent(stats.bootstrap)} | ${fmtPercent(stats.handoff)} | ${fmt(stats.reads, 1)} | ${diff} | ${stats.costRuns > 0 ? fmt(stats.cost, 4) : "—"} |`
    );
  }
  return lines;
}

function deltaRows(rows) {
  const lines = [
    "| Task | Agent | Model | Metric | with | without | Δ (with − without) |",
    "|---|---|---|---|---:|---:|---:|",
  ];
  const byTaskAgent = new Map();
  for (const row of rows) {
    const key = `${row.task}\u0000${row.agent}\u0000${row.model}`;
    if (!byTaskAgent.has(key)) byTaskAgent.set(key, {});
    byTaskAgent.get(key)[row.arm] = row;
  }
  const tasks = [...new Set(rows.map((row) => row.task))];
  for (const task of tasks) {
    for (const [key, pair] of byTaskAgent) {
      const [taskName, agent, model] = key.split("\u0000");
      if (taskName !== task || !pair.with || !pair.without) continue;
      const withStats = pair.with.stats;
      const withoutStats = pair.without.stats;
      const metrics = [
        ["Check pass rate", withStats.checksAllPass / withStats.n, withoutStats.checksAllPass / withoutStats.n, { percent: true, digits: 2 }],
        ["Input tokens", withStats.inputTokens, withoutStats.inputTokens, {}],
        ["Output tokens", withStats.outputTokens, withoutStats.outputTokens, {}],
        ["Wall seconds", withStats.wallS, withoutStats.wallS, { digits: 1 }],
        ["Turns", withStats.turns, withoutStats.turns, { digits: 1 }],
        ["Tool calls", withStats.tools, withoutStats.tools, { digits: 1 }],
        ["Reads before first edit", withStats.reads, withoutStats.reads, { digits: 1 }],
      ];
      for (const [metric, withValue, withoutValue, options] of metrics) {
        lines.push(
          `| ${task} | ${agent} | ${model} | ${metric} | ${fmt(withValue, options.digits ?? 0)} | ${fmt(withoutValue, options.digits ?? 0)} | ${fmtDelta(withValue, withoutValue, options)} |`
        );
      }
    }
  }
  return lines;
}

export function loadRuns(outDir) {
  if (!fs.existsSync(outDir)) return [];
  const runs = [];
  for (const name of fs.readdirSync(outDir)) {
    if (!name.endsWith(".json")) continue;
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(path.join(outDir, name), "utf8"));
    } catch {
      continue;
    }
    if (parsed?.schema === 1 && parsed?.runId && parsed?.task && parsed?.arm) {
      runs.push(parsed);
    }
  }
  return runs;
}

export function writeSummary({ outDir, taskOrder = [] }) {
  mkdirp(outDir);
  const runs = loadRuns(outDir);
  const rows = byTask(runs, taskOrder);
  const runCount = runs.length;
  const taskCount = new Set(runs.map((run) => run.task)).size;
  const lines = [
    "# Muninn A/B benchmark summary",
    "",
    `Generated: ${new Date().toISOString()}`,
    "",
    `Runs: ${runCount} · tasks: ${taskCount} · results: \`${outDir}\``,
    "",
    "Check pass means every hidden check for that run passed. Status is parsed/error/timeout. Cost is `—` because `cmd` does not report a per-run price; add `bench/pricing.json` to estimate it.",
    "",
    "## By task and arm",
    "",
    ...tableRows(rows),
    "",
    "## Paired deltas",
    "",
    "Only tasks with both arms and the same agent/model are paired. Small samples are noise; use `--reps` for a real comparison.",
    "",
    ...deltaRows(rows),
    "",
    "## Reading the table",
    "",
    "- `Input tok` is cumulative across model requests, so it grows with turns; `cache read` is the cached subset reported by the CLI.",
    "- `Reads before edit` is a heuristic from `read_file` tool calls before the first write/edit.",
    "- `Diff` counts tracked line changes plus untracked files; the hidden checks are copied only after the run and are not counted.",
    "- A high `Muninn MCP`/`CLI` count is usage, not value; compare it with the check result and the diff.",
    "",
    "See `bench/README.md` for the protocol and its limits.",
    "",
  ];
  const markdown = `${lines.join("\n")}\n`;
  const file = path.join(outDir, "summary.md");
  fs.writeFileSync(file, markdown, "utf8");
  return { file, markdown, runs: runCount, tasks: taskCount };
}
