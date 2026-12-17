# Refresh outdated managed rules during setup

`muninn setup` writes the shared Muninn rules block into `AGENTS.md` and dedicated rules files. If the managed text drifts (older version, manual edit), setup currently treats it as present/stale and leaves it. `--status` and `--dry-run` must report the drift without writing; a normal setup must refresh only the managed content.

## Required behavior

- Re-export the shared constants from `src/setup/rules-target.ts` (at minimum `MUNINN_RULES_BLOCK`, `MUNINN_DEDICATED_RULES`, `MUNINN_RULES_BULLETS` and the `RULES_BULLETS` alias) from `src/agent-rules.ts`, so the writer and the status use one source.
- Compare the managed marked block (or the dedicated file identified by its ownership heading) with the current shared rules. Add the `outdated` state; keep `absent`, `present`, `stale` (legacy Huginn block) and `malformed` behavior.
- `getRulesTargetStatus` / `--status` and `--dry-run` are read-only. For an outdated managed block they report `State:   outdated` and a note to run setup without `--status`; the dry run reports `Outcome: written` and `Dry run: no files were written`.
- A normal setup rewrites the managed block/file in place, preserving surrounding user prose, reports `Outcome: written`, and a second run is byte-for-byte `present` (idempotent).
- A dedicated file whose content starts with `# Muninn project memory` but differs from the shared dedicated rules is `outdated` and is refreshed. A file that does not start with that heading is `malformed` and is not overwritten.
- A legacy Huginn block stays `stale` and is not replaced without `--force`.
- `muninn doctor` warns about outdated rules.
- Keep `npm test` and `npm run typecheck` green.
