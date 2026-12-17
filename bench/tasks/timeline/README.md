# Task: timeline

- **Type:** feature
- **Base:** `5e8020b` (supersession already exists; no timeline command)
- **Solution:** `9533131` — `feat(timeline): derive chronological activity from existing records`
- **Prompt:** [`prompt.md`](./prompt.md)
- **Checks:** `service` copies the solution's `test/timeline.test.ts`; `cli` covers the command's human/JSON output and filters.
- **Seed:** three entries about the read-only projection, scope rules and the next step.

The hidden service test is the real solution test, so it pins the event shape and the exact derivation of handoff/observation supersessions. The prompt states that public contract; it does not describe the implementation. The CLI check is adapted from the solution's history CLI tests so the command itself is scored, not only the service.

The base commit already has append-only supersession, so the fixture can create real version chains. The clone is pruned to a prepared root commit before the agent runs; the solution commit is not recoverable from refs or dangling objects.
