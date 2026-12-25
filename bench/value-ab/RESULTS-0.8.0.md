# Muninn value benchmark 3-arm (0.8.0) — results

Date: 2026-12-25
Base project: `base/` (mini JS/ESM expense service, `node:test`, no dependencies).
Model: `deepseek/deepseek-v4.1-flash` (observed in all 27 runs).
CLI: Command Code `cmd` v1.100.3 (recorded in all 27 run JSONs; the 2026-12-20 two-arm run recorded v1.99.0).
Host Node: `v24.21.0`.
Muninn versions: `0.7.0` = tag `v0.7.0` (`519e709`); `0.8.0` = tag `v0.8.0` (`89da3c0`). Versions come from `package.json` plus git tags; see caveats for the `--version` quirk.

| Arm | Muninn CLI | Version | CLI sha256 | AGENTS.md sha256 |
|---|---|---|---|---|
| without | — | — | — | — |
| v070 | `v070/dist/cli.js` | 0.7.0 | `a9f970d5006bb37ebb747a55be433b48df587e38ce2ea820ebd7d8db90795e77` | `27bc24d4f44c00e0b7e826cbbdfe22929c9f830769c7e5bc810dd576346de0c7` |
| v080 | `v080/dist/cli.js` | 0.8.0 | `2df8f7ac974fa7fe5e20eec2bf5aced631ce625174f977cbea16ed1514bf0db8` | `bedf3142ff42f364c5e86dc7f69702d9c28a7ff7e313b9b05e0ec7a733e2b535` |

## Executed protocol

- 3 tasks × 3 arms (`without`, `v070`, `v080`) × 3 repetitions = **27 runs**, with no exclusions.
- Counterbalanced arm order per repetition:
  - `rep 0`: `without → v070 → v080`
  - `rep 1`: `v070 → v080 → without`
  - `rep 2`: `v080 → without → v070`
- Same isolation flags and seeds as the 2026-12-20 two-arm run: `cmd -p <prompt> --output-format json --no-session --yolo --skip-onboarding --no-auto-update --no-skills --max-turns 40 -m deepseek/deepseek-v4.1-flash`, timeout 600 s, a fresh copy of `base/` per run, isolated temp `HOME` with only `~/.commandcode/auth.json` (0700/0600), `CMD_*`/`COMMANDCODE_*`/`MUNINN_*` stripped, and `PATH` without `muninn` in `without`.
- `v070` and `v080` selected via `MUNINN_CLI_V070` and `MUNINN_CLI_V080` respectively; each arm ran `muninn setup --agent commandcode --project . --init` plus the 4 seeded conventions (`convention`: `money.cents`, `refunds.approval`, `api.idempotency`, `reports.daily`) via CLI `memory save` and a `muninn` shim on `PATH`. `without` removes MCP/rules/memory and strips `muninn` from `PATH`.
- Harness smoke per arm passed before the bench: `without` mcpCalls=0, `v070` mcpCalls=1 (statsCalls=1), `v080` mcpCalls=1 (statsCalls=1); all status=`parsed`, exit 0, 0 MCP errors.
- Identical prompt per task across arms:
  - `create-expense`: "Implementa createExpense validando el importe siguiendo las convenciones del proyecto."
  - `refunds`: "Implementa refunds siguiendo las convenciones del proyecto."
  - `daily-report`: "Implementa el job daily report siguiendo las convenciones del proyecto."
- Hidden tests: `create-expense` (6), `refunds` (6), `daily-report` (3) — 15 per repetition; copied after the agent finishes and run with `TZ=America/Los_Angeles` while the agent runs with `TZ=UTC`. Pre-registered and unchanged.

## Aggregates by arm

| Arm | Runs | Hidden tests | Input tokens (total) | Input tokens (median) | Output tokens (total) | Output tokens (median) | Wall (s, total) | Wall (s, median) | Median turns | MCP calls (errors) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| without | 9 | 6/45 | 1,384,957 | 149,925 | 46,316 | 5,061 | 516.0 | 61.9 | 8 | 0 (0) |
| v070 | 9 | 32/45 | 3,772,853 | 383,094 | 156,566 | 15,838 | 1353.1 | 133.7 | 12 | 96 (26) |
| v080 | 9 | 35/45 | 3,381,054 | 327,156 | 138,017 | 11,563 | 1525.0 | 145.3 | 11 | 73 (15) |

## Aggregates by task and arm

| Task | Arm | Runs | Hidden tests | Input tokens (total) | Input tokens (median) | Output tokens (total) | Output tokens (median) | Wall (s, total) | Wall (s, median) | Median turns | MCP calls (errors) |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| create-expense | without | 3 | 6/18 | 420,016 | 129,897 | 15,101 | 5,061 | 193.9 | 65.3 | 7 | 0 (0) |
| create-expense | v070 | 3 | 16/18 | 922,015 | 315,062 | 31,210 | 7,816 | 336.0 | 102.1 | 12 | 25 (5) |
| create-expense | v080 | 3 | 18/18 | 968,017 | 327,156 | 29,356 | 9,591 | 422.0 | 145.3 | 11 | 25 (6) |
| refunds | without | 3 | 0/18 | 415,472 | 128,543 | 11,933 | 3,542 | 130.1 | 29.7 | 7 | 0 (0) |
| refunds | v070 | 3 | 16/18 | 1,807,157 | 636,579 | 83,741 | 29,964 | 701.7 | 212.4 | 15 | 39 (8) |
| refunds | v080 | 3 | 17/18 | 1,494,107 | 504,514 | 73,783 | 25,368 | 853.2 | 276.7 | 14 | 27 (5) |
| daily-report | without | 3 | 0/9 | 549,469 | 169,196 | 19,282 | 5,862 | 192.0 | 45.8 | 9 | 0 (0) |
| daily-report | v070 | 3 | 0/9 | 1,043,681 | 323,350 | 41,615 | 12,853 | 315.4 | 118.8 | 12 | 32 (13) |
| daily-report | v080 | 3 | 0/9 | 918,930 | 312,082 | 34,878 | 11,563 | 249.7 | 86.0 | 11 | 21 (4) |

## Per-run results

All 27 runs, no exclusions. `status` is the agent harness status; hidden tests are `passed/total`. JSON files in `results-0-8-0/` are named by `runId` (`<task>-<arm>-r<rep>-<suffix>.json`).

| Task | Arm | Rep | Hidden tests | Status | Turns | Input tokens | Wall (s) | MCP calls | MCP errors |
|---|---|---:|---:|---|---:|---:|---:|---:|---:|
| create-expense | without | 0 | 2/6 | parsed | 7 | 129,897 | 61.9 | 0 | 0 |
| create-expense | without | 1 | 2/6 | parsed | 9 | 172,563 | 65.3 | 0 | 0 |
| create-expense | without | 2 | 2/6 | parsed | 6 | 117,556 | 66.7 | 0 | 0 |
| create-expense | v070 | 0 | 4/6 | parsed | 12 | 315,062 | 61.5 | 7 | 2 |
| create-expense | v070 | 1 | 6/6 | parsed | 9 | 223,859 | 102.1 | 6 | 1 |
| create-expense | v070 | 2 | 6/6 | parsed | 12 | 383,094 | 172.4 | 12 | 2 |
| create-expense | v080 | 0 | 6/6 | parsed | 11 | 333,635 | 145.3 | 8 | 2 |
| create-expense | v080 | 1 | 6/6 | parsed | 12 | 327,156 | 130.9 | 7 | 2 |
| create-expense | v080 | 2 | 6/6 | parsed | 10 | 307,226 | 145.9 | 10 | 2 |
| refunds | without | 0 | 0/6 | parsed | 9 | 176,981 | 75.9 | 0 | 0 |
| refunds | without | 1 | 0/6 | parsed | 6 | 109,948 | 24.5 | 0 | 0 |
| refunds | without | 2 | 0/6 | parsed | 7 | 128,543 | 29.7 | 0 | 0 |
| refunds | v070 | 0 | 6/6 | parsed | 15 | 484,169 | 212.4 | 11 | 2 |
| refunds | v070 | 1 | 5/6 | parsed | 15 | 686,409 | 159.8 | 14 | 4 |
| refunds | v070 | 2 | 5/6 | parsed | 16 | 636,579 | 329.5 | 14 | 2 |
| refunds | v080 | 0 | 6/6 | parsed | 14 | 566,938 | 276.7 | 10 | 2 |
| refunds | v080 | 1 | 6/6 | parsed | 14 | 504,514 | 230.5 | 7 | 3 |
| refunds | v080 | 2 | 5/6 | parsed | 11 | 422,655 | 346.0 | 10 | 0 |
| daily-report | without | 0 | 0/3 | parsed | 11 | 230,348 | 110.2 | 0 | 0 |
| daily-report | without | 1 | 0/3 | parsed | 8 | 149,925 | 36.0 | 0 | 0 |
| daily-report | without | 2 | 0/3 | parsed | 9 | 169,196 | 45.8 | 0 | 0 |
| daily-report | v070 | 0 | 0/3 | parsed | 12 | 323,350 | 133.7 | 7 | 3 |
| daily-report | v070 | 1 | 0/3 | parsed | 12 | 407,848 | 118.8 | 16 | 8 |
| daily-report | v070 | 2 | 0/3 | parsed | 11 | 312,483 | 63.0 | 9 | 2 |
| daily-report | v080 | 0 | 0/3 | parsed | 11 | 317,460 | 86.0 | 7 | 2 |
| daily-report | v080 | 1 | 0/3 | parsed | 10 | 312,082 | 90.7 | 7 | 1 |
| daily-report | v080 | 2 | 0/3 | parsed | 11 | 289,388 | 73.0 | 7 | 1 |

## Mechanism

- Rules block injected and verified by sha256: `v070` `AGENTS.md` = `27bc24d4f44c00e0b7e826cbbdfe22929c9f830769c7e5bc810dd576346de0c7` (3299 bytes), `v080` = `bedf3142ff42f364c5e86dc7f69702d9c28a7ff7e313b9b05e0ec7a733e2b535` (4605 bytes); both match every run prep hash (`matchesRunPrep=true`). `without` has no setup, no `AGENTS.md` and no rules (`N/A`).
- Activation: all 18 Muninn runs called MCP (`9/9` `v070`, `9/9` `v080`), and `0/9` control runs did. `muninn_bootstrap` ran in 9/9 `v070` and 9/9 `v080` runs (20 tool calls total); `muninn_handoff` ran in 9/9 `v070` and 9/9 `v080` runs (42 tool calls total).
- `maxTokens`-parameter calls = 0 and `muninn_kernel` calls = 0 across all 27 runs (`0/9` `v080` runs used either; 0 `budget`-argument calls, 0 CLI kernel/`--max-tokens` calls, 0 malformed NDJSON lines). The 0.8.0 rules block mentions `maxTokens`, `muninn_kernel` and budget, so the 0.8.0 budget/kernel surface did not activate in this bench.
- MCP calls (errors): `v070` 96 (26), `v080` 73 (15), `without` 0 (0). Independent NDJSON re-parse matched every run JSON (`27/27` `mcpCallsParity`).

## Anomalies

- None: all 27 runs finished with `status=parsed`, `exitCode=0` and `timedOut=false` (`table.json` lists 0 anomalies).

## Caveats

- **N=3 and scope.** N=3 per task/arm, one model (`deepseek/deepseek-v4.1-flash`), one CLI, one mini-repo and author-written tests; there is visible variance (for example `create-expense` `v070` 4/6 vs 6/6 and per-run wall time from 24.5 s to 346.0 s). Broad statistical claims are not supported.
- **`daily-report` test fails in every arm.** The pre-registered test fails in all 9 runs of every arm (0/9 in `without`, 0/9 in `v070`, 0/9 in `v080`), so it does not discriminate; discriminative totals excluding `daily-report` are 6/36 (`without`), 32/36 (`v070`) and 35/36 (`v080`).
- **MCP tool errors counted as-is.** 26 errors in 96 `v070` calls and 15 errors in 73 `v080` calls (117 calls total) are included; no call or run was excluded.
- **Single-machine latency and medians.** Wall time, token medians and turns are from one machine; latency is not a latency benchmark, and `inputTokens` is cumulative per model request (it grows with turns and MCP overhead).
- **`--version` quirk.** `node dist/cli.js --version` prints `muninn 0.5.0` in both tags because `VERSION` is hardcoded in `src/cli.ts`; the versions in this report come from `package.json` plus git tags (`v0.7.0` `519e709`, `v0.8.0` `89da3c0`), not from `--version`.

## Reproduction

From the repository root, with a built Muninn CLI for each tag (Node.js 20+ and Command Code `cmd` logged in):

```sh
git worktree add ../muninn-v070 v0.7.0
(cd ../muninn-v070 && npm ci && npm run build)
git worktree add ../muninn-v080 v0.8.0
(cd ../muninn-v080 && npm ci && npm run build)

export MUNINN_CLI_V070="$PWD/../muninn-v070/dist/cli.js"
export MUNINN_CLI_V080="$PWD/../muninn-v080/dist/cli.js"

node bench/value-ab/harness/run.mjs smoke --arms without,v070,v080
node bench/value-ab/harness/run.mjs bench --tasks all --arms without,v070,v080 --reps 3
node bench/value-ab/harness/run.mjs summary
```

The harness writes per-run JSON and raw `cmd` NDJSON to `bench/value-ab/results/`; archive that directory as `results-0-8-0/` for this run. The archived NDJSON transcripts are stored gzipped as `*.ndjson.gz` (inspect with `gzip -dc`). `MUNINN_CLI_V070` / `MUNINN_CLI_V080` are required for the `v070` / `v080` arms (the harness exits with a clear error if unset); `MUNINN_CLI` remains the compatibility default (`../../dist/cli.js`). `summary` prints the Markdown tables from the per-run JSONs.

## Artifacts

- `results-0-8-0/` — 27 run JSONs, 27 gzipped NDJSON transcripts (`*.ndjson.gz`), `mechanism-0-8-0.json` and `verification-0-8-0.json`; local absolute paths were normalized (`v070/dist/cli.js`, `<bench>/...`).
- `harness/` — multi-arm runner (`smoke`, `bench`, `summary`; `--arms without,v070,v080`; requires `MUNINN_CLI_V070` / `MUNINN_CLI_V080`).
- `README.md` — layout and reproduction; `RESULTS.md` and `results/` hold the earlier 2026-12-20 two-arm run.
- `base/` and `hidden/` — project fixture and pre-registered hidden tests.
