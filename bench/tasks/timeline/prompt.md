# Add a derived chronological activity timeline

Muninn already records observations, session handoffs and supersession links, but there is no way to see what happened in order. Add a read-only timeline that derives events from the existing rows. Do not add a timeline table or a schema migration for it.

## Required surface

- `MemoryService.getTimeline(options?: { type?: "observation" | "handoff" | "supersession" | "all"; scope?: "project" | "global" | "all"; order?: "asc" | "desc"; limit?: number }): TimelineEvent[]`
- `TimelineEvent` (snake_case fields are part of the public JSON):

```ts
interface TimelineEvent {
  id: string;
  type: "observation" | "handoff" | "supersession";
  source_type: "observation" | "handoff";
  timestamp: string;
  scope: "project" | "global";
  summary: string;
  title?: string;
  category?: string | null;
  status?: string;
  key?: string | null;
  replaces_id?: string | null;
  replaces_title?: string | null;
  project_id?: string;
}
```

- `muninn timeline [--type observation|handoff|supersession|all] [--scope project|global|all] [--order asc|desc] [--limit <n>] [--project <path>] [--db <path>] [--json]`
- Defaults: all types, project scope, newest first, no limit. `--limit` applies after ordering. `--json` prints the events array.
- Observations contribute their creation event; a superseded observation also contributes a supersession event at its `updated_at`, with `replaces_id`/`replaces_title` pointing at the newer row. Handoffs contribute creation events and, when the project's handoff is superseded by a newer one, a supersession event. Handoffs are project-only; `scope: "all"` combines project and global observations/supersessions but never global handoffs.
- An observation event carries `category`, `key` and `status` (`active` or `superseded`). A supersession summary names both the replaced and the replacing entry.
- Summaries are bounded to 160 characters and terminal output is sanitized. The human output has a header and one line per event with type, scope, summary and id.
- Validate `--type`, `--scope`, `--order` and `--limit` with actionable errors and exit code 1 on failure.
- Add tests and keep `npm test` and `npm run typecheck` green.
