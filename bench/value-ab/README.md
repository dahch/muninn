# Muninn value A/B benchmark

Slim, reproducible version of the A/B experiment that measures whether Muninn's memory helps a
coding agent follow project conventions. The fixture is a tiny expense service with three
hidden-test tasks and one model. Two runs are archived:

- **2026-12-20** — two arms (`with` and `without` Muninn), two repetitions per arm and task, 12 runs.
  Tables and caveats: [`RESULTS.md`](./RESULTS.md); artifacts: `results/`.
- **2026-12-25** — three arms (`without`, `v070` 0.7.0, `v080` 0.8.0), three repetitions per arm and
  task, 27 runs. Tables and caveats: [`RESULTS-0.8.0.md`](./RESULTS-0.8.0.md); artifacts:
  `results-0-8-0/`.

The harness supports `--arms without,v070,v080`; the 2026-12-20 `with`/`without` two-arm selector is
no longer used by the runner, and its archived `results/` files are unchanged.

## Layout

- `base/` — minimal fixture: a dependency-free JavaScript/ESM expense service using `node:test`.
  No `.git`, `node_modules` or `HOME` files are versioned.
- `hidden/` — pre-registered hidden tests for `create-expense` (6 tests), `refunds` (6 tests) and
  `daily-report` (3 tests).
- `harness/` — dependency-free Node runner (`smoke`, `bench`, `summary`); supports
  `--arms without,v070,v080`.
- `results-0-8-0/` — archived 2026-12-25 three-arm run: 27 per-run JSONs, 27 gzipped raw `cmd`
  NDJSON (`*.ndjson.gz`), `mechanism-0-8-0.json` and `verification-0-8-0.json`.
- `results/` — archived 2026-12-20 two-arm run: per-run JSON (12), raw `cmd` NDJSON (12),
  `smoke.json` / `smoke.ndjson` and `aux-daily-report-sign-normalized.json`.
- `RESULTS.md` — full tables, per-task reading, verdict and caveats for the 2026-12-20 two-arm run.
- `RESULTS-0.8.0.md` — full tables, mechanism, anomalies and caveats for the 2026-12-25 three-arm
  run.

The harness writes additional logs (`*.prep.log`, `*.hidden.log`, `*.stderr.log`) and smoke files
under `smoke/` when run; those and temporary isolated `HOME` directories are not versioned.

## Artifacts

- Per-run result JSONs are versioned in git: they are small and diffable.
- Raw transcript NDJSON files are published as release assets; the repository only keeps a pointer
  and this README.
- The `.ndjson.gz` files already committed under `results-0-8-0/` (and the 0.7.0 result folders)
  stay where they are; git history is not rewritten.

## Metrics caveats

- **Codemode wraps MCP calls.** `parseNdjson` attributes direct `mcp__muninn__*` tool calls to
  `mcpCallsFromToolName` and references found inside `tool_input.code`/`script` to
  `mcpCallsFromCodemode`; `mcpCalls` remains their sum. Do not filter adoption metrics by
  `toolName` alone — that misses every Muninn call made from a codemode script.
- **Arguments inside codemode are not visible.** A `maxTokens` or `budget` written inside a script
  cannot be parsed from `call.input`, so `maxTokensArgCalls`/`budgetArgCalls` only cover direct
  arguments. The heuristic mention counters `maxTokensArgMentionsInCodemode` and
  `budgetArgMentionsInCodemode` count those script mentions without pretending they are parsed
  arguments.

## Prerequisites

- Node.js 20 or newer. The recorded runs used `v24.21.0` (Node 26 was requested but was not available
  on the hosts).
- Command Code CLI `cmd` on `PATH`, logged in so `~/.commandcode/auth.json` exists. The harness
  copies that file only into an ephemeral temp `HOME` (mode `0700`, file `0600`) with
  `--no-session` and strips `CMD_*`, `COMMANDCODE_*` and `MUNINN_*`; no credentials are written to
  this directory. The 2026-12-20 run used `cmd` v1.99.0; all 27 run JSONs from 2026-12-25 record
  v1.100.3.
- Built Muninn CLIs for the three-arm run. From the repository root:

  ```sh
  git worktree add ../muninn-v070 v0.7.0
  (cd ../muninn-v070 && npm ci && npm run build)
  git worktree add ../muninn-v080 v0.8.0
  (cd ../muninn-v080 && npm ci && npm run build)
  ```

  The `v070` and `v080` arms require `MUNINN_CLI_V070` and `MUNINN_CLI_V080` pointing at each built
  `dist/cli.js`; the harness exits with a clear error if either is missing. `MUNINN_CLI` remains the
  compatibility default (`../../dist/cli.js` relative to `bench/value-ab/`).

## Reproduce

From the repository root:

```sh
export MUNINN_CLI_V070="$PWD/../muninn-v070/dist/cli.js"
export MUNINN_CLI_V080="$PWD/../muninn-v080/dist/cli.js"
node bench/value-ab/harness/run.mjs smoke --arms without,v070,v080
node bench/value-ab/harness/run.mjs bench --tasks all --arms without,v070,v080 --reps 3
node bench/value-ab/harness/run.mjs summary
```

`--arms all` selects `without,v070,v080`. The 2026-12-20 two-arm run was recorded with a single
`MUNINN_CLI` and two arms (`with` / `without`, `--reps 2`); its artifacts live in `results/`.

What the harness does:

1. Copies `base/` into a fresh directory under `os.tmpdir()/muninn-value-ab-runs/<runId>/repo`.
2. Creates an isolated temp `HOME` and cleans the environment.
3. For `v070` and `v080`, runs `muninn setup --agent commandcode --project . --init` in the copy,
   seeds four `convention` observations with `memory save` (`money.cents`, `refunds.approval`,
   `api.idempotency`, `reports.daily`) and puts a `muninn` shim on `PATH`. The `without` arm removes
   MCP/rules/memory and strips `muninn` from `PATH`.
4. Runs `cmd -p <prompt> --output-format json --no-session --yolo --skip-onboarding
   --no-auto-update --no-skills --max-turns 40 -m deepseek/deepseek-v4.1-flash` with a 600 s timeout,
   using an identical prompt per task in every arm. Arm order is counterbalanced per repetition
   (`rep 0`: `without → v070 → v080`; `rep 1`: `v070 → v080 → without`; `rep 2`: `v080 → without →
   v070`).
5. After each agent run, copies the matching pre-registered hidden test into
   `test/__hidden__-*.test.mjs` and runs it with `TZ=America/Los_Angeles` (the agent runs with
   `TZ=UTC`, exposing local-vs-UTC date mistakes), then removes the copied test.
6. Removes temp run directories unless `--keep` is passed. `summary` renders the Markdown tables
   from the per-run JSON files.

Re-running writes new result files to `results/` (and overwrites smoke files under `smoke/`); copy or
archive `results/` first if you want to keep a recorded run untouched.

## Three-arm run (2026-12-25)

3 tasks × 3 arms (`without`, `v070`, `v080`) × 3 repetitions = 27 runs, no exclusions, Command Code
`cmd` v1.100.3 (as recorded in the run JSONs), `deepseek/deepseek-v4.1-flash`, Node `v24.21.0`.
Full tables, mechanism, anomalies and caveats are in [`RESULTS-0.8.0.md`](./RESULTS-0.8.0.md).

| Arm | Hidden tests | Input tokens (total) | Output tokens (total) | Wall s (total) | Median turns | MCP calls (errors) |
|---|---:|---:|---:|---:|---:|---:|
| `without` | 6/45 | 1,384,957 | 46,316 | 516.0 | 8 | 0 (0) |
| `v070` (0.7.0) | 32/45 | 3,772,853 | 156,566 | 1,353.1 | 12 | 96 (26) |
| `v080` (0.8.0) | 35/45 | 3,381,054 | 138,017 | 1,525.0 | 11 | 73 (15) |

`daily-report` fails in every arm (0/9 each: its pre-registered test does not discriminate), so the
discriminative totals are 6/36, 32/36 and 35/36. All 18 Muninn runs called MCP and 0/9 control runs
did; the 0.8.0 `maxTokens`/`muninn_kernel` surface did not activate (0 calls).

Reproduction order with the two tagged builds:

```sh
git worktree add ../muninn-v070 v0.7.0 && (cd ../muninn-v070 && npm ci && npm run build)
git worktree add ../muninn-v080 v0.8.0 && (cd ../muninn-v080 && npm ci && npm run build)
export MUNINN_CLI_V070="$PWD/../muninn-v070/dist/cli.js"
export MUNINN_CLI_V080="$PWD/../muninn-v080/dist/cli.js"
node bench/value-ab/harness/run.mjs smoke --arms without,v070,v080
node bench/value-ab/harness/run.mjs bench --tasks all --arms without,v070,v080 --reps 3
node bench/value-ab/harness/run.mjs summary
```

Archived artifacts for this run are in [`results-0-8-0/`](./results-0-8-0/) (27 run JSONs plus
gzipped NDJSON); the earlier 2026-12-20 two-arm run remains in `results/` and
[`RESULTS.md`](./RESULTS.md).

## Recorded two-arm run at a glance (2026-12-20)

`results/` and [`RESULTS.md`](./RESULTS.md) are the 2026-12-20 two-arm run (`with` vs `without`
Muninn, 12 runs):

| Task | With Muninn | Without Muninn |
|---|---|---|
| `refunds` | 12/12 | 0/12 |
| `create-expense` | 10/12 (amount checks 8/8) | 4/12 (amount checks 4/8) |
| `daily-report` | Inconclusive (raw 0/6) | Inconclusive (raw 0/6) |

All six `with` runs called Muninn (7–10 MCP calls, bootstrap and handoff in every run, zero CLI
calls); no `without` run called it. The treatment arm used more input tokens, turns and wall time —
the repository README summarizes the trade-off as roughly 2.5–3× input tokens and 2–3× wall time.
The comparison measures convention adherence, not efficiency. Full tables and caveats are in
[`RESULTS.md`](./RESULTS.md).

## Caveats (2026-12-20 two-arm run)

The caveats below apply to the archived `results/` two-arm run; the three-arm run's caveats are in
[`RESULTS-0.8.0.md`](./RESULTS-0.8.0.md).

- **`daily-report` pre-registered test is ambiguous.** The seeded convention did not specify whether
  daily totals are the gross positive sum of completed refunds or net expenses minus refunds. The
  pre-registered hidden tests assumed positive gross refund totals, so both arms scored **0/3** raw
  in both repetitions; the official pre-registered score stays raw. Both `with` runs implemented UTC
  day boundaries, per-currency totals, integer cents and exclusion of pending refunds, but returned
  negative net values (`-1250`, `-1750`). A **post-hoc auxiliary diagnostic** that normalizes the
  sign with `Math.abs` on the reconstructed code (`results/aux-daily-report-sign-normalized.json`)
  scored `with` 3/3 in both reps vs `without` 0/3 in both. That diagnostic only interprets the
  ambiguity; it is **not** the score and must not replace it.
- **`create-expense` scope.** The hidden tests include the global write-idempotency convention; one
  `with` run recovered that convention but treated it as outside the "validate amount" prompt and
  scored 4/6. The amount-convention subset is cleaner (8/8 vs 4/8), but the raw total is 10/12 vs
  4/12.
- **Small N and author-written tests.** N=2 per task/arm, one model, one CLI and one mini-repo, with
  visible variance (for example 4/6 vs 6/6 and 15–318 s durations). The hidden tests were written
  by the benchmark author, pre-validated to fail on `base/` and pass on a temporary reference
  implementation, and never modified after the runs.
- **No secrets or local state.** Versioned results contain normalized repo-relative paths, no
  tokens or credentials, no `node_modules` and no `HOME` copies. Raw harness logs are omitted.
