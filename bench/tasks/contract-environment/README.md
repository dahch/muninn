# Task: contract-environment

- **Type:** bugfix
- **Base:** `c1b1e26` (docs before the compiler fix)
- **Solution:** `c159ac6` — `fix(contracts): select per-file tsconfigs and collapse ambient noise`
- **Prompt:** [`prompt.md`](./prompt.md)
- **Check:** `compiler` is the solution's `test/contracts/compiler.test.ts`, with import paths adjusted for the benchmark test directory. It covers tsconfig selection/overrides, ambient declarations, the 40-file environment collapse, a real TS2307, the 25-diagnostic cap and the report markers.
- **Seed:** three entries on the environment/contract boundary, tsconfig selection and the cascade bug.

This is the largest task in the suite: the fix touches the compiler's config selection, program creation and diagnostic classification. The check is a copy of the commit's real test file, so it also keeps the pre-existing compiler behavior under test. The prompt states the public result fields (`configFiles`, `environment`, `truncated`) because they are part of the acceptance contract, not because they reveal the implementation.

The clone is pruned to a prepared root commit before the agent runs; the solution commit is not recoverable from refs or dangling objects.
