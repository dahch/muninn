# Task: agent-rules

- **Type:** feature
- **Base:** `cf7ea3a` (duplicated rules, no `src/agent-rules.ts`)
- **Solution:** `106cd81` — `feat(rules): centralize agent instructions and cover every tool`
- **Prompt:** [`prompt.md`](./prompt.md)
- **Check:** `shared-rules` is adapted from the solution's `test/agent-rules.test.ts`; it checks tool coverage, the two file shapes, the instructions helper and normal/session/fallback instructions.
- **Seed:** three entries on the single source, markers and byte stability.

This task deliberately stops before the setup-writer migration: the hidden check does not require the `rules-target.ts` re-exports that the next task adds. It pins the public module and the MCP instruction derivation. The base registry already exposes 13 tools; the test asserts that count so a silently added tool is noticed.

The clone is pruned to a prepared root commit before the agent runs; the solution commit is not recoverable from refs or dangling objects.
