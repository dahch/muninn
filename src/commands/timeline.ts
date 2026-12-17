/**
 * `muninn timeline` — chronological activity derived from existing records.
 *
 * The timeline is a read-only projection: observations and handoffs contribute
 * their creation events, and a superseded row contributes a later supersession
 * event from its `updated_at`/`superseded_by` link. No timeline table exists.
 */
import chalk from "chalk";
import {
  MemoryService,
  type TimelineEventType,
  type TimelineOrder,
} from "../service/memory-service.js";
import { sanitizeTerminalText } from "../util/text.js";

export function printTimelineUsage(): void {
  console.log(`muninn timeline — chronological activity derived from existing records

Usage:
  muninn timeline [--type observation|handoff|supersession|all]
                  [--scope project|global|all] [--order asc|desc]
                  [--limit <n>] [--project <path>] [--db <path>] [--json]

Derives events from observations, handoffs and their supersession links.
Newest first by default; no timeline table is created.
`);
}

export async function handleTimelineCommand(
  args: Record<string, string | boolean | undefined>
): Promise<void> {
  if (args["--help"] || args["-h"]) {
    printTimelineUsage();
    return;
  }
  const dbPath = typeof args["--db"] === "string" ? args["--db"] : undefined;
  const projectRoot =
    typeof args["--project"] === "string" ? args["--project"] : undefined;

  try {
    for (const flag of ["--type", "--scope", "--order", "--limit"]) {
      if (args[flag] === true) {
        throw new Error(`${flag} requires a value`);
      }
    }

    const rawType =
      typeof args["--type"] === "string"
        ? args["--type"].trim().toLowerCase()
        : "all";
    const type = rawType.endsWith("s") ? rawType.slice(0, -1) : rawType;
    if (
      type !== "all" &&
      type !== "observation" &&
      type !== "handoff" &&
      type !== "supersession"
    ) {
      throw new Error(
        "--type must be observation, handoff, supersession or all"
      );
    }

    const scope =
      typeof args["--scope"] === "string"
        ? args["--scope"].trim().toLowerCase()
        : "project";
    if (scope !== "project" && scope !== "global" && scope !== "all") {
      throw new Error("--scope must be project, global or all");
    }

    const order =
      typeof args["--order"] === "string"
        ? args["--order"].trim().toLowerCase()
        : "desc";
    if (order !== "asc" && order !== "desc") {
      throw new Error("--order must be asc or desc");
    }

    let limit: number | undefined;
    if (typeof args["--limit"] === "string") {
      const parsed = Math.floor(Number(args["--limit"]));
      if (!Number.isFinite(parsed) || parsed < 1) {
        throw new Error("--limit requires a positive integer");
      }
      limit = parsed;
    }

    const service = new MemoryService({ dbPath, projectRoot });
    try {
      const events = service.getTimeline({
        type: type as TimelineEventType | "all",
        scope,
        order: order as TimelineOrder,
        limit,
      });
      if (args["--json"]) {
        console.log(JSON.stringify(events, null, 2));
        return;
      }
      if (events.length === 0) {
        console.log("No timeline events found.");
        return;
      }
      console.log(
        chalk.bold(
          `Timeline (${scope}, ${order === "desc" ? "newest first" : "oldest first"}, ${events.length} events)`
        )
      );
      for (const event of events) {
        const summary = sanitizeTerminalText(event.summary);
        const origin = event.replaces_id
          ? `id: ${event.id}, replaces: ${event.replaces_id}`
          : `id: ${event.id}`;
        console.log(
          `${chalk.dim(event.timestamp)}  ${event.type.padEnd(12)} ${event.scope.padEnd(7)}  ${summary}  ${chalk.dim(`(${origin})`)}`
        );
      }
    } finally {
      service.close?.();
    }
  } catch (err: unknown) {
    console.error(
      chalk.red(`Error: ${err instanceof Error ? err.message : String(err)}`)
    );
    process.exitCode = 1;
  }
}
