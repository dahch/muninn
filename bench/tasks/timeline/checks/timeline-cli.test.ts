import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { handleTimelineCommand } from "../src/commands/timeline.js";
import { MemoryService } from "../src/service/memory-service.js";

describe("timeline CLI", () => {
  let tempDir: string;
  let dbPath: string;
  let logs: string[];
  let errors: string[];

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "muninn-timeline-cli-"));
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

  function lastJson<T>(): T {
    return JSON.parse(logs[logs.length - 1]!) as T;
  }

  it("prints human and JSON events and applies filters", async () => {
    const service = new MemoryService({ dbPath, projectRoot: tempDir });
    try {
      const first = service.saveObservation({
        category: "decision",
        title: "Timeline v1",
        content: "First version.",
        topicKey: "timeline-cli-key",
      });
      const second = service.saveObservation({
        category: "decision",
        title: "Timeline v2",
        content: "Second version.",
        supersedes: "timeline-cli-key",
      });
      service.saveHandoff({ goal: "Timeline CLI handoff", state: "Open." });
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

    await handleTimelineCommand({ "--db": dbPath, "--project": tempDir });
    const output = logs.join("\n");
    expect(output).toContain("Timeline");
    expect(output).toContain("observation");
    expect(output).toContain("supersession");
    expect(output).toContain("handoff");
    expect(output).toContain("Timeline v1");
    expect(output).toContain("Timeline v2");
    expect(output).toContain("id:");

    logs = [];
    await handleTimelineCommand({
      "--db": dbPath,
      "--project": tempDir,
      "--json": true,
    });
    const all = lastJson<Array<Record<string, unknown>>>();
    expect(all.length).toBeGreaterThanOrEqual(4);
    for (const key of ["timestamp", "type", "scope", "summary", "id"]) {
      expect(all[0]).toHaveProperty(key);
    }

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

  it("rejects invalid filters", async () => {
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
