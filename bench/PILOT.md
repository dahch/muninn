# Pilot: rules-refresh A/B

Date: 2026-12-17
Task: `rules-refresh` (the shortest task, base `106cd81`, solution `5ab1212`)
Agent: `cmd` 1.99.0
Model: `deepseek/deepseek-v4.1-flash`
Repetitions: 1 per arm

Command:

```sh
node bench/run.mjs --task rules-refresh --arm both --agent cmd \
  --model deepseek/deepseek-v4.1-flash --reps 1 --max-turns 30 --timeout 600
```

Raw evidence is in `bench/results/` (gitignored). This file is the committed
reading; the table is copied from the run records, not hand-written from memory.

## Result

Both arms finished `parsed` (no timeout, no harness error), both changed the
code, and both failed the same hidden assertion. The with arm was cheaper in
this single pair; that difference is not attributable to Muninn because the
agent never called it.

| Arm | Checks | Hidden tests | Input tok | Output tok | Cache read | Wall | Turns | Tools | Muninn MCP | Muninn CLI | Bootstrap | Handoff | Reads before edit | Diff |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|
| with | 0/1 | 2/3 | 1,257,147 | 18,415 | 1,153,280 | 228.1 s | 19 | 37 | 0 | 0 | 0% | 0% | 4 | 5 files, +47/−49 |
| without | 0/1 | 2/3 | 1,851,962 | 21,300 | 1,735,424 | 249.6 s | 22 | 45 | 0 | 0 | 0% | 0% | 5 | 8 files, +199/−52 |

Paired delta (with − without): check pass rate `0`; input tokens `−594,815
(−32%)`; output tokens `−2,885 (−14%)`; wall `−21.4 s (−9%)`; turns `−3
(−14%)`; tool calls `−8 (−18%)`; reads before first edit `−1`.

The failing check was the same in both runs:

```
expected 'Cursor (cursor)\n  Path: …' to contain
'run setup without --status to refresh'
```

The state (`outdated`), the read-only status/dry-run behavior, the refresh and
the idempotence passed. The missing item is the exact operator note the prompt
asked for. That is a real incompleteness, not an environment failure.

## The key anomaly: wired but unused

The with arm had:

- a project `.mcp.json` wired (`prep.mcp.wired: true`) and committed in the
  prepared clone;
- the Muninn rules block present in `AGENTS.md` (`State: present`);
- an isolated `MUNINN_HOME` with the two observations and the handoff, verified
  by `memory list`/`memory brief`;
- `muninn` on `PATH` for the CLI.

Yet the run made **zero** `mcp__muninn__*` calls, zero `muninn` CLI calls, and
never bootstrapped or handed off. The model read source/tests, grepped, edited
and ran the suite. The rules and the seed were available; they were not
consulted.

I validated that this is agent behavior, not a broken server. With the same
prepared clone, the same temporary `HOME`, `--yolo` and model, a direct prompt
("Call the muninn_stats tool…") produced a real
`mcp__muninn__muninn_stats` call: 54,885 input / 130 output tokens, 8.4 s,
final text `DONE`. The MCP wiring works. The task prompt simply did not make the
agent use it.

Therefore this pilot is **not** evidence that memory fails to help. It is
evidence that a correctly wired with arm can be a no-treatment run when the
agent ignores the tools. The with arm's lower token/time numbers cannot be
credited to memory retrieval; the seed was never read.

## The first attempt (discarded)

The first pair used `.mcp.json` with `command: "muninn"` (the CLI shim). The MCP
client did not load it, and the with arm still passed 3/3 while the without arm
failed 2/3 (the same missing note). The with arm had zero Muninn calls. That
apparent win was a false positive from a wiring mistake: the with arm had the
rules text but no live tool.

I changed the entry to the absolute node executable plus the clone's
`dist/cli.js`, verified `muninn_stats` directly, and re-ran the pair above. The
first run's raw files were discarded. Its lesson is in the README: verify a
direct MCP call before trusting a with-arm result, and read the usage columns.

Two N=1 pairs also disagreed (first with 3/3 vs without 2/3; second both 2/3).
That is run-to-run model variance, not a treatment effect. The full bench needs
repetitions and more tasks.

## Cost and time

`cmd`'s NDJSON does not report a per-run price, so `costUsd` is `null`/`—`.
The comparable proxies are tokens and wall time:

- with: 1,257,147 input / 18,415 output / 228 s.
- without: 1,851,962 input / 21,300 output / 250 s.
- direct MCP sanity probe: 54,885 input / 130 output / 8.4 s.

Input tokens are cumulative across model requests, so the without arm's higher
count mostly reflects its extra turns and the larger files it opened. Cache
reads are the cached subset. If you need money, add `bench/pricing.json`; the
harness labels the estimate and the default stays `—`.

## Honest reading

- The harness works end to end: pruned clone, base-built with arm, isolated
  seed, project MCP, hidden checks, per-check output, metrics and cleanup.
- The task is small and both arms implemented most of it. The single failed
  string is a real acceptance miss; it is not a memory effect.
- The with arm did not use the treatment. A with arm with `Muninn MCP = 0` and
  `Bootstrap = 0` should be read as "the agent did not use memory", not as
  "memory did not help".
- The first attempt is a warning: a with arm can pass without any live tool.
  Always inspect the usage columns and keep the direct MCP probe in the loop.

## What I would run next

1. A task whose seed contains a convention that is genuinely hard to infer
   (for example a compatibility or migration rule), and a prompt that makes the
   bootstrap/first-action requirement explicit in the repository rules.
2. `--reps 5` on 3–5 tasks, with the same model, and report usage columns
   alongside check pass rate. A full run:

   ```sh
   node bench/run.mjs --task all --arm both --agent cmd \
     --model deepseek/deepseek-v4.1-flash --reps 5 --max-turns 60 \
     --out bench/results/full
   ```

3. If the with arm still never calls Muninn, that is an adoption finding about
   the rules/agent, not a benchmark bug. Fix the activation, not the prompt's
   A/B symmetry.
