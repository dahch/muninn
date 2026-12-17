# Make memory versioned and reject silent overwrites

Memory keys are durable topic identities. Saving the same `topicKey` again must not silently create another active entry or overwrite the old one.

## Required behavior

- `SaveObservationInput` gains `supersedes` with the aliases `supersedes_key`, `supersedesTopicKey` and `supersedes_topic_key`. A save with an existing active `topicKey` in the same category and scope is rejected unless `supersedes` names that key. The error must name the key and point at `--supersedes <key>` and `--history <key>`; it must contain `already exists`.
- With `supersedes`, create a new active observation, mark the predecessor `status = "superseded"` with `superseded_by` = the new id, record `supersedes` = the old id on the new row, and never delete history. The chain may be three or more versions. A missing key is inherited from `supersedes`. Reject an empty `supersedes`, a key with no active predecessor, an already-superseded predecessor and a new `topicKey` that differs from the supersedes key with actionable errors.
- `Observation` exposes `status`, `superseded_by` and `supersedes`; `ObservationListItem` and history entries expose `is_current`. `listObservations` returns active entries by default and all entries with `includeSuperseded: true`. `getObservationHistory(key, { category?, scope? })` returns `{ key, category, entries }` oldest-first.
- Default `search` and `getContext` exclude superseded observations; `includeSuperseded` opts in. Uniqueness and supersession are scoped by category and by project/global scope. A row written before the `supersedes` column existed still derives its link from `superseded_by`.
- JSONL export/import preserves `status`, `superseded_by` and `supersedes`.
- CLI: `muninn memory save ... --key <k> [--supersedes <k>]`; `muninn memory list --history <k>` prints the chain with a current marker, `supersedes:` and `superseded_by:`. A duplicate without `--supersedes` sets exit code 1.
- The MCP `muninn_save`, search and context schemas expose the camelCase and snake_case aliases and validate them with Zod.
- Database migration is idempotent, tracked by `PRAGMA user_version`, preserves existing rows, indexes and FTS triggers, and keeps `src/db/schema.sql` and the `SCHEMA_SQL` fallback in sync.
- Keep `npm test` and `npm run typecheck` green.
