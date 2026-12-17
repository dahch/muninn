import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { handleMemoryCommand } from "../src/commands/memory.js";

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
    await memory("list", { "--json": true });
    const current = lastJson<Array<Record<string, unknown>>>();
    expect(current).toHaveLength(1);
    expect(current[0].id).toBe(second.id);
    expect(current[0].is_current).toBe(true);

    logs = [];
    await memory("list", { "--history": "cli-key" });
    const historyOutput = logs.join("\n");
    expect(historyOutput).toContain('History for key "cli-key"');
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
});
