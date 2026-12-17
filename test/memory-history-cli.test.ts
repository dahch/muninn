import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { handleMemoryCommand } from "../src/commands/memory.js";
import { handleTimelineCommand } from "../src/commands/timeline.js";
import { MemoryService } from "../src/service/memory-service.js";

describe("versioned memory CLI", () => {
  let tempDir: string;
  let dbPath: string;
  let logs: string[];
  let errors: string[];

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "muninn-history-cli-"));
    dbPath = path.join(tempDir, "memory.db");
    logs = [];
    errors = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    });
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errors.push(args.map(String).join(" "));
    });
    process.exitCode = 0;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = 0;
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  async function memory(
    subcommand: string,
    args: Record<string, string | boolean | undefined> = {}
  ): Promise<void> {
    await handleMemoryCommand(subcommand, {
      "--db": dbPath,
      "--project": tempDir,
      ...args,
    });
  }

  function lastJson<T>(): T {
    return JSON.parse(logs[logs.length - 1]!) as T;
  }

  it("saves an entry with --key and reports it as current", async () => {
    await memory("save", {
      "--category": "decision",
      "--title": "CLI v1",
      "--content": "First version.",
      "--key": "cli-key",
      "--json": true,
    });

    const saved = lastJson<Record<string, unknown>>();
    expect(saved.category).toBe("decision");
    expect(saved.title).toBe("CLI v1");
    expect(saved.topic_key).toBe("cli-key");
    expect(saved.status).toBe("active");
    expect(saved.supersedes).toBeNull();
  });

  it("replaces with --supersedes and keeps both entries in history", async () => {
    await memory("save", {
      "--category": "decision",
      "--title": "CLI v1",
      "--content": "First version.",
      "--key": "cli-key",
      "--json": true,
    });
    const first = lastJson<Record<string, unknown>>();

    logs = [];
    await memory("save", {
      "--category": "decision",
      "--title": "CLI v2",
      "--content": "Second version.",
      "--supersedes": "cli-key",
      "--json": true,
    });
    const second = lastJson<Record<string, unknown>>();
    expect(second.topic_key).toBe("cli-key");
    expect(second.status).toBe("active");
    expect(second.supersedes).toBe(first.id);

    logs = [];
    await memory("list");
    const output = logs.join("\n");
    expect(output).toContain("(current)");
    expect(output).toContain("CLI v2");
    expect(output).not.toContain("CLI v1");

    logs = [];
    await memory("list", { "--json": true });
    const current = lastJson<Array<Record<string, unknown>>>();
    expect(current).toHaveLength(1);
    expect(current[0].id).toBe(second.id);
    expect(current[0].is_current).toBe(true);

    logs = [];
    await memory("list", { "--history": "cli-key" });
    const historyOutput = logs.join("\n");
    expect(historyOutput).toContain("History for key \"cli-key\"");
    expect(historyOutput).toContain("CLI v1");
    expect(historyOutput).toContain("CLI v2");
    expect(historyOutput).toContain("(current)");
    expect(historyOutput).toContain("supersedes:");
    expect(historyOutput).toContain("superseded_by:");

    logs = [];
    await memory("list", { "--history": "cli-key", "--json": true });
    const history = lastJson<{
      key: string;
      entries: Array<Record<string, unknown>>;
    }>();
    expect(history.key).toBe("cli-key");
    expect(history.entries.map((entry) => entry.title)).toEqual([
      "CLI v1",
      "CLI v2",
    ]);
    expect(history.entries[0].status).toBe("superseded");
    expect(history.entries[1].is_current).toBe(true);
  });

  it("rejects a duplicate active key with an actionable error", async () => {
    await memory("save", {
      "--category": "decision",
      "--title": "CLI v1",
      "--content": "First version.",
      "--key": "cli-key",
    });
    logs = [];
    await memory("save", {
      "--category": "decision",
      "--title": "CLI duplicate",
      "--content": "Should fail.",
      "--key": "cli-key",
    });

    expect(process.exitCode).toBe(1);
    const message = errors.join("\n");
    expect(message).toContain("already exists");
    expect(message).toContain("--supersedes cli-key");
    expect(message).toContain("--history cli-key");
  });

  it("lists a key history with the current marker", async () => {
    const service = new MemoryService({ dbPath, projectRoot: tempDir });
    try {
      const first = service.saveObservation({
        category: "convention",
        title: "Style v1",
        content: "First.",
        topicKey: "style-key",
      });
      service.saveObservation({
        category: "convention",
        title: "Style v2",
        content: "Second.",
        supersedes: "style-key",
      });
      service.db
        .prepare(
          "UPDATE observations SET created_at = '2026-01-01 00:00:01', updated_at = '2026-01-01 00:00:01' WHERE id = ?"
        )
        .run(first.id);
    } finally {
      service.close(true);
    }

    await memory("list", { "--history": "style-key" });
    const output = logs.join("\n");
    expect(output).toContain("Style v1");
    expect(output).toContain("Style v2");
    expect(output).toContain("(current)");
    expect(output).toContain("(superseded)");
  });

  it("prints a human timeline with type, scope, summary and origin", async () => {
    const service = new MemoryService({ dbPath, projectRoot: tempDir });
    try {
      const first = service.saveObservation({
        category: "decision",
        title: "Timeline v1",
        content: "First.",
        topicKey: "timeline-cli-key",
      });
      const second = service.saveObservation({
        category: "decision",
        title: "Timeline v2",
        content: "Second.",
        supersedes: "timeline-cli-key",
      });
      const handoff = service.saveHandoff({
        goal: "Timeline CLI handoff",
        state: "Open.",
      });
      service.db
        .prepare(
          "UPDATE observations SET created_at = '2026-01-01 00:00:01', updated_at = '2026-01-01 00:00:02' WHERE id = ?"
        )
        .run(first.id);
      service.db
        .prepare(
          "UPDATE observations SET created_at = '2026-01-01 00:00:03', updated_at = '2026-01-01 00:00:03' WHERE id = ?"
        )
        .run(second.id);
      service.db
        .prepare(
          "UPDATE handoffs SET created_at = '2026-01-01 00:00:04', updated_at = '2026-01-01 00:00:04' WHERE id = ?"
        )
        .run(handoff.id);
    } finally {
      service.close(true);
    }

    await handleTimelineCommand({
      "--db": dbPath,
      "--project": tempDir,
    });
    const output = logs.join("\n");
    expect(output).toContain("Timeline");
    expect(output).toContain("observation");
    expect(output).toContain("supersession");
    expect(output).toContain("handoff");
    expect(output).toContain("Timeline v1");
    expect(output).toContain("Timeline v2");
    expect(output).toContain("id:");
  });

  it("supports timeline JSON and filters", async () => {
    const service = new MemoryService({ dbPath, projectRoot: tempDir });
    try {
      const first = service.saveObservation({
        category: "decision",
        title: "Filter v1",
        content: "First.",
        topicKey: "filter-cli-key",
      });
      const second = service.saveObservation({
        category: "decision",
        title: "Filter v2",
        content: "Second.",
        supersedes: "filter-cli-key",
      });
      service.saveHandoff({ goal: "Filter handoff", state: "Open." });
      service.db
        .prepare(
          "UPDATE observations SET created_at = '2026-01-01 00:00:01', updated_at = '2026-01-01 00:00:02' WHERE id = ?"
        )
        .run(first.id);
      service.db
        .prepare(
          "UPDATE observations SET created_at = '2026-01-01 00:00:03', updated_at = '2026-01-01 00:00:03' WHERE id = ?"
        )
        .run(second.id);
    } finally {
      service.close(true);
    }

    await handleTimelineCommand({
      "--db": dbPath,
      "--project": tempDir,
      "--json": true,
    });
    const all = lastJson<Array<Record<string, unknown>>>();
    expect(all.length).toBeGreaterThanOrEqual(4);
    expect(all[0]).toHaveProperty("timestamp");
    expect(all[0]).toHaveProperty("type");
    expect(all[0]).toHaveProperty("scope");
    expect(all[0]).toHaveProperty("summary");
    expect(all[0]).toHaveProperty("id");

    logs = [];
    await handleTimelineCommand({
      "--db": dbPath,
      "--project": tempDir,
      "--type": "supersession",
      "--scope": "project",
      "--order": "asc",
      "--json": true,
    });
    const supersessions = lastJson<Array<Record<string, unknown>>>();
    expect(supersessions.length).toBeGreaterThanOrEqual(1);
    expect(supersessions.every((event) => event.type === "supersession")).toBe(
      true
    );

    logs = [];
    await handleTimelineCommand({
      "--db": dbPath,
      "--project": tempDir,
      "--type": "observation",
      "--limit": "1",
      "--json": true,
    });
    const limited = lastJson<Array<Record<string, unknown>>>();
    expect(limited).toHaveLength(1);
    expect(limited[0].type).toBe("observation");
  });

  it("rejects invalid timeline filters", async () => {
    await handleTimelineCommand({
      "--db": dbPath,
      "--project": tempDir,
      "--type": "bogus",
    });
    expect(process.exitCode).toBe(1);
    expect(errors.join("\n")).toContain("--type");
    process.exitCode = 0;

    await handleTimelineCommand({
      "--db": dbPath,
      "--project": tempDir,
      "--order": "sideways",
    });
    expect(process.exitCode).toBe(1);
    expect(errors.join("\n")).toContain("--order");
  });
});
