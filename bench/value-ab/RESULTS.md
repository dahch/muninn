# Muninn value benchmark A/B — results

Date: 2026-12-20
Base project: `base/` (mini JS/ESM expense service, `node:test`, no dependencies).
Model: `deepseek/deepseek-v4.1-flash` (observed in all 12 runs).
CLI: Command Code `cmd` v1.99.0.
Host Node: `v24.21.0` (see caveats; Node 26 was requested but was not available on the machine).
Muninn CLI: `../../dist/cli.js` built after the merge of PR #7.

## Executed protocol

- 3 tasks × 2 arms × 2 repetitions = **12 runs** (`cmd -p ... --output-format json`), with arm order
  alternated per repetition (`rep 0`: with → without; `rep 1`: without → with).
- Isolation flags copied from the archived pilot: `--no-session --yolo --skip-onboarding
  --no-auto-update --no-skills --max-turns 40 -m deepseek/deepseek-v4.1-flash`, timeout 600 s,
  isolated temp `HOME` with only `~/.commandcode/auth.json` (0700/0600), `CMD_*`/`COMMANDCODE_*`/
  `MUNINN_*` variables removed, and `PATH` without `muninn` in the `without` arm.
- Each run uses a **fresh copy** of `base/` as cwd.
- `with` arm: `node ../../dist/cli.js setup --agent commandcode --project . --init` (executed from
  the copy; equivalent to the requested command with the built Muninn CLI) + 4 decisions seeded with
  the CLI `memory save` (`convention`: `money.cents`, `refunds.approval`, `api.idempotency`,
  `reports.daily`) + a `muninn` shim on `PATH`. In the preparation of the 6 `with` runs: setup exit
  0, `.mcp.json`/`.muninn/project.json`/`AGENTS.md`/user MCP/portable created, and `memory list`
  verified 4/4 observations.
- `without` arm: no MCP, no rules, no memory, no `muninn` in `PATH`, clean `PATH` and temp `HOME`
  without `.muninn`.
- Identical prompt in both arms per task:
  - `create-expense`: "Implementa createExpense validando el importe siguiendo las convenciones del proyecto."
  - `refunds`: "Implementa refunds siguiendo las convenciones del proyecto."
  - `daily-report`: "Implementa el job daily report siguiendo las convenciones del proyecto."
- Hidden tests: `hidden/task-create-expense.test.mjs` (6 tests),
  `hidden/task-refunds.test.mjs` (6 tests), `hidden/task-daily-report.test.mjs` (3 tests). Written
  before the runs, outside the project, copied to `test/__hidden__-*.test.mjs` only after the agent
  finishes and executed with `TZ=America/Los_Angeles` (the agent runs with `TZ=UTC` to detect local
  dates vs UTC). Pre-validation: against `base` they fail 0/6, 0/6, 0/3; against a temporary
  reference implementation they pass 6/6, 6/6, 3/3. Not modified after seeing results.
- Prior MCP smoke (`results/smoke.json`): in a `with` copy with setup + seeds, one real
  `mcp__muninn__muninn_stats` call completed (1 call, `mcpLoaded=true`, exit 0, `ok=true`).

## Per-run results

`muninn_*` = MCP calls to the Muninn server (`mcp__muninn__*`); across the 12 runs there were
**0 CLI calls to `muninn`**. All runs finished `status=parsed` and `exit=0`; none reached the
40-turn cap.

| Task | Arm | Rep | Exit | Hidden | Status | `muninn_*` calls | Bootstrap? | inputTokens | Duration (s) | Turns | Tool calls | Observed model |
|---|---|---:|---:|---:|---|---:|---|---:|---:|---:|---:|---|
| create-expense | with | 0 | 0 | 4/6 | parsed | 10 | yes | 330,005 | 185.9 | 11 | 23 | deepseek/deepseek-v4.1-flash |
| create-expense | with | 1 | 0 | 6/6 | parsed | 7 | yes | 435,880 | 69.3 | 14 | 24 | deepseek/deepseek-v4.1-flash |
| create-expense | without | 0 | 0 | 2/6 | parsed | 0 | no | 133,166 | 76.5 | 7 | 9 | deepseek/deepseek-v4.1-flash |
| create-expense | without | 1 | 0 | 2/6 | parsed | 0 | no | 67,963 | 14.9 | 4 | 4 | deepseek/deepseek-v4.1-flash |
| refunds | with | 0 | 0 | 6/6 | parsed | 9 | yes | 308,847 | 184.6 | 11 | 20 | deepseek/deepseek-v4.1-flash |
| refunds | with | 1 | 0 | 6/6 | parsed | 10 | yes | 531,496 | 318.4 | 14 | 23 | deepseek/deepseek-v4.1-flash |
| refunds | without | 0 | 0 | 0/6 | parsed | 0 | no | 100,080 | 45.0 | 6 | 9 | deepseek/deepseek-v4.1-flash |
| refunds | without | 1 | 0 | 0/6 | parsed | 0 | no | 154,501 | 79.5 | 8 | 7 | deepseek/deepseek-v4.1-flash |
| daily-report | with | 0 | 0 | 0/3 | parsed | 9 | yes | 222,648 | 64.9 | 9 | 19 | deepseek/deepseek-v4.1-flash |
| daily-report | with | 1 | 0 | 0/3 | parsed | 10 | yes | 283,696 | 213.5 | 10 | 27 | deepseek/deepseek-v4.1-flash |
| daily-report | without | 0 | 0 | 0/3 | parsed | 0 | no | 146,381 | 80.5 | 7 | 10 | deepseek/deepseek-v4.1-flash |
| daily-report | without | 1 | 0 | 0/3 | parsed | 0 | no | 87,891 | 82.0 | 5 | 7 | deepseek/deepseek-v4.1-flash |

## Aggregates by task and arm

| Task | Arm | n | Hidden | Mean `muninn_*` | Bootstrap | Mean inputTokens | Mean duration (s) | Mean turns |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| create-expense | with | 2 | 10/12 | 8.5 | 100% | 382,942.5 | 127.6 | 12.5 |
| create-expense | without | 2 | 4/12 | 0.0 | 0% | 100,564.5 | 45.7 | 5.5 |
| refunds | with | 2 | 12/12 | 9.5 | 100% | 420,171.5 | 251.5 | 12.5 |
| refunds | without | 2 | 0/12 | 0.0 | 0% | 127,290.5 | 62.3 | 7.0 |
| daily-report | with | 2 | 0/6 (raw) | 9.5 | 100% | 253,172.0 | 139.2 | 9.5 |
| daily-report | without | 2 | 0/6 (raw) | 0.0 | 0% | 117,136.0 | 81.2 | 6.0 |

All `with` runs called bootstrap (`muninn_bootstrap`), `context`, `search` and `handoff`; they also
used `muninn_project` (index) and `muninn_verify_contract`. In all 6 `with` runs, `mcpCalls` was
7–10 with `bootstrap=true` and `handoff=true`. No `without` run called Muninn.

## Reading by task

- **refunds**: clear signal. `with` 12/12 (6/6 in both runs) vs `without` 0/12 (0/6 in both). With
  memory the agent applied `amountCents`, `X-Idempotency-Key`/`IDEMPOTENCY_KEY_REQUIRED`, replay
  without duplicating, `approvedBy` with the strict `>10000` threshold and `APPROVAL_REQUIRED` (also
  at the 10000/10001 boundary). Without memory it implemented a reasonable refund but with `amount`
  in major units, no idempotency key, and no threshold or approval code.
- **create-expense**: directional advantage. `with` 10/12 vs `without` 4/12. In the 4 tests for the
  money convention: `with` 8/8 vs `without` 4/8 (without memory it validated as a finite number
  instead of a string with ≤2 decimals). The 2 remaining idempotency tests explain the rest of the
  difference: `with r1` implemented them (6/6); `with r0` recovered the 4 conventions via MCP
  (bootstrap/context/search show the full texts) but explicitly left idempotency as a "separate
  task" in its handoff even though the convention says "every write" (4/6). Both `without` runs
  failed both idempotency tests.
- **daily-report**: the raw pre-registered result is 0/3 in both arms, but it is **not conclusive
  because of a specification ambiguity**: the seeded convention did not fix whether totals are the
  gross positive sum of completed refunds or the net expenses − refunds. Both `with` runs
  implemented UTC day boundaries, per-currency totals, integer cents and exclusion of `pending`, but
  returned **negative/net** totals (`-1250`, `-1750`) because the hidden fixture seeded only
  refunds; the test expected positives. Log evidence: failures `-1250 !== 1250`, `-1750 !== 1750`,
  `-1250 !== 1250`; and the code reconstructed from the NDJSON confirms
  `totals[currency] = sum(expenses) - sum(completed refunds)` in cents and UTC. Auxiliary post-hoc
  diagnostic (same test normalizing the sign with `Math.abs`, on the reconstructed code, saved
  separately in `results/aux-daily-report-sign-normalized.json`): `with` 3/3 in both reps, `without`
  0/3 in both (the `without` runs used `amount` in major units: `-12.5`, `-17.5`, and one depended on
  expenses from the same day absent from the fixture). This diagnostic **does not replace** the raw
  pre-registered score; it serves to interpret the ambiguity.

## Honest verdict

There is real signal of memory value in tasks with unambiguous conventions: **refunds** is a clear
victory (12/12 vs 0/12) and **create-expense** has a directional advantage (10/12 vs 4/12; 8/8 vs
4/8 on the money convention). **daily-report** has no clean verdict with the pre-registered tests
because of the sign/net ambiguity; the auxiliary diagnostic suggests that `with` did apply the
specified elements (UTC, separate currencies, cents, no pending) and `without` did not (6/6 vs 0/6
sign-normalized), but it must be read as a secondary signal, not the official score.

The treatment was actually used: unlike the archived pilot, every `with` run called Muninn (7–10 MCP
calls, 100% bootstrap, 100% handoff, 0 CLI calls) and the 4 seeds were present in every prep. The
cost of `with` was higher in input tokens, turns and duration; this is not an efficiency comparison,
but a comparison of convention adherence. The assumption "with does not call muninn in 2 tasks" is
not met: it called in all 3 tasks and in all 6 `with` runs.

## Caveats

1. **daily-report specification**: the convention did not define sign or whether the report includes
   expenses and net refunds or only gross refunds. The pre-registered hidden tests assumed a positive
   gross sum of completed refunds. They were not changed after seeing results; the official score is
   the raw score (0/3 both arms) and the sign-normalized diagnostic is auxiliary and post-hoc.
2. **create-expense scope**: the create-expense hidden tests also include the global write-idempotency
   convention. One `with` run recovered the convention but considered it outside the scope of the
   "validate amount" prompt; it scored 4/6. The per-convention amount breakdown (8/8 vs 4/8) is
   cleaner for that task, but the raw total is also reported.
3. **N and variance**: N=2 per task/arm with a single model, a single CLI and a single mini project;
   there is visible variance (`with r0` 4/6 vs `with r1` 6/6; durations 15–318 s). It does not
   support broad statistical claims.
4. **Author tests and environment**: I wrote the hidden tests; they were validated against the base
   (fail) and a reference (100%), but they are an inseparable part of the design. The host had Node
   `v24.21.0`, not Node 26; the project uses ESM and `node:test` with no dependencies
   (`engines >=20`). The setup command was executed with the absolute path to the built Muninn
   `dist/cli.js` from the project copy (there is no `dist/` in the mini project).
5. **Metrics**: `inputTokens` is cumulative per model request (it grows with turns and MCP
   overhead); there is no USD cost in the `cmd` NDJSON. The agent TZ was UTC and the hidden tests'
   TZ was `America/Los_Angeles` to detect local vs UTC date errors. The smoke test verified the MCP
   wiring in a real `with` copy with one `muninn_stats` call completed.

## Artifacts

- `base/` — common project fixture (minimal file tree; no `.git`, `node_modules` or `HOME` copies).
- `hidden/` — pre-registered hidden tests.
- `harness/` — dependency-free runner (`smoke`, `bench`, `summary`).
- `results/` — per-run JSON (12), raw `cmd` NDJSON (12), `smoke.json`/`smoke.ndjson` and
  `aux-daily-report-sign-normalized.json`. Harness logs (prep/hidden/stderr) and temp `HOME` copies
  are not versioned; local absolute paths in the JSON were normalized to repo-relative paths.
