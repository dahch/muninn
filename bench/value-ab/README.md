# Muninn value A/B benchmark

Slim, reproducible version of the out-of-repo A/B experiment that measures whether Muninn's memory
helps a coding agent follow project conventions. The recorded run used a tiny expense service with
three hidden-test tasks, two arms (`with` and `without` Muninn), two repetitions per arm and task,
and one model.

## Layout

- `base/` — minimal fixture: a dependency-free JavaScript/ESM expense service using `node:test`.
  No `.git`, `node_modules` or `HOME` files are versioned.
- `hidden/` — pre-registered hidden tests for `create-expense` (6 tests), `refunds` (6 tests) and
  `daily-report` (3 tests).
- `harness/` — dependency-free Node runner (`smoke`, `bench`, `summary`).
- `results/` — per-run JSON (12), raw `cmd` NDJSON (12), `smoke.json` / `smoke.ndjson` and
  `aux-daily-report-sign-normalized.json`.
- `RESULTS.md` — full tables, per-task reading, verdict and caveats for the recorded run.

The harness writes additional logs (`*.prep.log`, `*.hidden.log`, `*.stderr.log`) when run; those
and temporary isolated `HOME` directories are not versioned.

## Prerequisites

- Node.js 20 or newer. The recorded run used `v24.21.0` (Node 26 was requested but was not available
  on the host).
- Command Code CLI `cmd` v1.99.0 on `PATH`, logged in so `~/.commandcode/auth.json` exists. The
  harness copies that file only into an ephemeral temp `HOME` (mode `0700`, file `0600`) with
  `--no-session` and strips `CMD_*`, `COMMANDCODE_*` and `MUNINN_*`; no credentials are written to
  this directory.
- A built Muninn CLI. From the repository root:

  ```sh
  npm ci
  npm run build
  ```

  The harness defaults to `../../dist/cli.js` relative to `bench/value-ab/`; override it with
  `MUNINN_CLI=/absolute/path/to/dist/cli.js`.

## Reproduce

From the repository root:

```sh
node bench/value-ab/harness/run.mjs smoke
node bench/value-ab/harness/run.mjs bench --tasks all --arms both --reps 2
node bench/value-ab/harness/run.mjs summary
```

What the harness does:

1. Copies `base/` into a fresh directory under `os.tmpdir()/muninn-value-bench-runs/<runId>/repo`.
2. Creates an isolated temp `HOME` and cleans the environment.
3. For the `with` arm, runs `muninn setup --agent commandcode --project . --init` in the copy,
   seeds four `convention` observations with `memory save` (`money.cents`, `refunds.approval`,
   `api.idempotency`, `reports.daily`) and puts a `muninn` shim on `PATH`. The `without` arm removes
   MCP/rules/memory and strips `muninn` from `PATH`.
4. Runs `cmd -p <prompt> --output-format json --no-session --yolo --skip-onboarding
   --no-auto-update --no-skills --max-turns 40 -m deepseek/deepseek-v4.1-flash` with a 600 s timeout,
   using an identical prompt per task in both arms.
5. After each agent run, copies the matching pre-registered hidden test into
   `test/__hidden__-*.test.mjs` and runs it with `TZ=America/Los_Angeles` (the agent runs with
   `TZ=UTC`, exposing local-vs-UTC date mistakes), then removes the copied test.
6. Removes temp run directories unless `--keep` is passed. `summary` renders the Markdown tables
   from the per-run JSON files.

Re-running writes new result files (and overwrites `smoke.json` / `smoke.ndjson`); copy or archive
`results/` first if you want to keep the recorded run untouched.

## Recorded run at a glance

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

## Caveats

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
