# Muninn A/B benchmark

This directory answers one question with reproducible data: **on a real task in
this repository, does an agent do better with Muninn than without it?**

It is a paired A/B harness, not a product feature. Everything lives outside the
npm package: `package.json` publishes only `dist`, `README.md` and `LICENSE`, so
`bench/` never ships to users. Verify with `npm pack --dry-run`.

## Quick start

```sh
npm ci
npm run build

# Shortest task, both arms, one repetition, real Command Code agent
node bench/run.mjs --task rules-refresh --arm both --agent cmd \
  --model deepseek/deepseek-v4.1-flash --reps 1 --max-turns 30

# Offline pipeline smoke (no model, no network)
node bench/run.mjs --task all --agent echo --arm without --reps 1

# Everything, paired, three repetitions
node bench/run.mjs --task all --arm both --agent cmd \
  --model <model-id> --reps 3
```

Results go to `bench/results/` (gitignored). `bench/PILOT.md` is the committed
record of the first real smoke. The summary table is written to
`bench/results/summary.md`.

Requirements: Node.js 20+, `git`, and for `--agent cmd`, the `cmd` CLI on
`PATH` with a logged-in account. The `echo` agent is offline and deterministic.
The harness adds no npm dependencies.

## Protocol

The unit of evidence is a **paired run**: the same task, base commit, prompt,
model and turn cap, executed once in each arm from a fresh clone.

1. **One clean clone per run.** `git clone --local` the repository, check out the
   task's `baseRef`, remove `origin`, prepare the arm, then replace the history
   with one root commit (`git checkout --orphan`, fixed author/date, every other
   ref deleted, reflogs expired, `git gc --prune=now`). Before the agent starts,
   the harness verifies that the solution commit and the base commit are gone
   from the clone's object database. The agent cannot recover the answer from
   refs, reflogs or dangling objects. The clone is a single prepared worktree.
2. **The prompt is identical in both arms.** Only the treatment differs: the
   with arm has the live Muninn build, project rules, seeded memory, MCP
   configuration and `muninn` on `PATH`; the without arm has none of those.
   There is no cherry-picking or hand-editing between runs.
3. **The with arm is built from the base commit, not from the host's current
   `dist`.** The clone's `npm run build` produces the Muninn that exists at the
   task's starting point. A newer installed Muninn could contain the feature the
   task asks for and would leak the solution. Do not substitute the host build.
4. **Hidden checks are outside the agent's worktree.** They are copied into the
   clone only after the agent finishes and the git stats are recorded. The agent
   never sees them.
5. **Repetitions are paired, not aggregated.** With `--reps N`, the arm order
   alternates (with → without on even reps, without → with on odd reps). The
   summary groups by task/arm/agent/model and reports means. Small N is noise;
   use at least 3–5 repetitions for a claim.
6. **The environment is shared.** Both arms use the same `cmd` version, model,
   turn cap, prompt, repository content and hidden checks. The only difference
   is the treatment.

### The `cmd` invocation

```sh
cmd -p "<prompt>" --output-format json --no-session --yolo \
  --skip-onboarding --no-auto-update --no-skills --max-turns N [-m model]
```

`--yolo` is the alias of `--dangerously-skip-permissions`. It is used instead of
`--permission-mode yolo` for a specific reason found while building this
harness: **a project `.mcp.json` is only loaded when the folder is trusted.**
`--permission-mode yolo` alone does not load it. `--trust` would load it but
writes an approval to `~/.commandcode/trusted-projects.json`; the harness must
not modify the user's global configuration. `--yolo` trusts project
configuration for that run without persisting it. This was verified with a real
`muninn_stats` MCP call before writing the harness.

The harness also gives `cmd` a temporary `HOME` containing only `auth.json` and
`config.json` copied from the real `~/.commandcode` (mode 0700/0600, cleaned
afterwards). That keeps the user's MCP servers (for example an unrelated
`coolify` server), taste and skills out of both arms and avoids any global
write. `--no-skills` keeps bundled skills out of the comparison as well.

### The two arms

**`with`**

- Builds the clone's Muninn (`npm run build`).
- Runs `muninn setup --agent commandcode --components rules` against the clone
  and a temporary home, so `AGENTS.md` gets the shared marked rules block.
- Seeds an isolated `MUNINN_HOME` with the task's 2–4 observations/handoff.
  The seed is committed only in the separate store; it is visible to the agent
  through `muninn_bootstrap`/`muninn_search`, not in the diff.
- Writes a **project-scope** `.mcp.json` with `cmd mcp add-json ... -s project`.
  The entry runs the clone's `dist/cli.js` through the absolute node executable,
  not through the CLI shim: the MCP client does not reliably inherit the shim
  PATH. The `muninn` shim remains on PATH for the agent's shell CLI. The server
  uses the clone's build and the isolated `MUNINN_HOME`, never the host repo.
- Creates a temporary `muninn` shim that executes the clone's
  `dist/cli.js` and prepends it to `PATH`, for the CLI workflow in the rules.
- If `cmd mcp add-json` fails, the harness appends a documented CLI-fallback
  block to `AGENTS.md` and keeps the CLI shim. The run JSON records
  `prep.mcp.wired: false` and a note. The arm is then a CLI arm, not an MCP arm.

**`without`**

- Strips the Muninn marked/legacy/CLI-fallback blocks from `AGENTS.md` and
  removes `.mcp.json`, `.muninn/` and known Muninn agent configs.
- Does not set `MUNINN_HOME`.
- Removes `PATH` directories that expose a global `muninn` executable.
- Keeps the repository source and documentation. The control is "no live
  Muninn tool, rules or seed", not "a different repository"; the task repository
  is Muninn itself.

The harness does not use `--trust`, does not write the user's
`~/.commandcode/mcp.json`, and does not touch any file outside the clone, the
temporary workspace and `bench/results/`. `--keep` leaves the workspace for
debugging; otherwise clones, seed stores, the temporary home and the
`node_modules` cache are removed, and the process group (MCP server included)
is stopped.

## Tasks

Every task is a real commit from the PR #4 / 0.6.0 history. `baseRef` is the
commit's parent; `solutionRef` is the commit that solved it. The prompt is an
issue-style description with the public contract, not the diff. The hidden
checks are the solution's tests or focused offline checks for the behavior.

| Task | Type | Base | Solution | Checks | Seed |
|---|---|---|---|---|---|
| `timeline` | feature | `5e8020b` | `9533131` | solution service test + CLI test | 3 |
| `agent-rules` | feature | `cf7ea3a` | `106cd81` | shared-rules test | 3 |
| `contract-environment` | bugfix | `c1b1e26` | `c159ac6` | full compiler test from the fix | 3 |
| `supersede-rejection` | behavior | `a803b66` | `5e8020b` | solution service test + CLI test | 3 |
| `rules-refresh` | refactor | `106cd81` | `5ab1212` | rules freshness test | 3 |

`rules-refresh` is the shortest task and is used for the real pilot. The other
tasks cover a feature with a JSON/CLI surface, a centralization refactor, a
compiler/environment bug and a schema/behavior change. Each task directory has a
short `README.md` with the exact check and seed rationale.

The seed is curated project memory: decisions, conventions, constraints or a
handoff that are not obvious from the base code. It is part of the treatment,
not a hint placed in the prompt. The without arm never sees it.

## Results and metrics

Each run writes:

- `<runId>.json` — the scored record: task, arm, agent, model, refs, status,
  usage, wall time, turns, tool calls, Muninn MCP/CLI calls,
  bootstrap/handoff, reads before the first edit, git diff/untracked/tests
  touched, per-check results and the prep record.
- `<runId>.ndjson` — the raw agent stream.
- `<runId>.stderr.log` — the agent's stderr (trust notices, turn-cap warnings).
- `<runId>.<check>.log` and `.vitest.json` — check output.

`summary.md` groups by task/arm/agent/model and adds paired deltas (with minus
without) for check pass rate, input/output tokens, wall time, turns, tool calls
and reads before the first edit.

Definitions worth knowing:

- **Status** is `parsed` when the final result line exists, `error` when the
  process failed without one, `timeout` when the wall clock killed it. A
  `max_turns` stop with a result line is still `parsed` and carries a note.
- **Input tokens** are cumulative across model requests; they grow with turns.
  `cache read` is the cached subset reported by the CLI, not a separate request.
- **Tool calls** count `tool_queued` events. MCP tools are named
  `mcp__muninn__muninn_*`; Muninn CLI calls are shell commands containing
  `muninn` or `dist/cli.js`.
- **Reads before edit** is a heuristic: unique `read_file` paths before the
  first `write_file`/`edit_file`/`apply_patch`/edit-like shell redirection.
- **Diff** is tracked insertions/deletions plus untracked files. The hidden
  checks are copied after this measurement and are not counted.
- **Cost** is `—` by default. The `cmd` NDJSON does not report a price. Add a
  `bench/pricing.json` map if you have prices; the harness computes an estimate
  and labels it as such. Token counts are the primary cost proxy.

## Adding a task

```
bench/tasks/<id>/
  task.json       # id, title, type, baseRef, solutionRef, prompt, seed, checks
  prompt.md       # issue-style description + public contract
  seed.json       # [{kind:"observation",category,key,title,content}, {kind:"handoff",...}]
  README.md       # base/solution, what the checks verify, why the seed matters
  checks/*.test.ts
```

`checks[].type` is `vitest` (with `file`) or `command` (with `script`). Vitest
checks are copied to the clone's `test/bench-hidden-*` and run with a host config
and a host setup file that isolates `MUNINN_HOME`; the clone's own test config is
not trusted for scoring. A command check is a Node script run with the clone as
`cwd` and is useful for pipeline tests. Validate a new task with
`--agent echo` before spending model tokens.

The prompt must state the public contract the hidden test asserts (names,
fields, flags, error semantics). It must not describe the implementation or the
solution diff. Avoid checks that depend on an undocumented internal name: a
correct alternative implementation would fail for the wrong reason.

## Verification and self-tests

```sh
node --test bench/test/harness.test.mjs   # parser, clean clone, echo pipeline
npm test                                  # includes test/bench-harness.test.ts
npm run typecheck
npm run build
npm pack --dry-run                        # bench/ must not appear
```

The self-test is offline and deterministic. It builds tiny Git fixtures, checks
that the solution commit is pruned, runs the echo agent through a command check
and asserts the metrics. It takes about a second; the Vitest wrapper budgets
under ten seconds. It does not need `cmd`, a model, network or the task suite.

The harness copies the host `node_modules` once per invocation into a temporary
cache and symlinks that sanitized cache into each clone. The symlink target is
the temp cache, not the host repository, so following it does not reveal the
host tree. The dependencies are not installed per run; run `npm ci` in the host
first.

## Limitations and construct validity

This is an honest instrument, not proof that "Muninn helps" in general.

- **Wiring is not usage.** The pilot wired the MCP, verified the seed and still
  saw zero Muninn calls from the task agent. A with arm with `Muninn MCP = 0`
  and `Bootstrap = 0` is a no-treatment run, not a memory effect. Check the
  usage columns before reading any delta.
- **The treatment is a bundle.** The with arm has MCP tools, project rules,
  seeded memory, a CLI and (if the agent uses it) the graph. A delta is not
  attributable to "memory alone". Read the `Muninn MCP`/`CLI`, `bootstrap` and
  `handoff` columns before attributing an effect.
- **The agent must have MCP wired.** `cmd` does, with `--yolo`; the harness
  verified a real `muninn_stats` call. Other agents may not support a per-run
  project MCP config. If wiring fails, the with arm is the documented CLI
  fallback and the README/PILOT must say so; it is then not an MCP benchmark.
- **The repository is Muninn itself.** The tasks are Muninn commits. The clone
  and its object database are pruned, and the with arm builds the tool from the
  base commit, so the solution is not in the tool. If you point the harness at
  a newer installed Muninn, this guarantee disappears.
- **The hidden checks are the solution's tests.** They can encode internal API
  names and the exact wording the prompt requests. They are a lower bound on
  correctness, not a general quality score. The prompts publish the contract to
  keep alternative correct implementations viable.
- **Small samples are noisy.** One model, one prompt, a handful of reps and
  nondeterministic generations. Interleaving reduces drift but does not remove
  model variance. Do not generalize from the pilot's N=1.
- **`cmd` usage is cumulative and unpriced.** Input tokens grow with turns;
  cache reads are a subset. The CLI does not report cost. Token counts and wall
  time are the comparable metrics.
- **The seed is authored.** It may bias the with arm toward the intended
  conventions. The seeds are documented per task; they are project memory, not
  the solution.
- **The control is not a different repository.** The without arm still contains
  the Muninn source and documentation; it lacks the live tool, rules and memory.
  That is the intended treatment, but it means "without Muninn" is not a
  knowledge-free baseline.
- **The environment is isolated, not a sandbox.** The temp `HOME` removes user
  MCP/taste/skills, and the clone has no host path in its configs, but a
  determined agent could explore the filesystem. Do not treat this as a security
  boundary.
- **The node_modules cache is shared** across runs in one invocation. Agents
  rarely edit dependencies; a malicious or unusual agent could. Delete the cache
  (or use `--keep` and inspect it) if that matters.
- **The CLI format can change.** The NDJSON parser ignores unknown events and
  counts malformed lines, but a future `cmd` release may change the event names.
  Re-run the pilot after upgrading.
- **`cmd` and the model are moving targets.** Record the observed model and
  `cmd --version` in every run JSON; compare only runs with the same values.

## CI and packaging

The repository test suite runs the offline self-test through
`test/bench-harness.test.ts`; it creates tiny temporary Git repositories and
needs no network, model or `cmd`. The harness itself is never imported by
`src/`. No CI workflow or publish configuration is touched by this directory.

`bench/results/` is gitignored. Commit curated summaries (for example
`bench/PILOT.md`) separately; do not commit raw per-run evidence, seeds with
private data or auth files.

## Why this shape

A benchmark that uses the host repository directly can leak the solution through
refs, tags or the host `dist`. A benchmark that uses the current Muninn as the
tool can leak a feature the task asks for. A benchmark whose checks live in the
clone can be edited by the agent. This harness closes those three holes first
and then measures: clean pruned clone, base-built tool, hidden checks copied
after the run, isolated home and paired arms.
