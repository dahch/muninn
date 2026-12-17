# Task: rules-refresh

- **Type:** refactor / behavior
- **Base:** `106cd81` (shared rules module exists; setup writer still has a copy)
- **Solution:** `5ab1212` — `feat(setup): refresh outdated rules from the shared source`
- **Prompt:** [`prompt.md`](./prompt.md)
- **Check:** `rules` covers the shared-block equality, the marked block status/dry-run/refresh/idempotence, the dedicated drift and the malformed-file refusal.
- **Seed:** three entries on byte comparison, read-only status and the dedicated/marked ownership model.

This is the shortest task in the suite and the pilot task. It builds on the previous feature: the shared `src/agent-rules.ts` already exists at the base, so the work is the freshness comparison, the re-exports and the refresh path. The check asserts the existing `written`/`present`/`stale` behavior as well as the new `outdated` state.

The clone is pruned to a prepared root commit before the agent runs; the solution commit is not recoverable from refs or dangling objects.
