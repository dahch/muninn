# Task: supersede-rejection

- **Type:** behavior change
- **Base:** `a803b66` (dedup/hook work is present; no `supersedes` column)
- **Solution:** `5e8020b` — `feat(memory): add append-only supersession with --supersedes`
- **Prompt:** [`prompt.md`](./prompt.md)
- **Checks:** `service` is the solution's `test/supersession.test.ts` (with the duplicate error assertion loosened to `already exists`); `cli` covers `--supersedes`, `--history` and the duplicate rejection.
- **Seed:** three entries on append-only memory, the visible surfaces and the transaction/migration constraint.

The base schema already has `superseded_by` (it existed for dedup and handoffs) but not `supersedes`. The service test selects the new column, so the base fails immediately; the CLI check covers the user-facing part that the solution also changes. The prompt states the public error contract so a correct implementation is not punished for wording that differs from the commit.

The clone is pruned to a prepared root commit before the agent runs; the solution commit is not recoverable from refs or dangling objects.
