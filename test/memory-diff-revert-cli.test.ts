import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { handleMemoryCommand } from "../src/commands/memory.js";
import { MemoryService } from "../src/service/memory-service.js";

function uniquePrefix(id: string, allIds: string[]): string {
  for (let length = 4; length <= id.length; length++) {
    const prefix = id.slice(0, length);
    if (allIds.filter((candidate) => candidate.startsWith(prefix)).length === 1) {
      return prefix;
    }
  }
  return id;
}

describe("memory diff and revert CLI", () => {
  let tempDir: string;
  let dbPath: string;
  let logs: string[];
  let errors: string[];

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "muninn-diff-cli-"));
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
    args: Record<string, string | boolean | undefined> = {},
    positionals: string[] = []
  ): Promise<void> {
    await handleMemoryCommand(
      subcommand,
      { "--db": dbPath, "--project": tempDir, ...args },
      positionals
    );
  }

  function lastJson<T>(): T {
    return JSON.parse(logs[logs.length - 1]!) as T;
  }

  function createChain(key = "cli-diff-key") {
    const service = new MemoryService({ dbPath, projectRoot: tempDir });
    try {
      const v1 = service.saveObservation({
        category: "decision",
        title: "Storage v1",
        content: "alpha\nbeta\ngamma",
        topicKey: key,
        tags: ["infra"],
      });
      const v2 = service.saveObservation({
        category: "decision",
        title: "Storage v2",
        content: "alpha\nbeta\ngamma",
        supersedes: key,
      });
      const v3 = service.saveObservation({
        category: "decision",
        title: "Storage v2",
        content: "alpha\nBETA\ngamma",
        supersedes: key,
      });
      return { v1, v2, v3 };
    } finally {
      service.close(true);
    }
  }

  it("prints a readable unified diff and supports --from/--to with id prefixes", async () => {
    const { v1, v2, v3 } = createChain();

    await memory("diff", {}, ["cli-diff-key"]);
    const human = logs.join("\n");
    expect(human).toContain(`--- v2 (${v2.id})`);
    expect(human).toContain(`+++ v3 (${v3.id})`);
    expect(human).toContain("Only the content changed");
    expect(human).toContain("-beta");
    expect(human).toContain("+BETA");
    expect(human).not.toContain("Revert reason:");
    expect(process.exitCode).toBe(0);

    logs = [];
    await memory("diff", { "--json": true }, ["cli-diff-key"]);
    const json = lastJson<{
      key: string;
      category: string;
      scope: string;
      from: { id: string; version: number; title: string; content: string };
      to: { id: string; version: number; title: string; content: string };
      titleChanged: boolean;
      contentChanged: boolean;
      diff: string;
    }>();
    expect(json).toMatchObject({
      key: "cli-diff-key",
      category: "decision",
      scope: "project",
      titleChanged: false,
      contentChanged: true,
    });
    expect(json.from).toMatchObject({
      id: v2.id,
      version: 2,
      title: "Storage v2",
      content: "alpha\nbeta\ngamma",
    });
    expect(json.to).toMatchObject({
      id: v3.id,
      version: 3,
      title: "Storage v2",
      content: "alpha\nBETA\ngamma",
    });
    expect(json.diff).toContain(`--- v2 (${v2.id})`);
    expect(json.diff).toContain(`+++ v3 (${v3.id})`);

    logs = [];
    const prefix = uniquePrefix(v3.id, [v1.id, v2.id, v3.id]);
    await memory(
      "diff",
      { "--from": "v1", "--to": prefix, "--json": true },
      ["cli-diff-key"]
    );
    const explicit = lastJson<{
      from: { id: string; version: number };
      to: { id: string; version: number };
      titleChanged: boolean;
      contentChanged: boolean;
      diff: string;
    }>();
    expect(explicit.from.id).toBe(v1.id);
    expect(explicit.from.version).toBe(1);
    expect(explicit.to.id).toBe(v3.id);
    expect(explicit.titleChanged).toBe(true);
    expect(explicit.contentChanged).toBe(true);
    expect(explicit.diff).toContain("Title:");
    expect(explicit.diff).toContain("Content:");

    logs = [];
    await memory(
      "diff",
      { "--from": "v3", "--to": "v3", "--json": true },
      ["cli-diff-key"]
    );
    const unchanged = lastJson<{
      titleChanged: boolean;
      contentChanged: boolean;
      diff: string;
    }>();
    expect(unchanged.titleChanged).toBe(false);
    expect(unchanged.contentChanged).toBe(false);
    expect(unchanged.diff).toBe("");

    logs = [];
    await memory("diff", { "--from": "v3", "--to": "v3" }, ["cli-diff-key"]);
    expect(logs.join("\n")).toMatch(/No changes between v3/);
  });

  it("fails with clear errors and a non-zero exit code for diff misuse", async () => {
    await memory("diff", {}, ["missing-key"]);
    expect(process.exitCode).toBe(1);
    expect(errors.join("\n")).toContain('No observations found for key "missing-key"');

    process.exitCode = 0;
    errors = [];
    createChain("cli-diff-key");
    const service = new MemoryService({ dbPath, projectRoot: tempDir });
    try {
      service.saveObservation({
        category: "decision",
        title: "Single version",
        content: "Only body",
        topicKey: "single-chain",
      });
    } finally {
      service.close(true);
    }
    await memory("diff", {}, ["single-chain"]);
    expect(process.exitCode).toBe(1);
    expect(errors.join("\n")).toContain("only one version");

    process.exitCode = 0;
    errors = [];
    await memory("diff", { "--from": "v99" }, ["cli-diff-key"]);
    expect(process.exitCode).toBe(1);
    expect(errors.join("\n")).toContain('Version "v99" does not exist');

    process.exitCode = 0;
    errors = [];
    await memory("diff", { "--from": true }, ["cli-diff-key"]);
    expect(process.exitCode).toBe(1);
    expect(errors.join("\n")).toContain("--from requires a value");
  });

  it("reverts from the CLI, records the reason visibly and is idempotent", async () => {
    const { v1, v3 } = createChain("revert-cli-key");

    await memory(
      "revert",
      { "--to": "v1", "--reason": "Restored after regression" },
      ["revert-cli-key"]
    );
    expect(process.exitCode).toBe(0);
    const output = logs.join("\n");
    expect(output).toContain("Reverted key");
    expect(output).toContain("Reason: Restored after regression");

    const service = new MemoryService({ dbPath, projectRoot: tempDir });
    let entryCount = 0;
    try {
      const history = service.getObservationHistory("revert-cli-key");
      entryCount = history.entries.length;
      expect(entryCount).toBe(4);
      const current = history.entries.at(-1)!;
      expect(current.is_current).toBe(true);
      expect(current.title).toBe(v1.title);
      expect(current.content).toBe(v1.content);
      expect(current.supersedes).toBe(v3.id);
      expect(JSON.parse(current.tags ?? "[]")).toContain(
        "revert-reason: Restored after regression"
      );
    } finally {
      service.close(true);
    }

    logs = [];
    await memory("list", { "--history": "revert-cli-key" });
    const historyOutput = logs.join("\n");
    expect(historyOutput).toContain("agent: muninn-revert");
    expect(historyOutput).toContain(
      "tags: infra, revert-reason: Restored after regression"
    );
    expect(historyOutput).toMatch(
      /agent: muninn-revert\s+tags: infra, revert-reason: Restored after regression/
    );

    logs = [];
    await memory("diff", {}, ["revert-cli-key"]);
    expect(process.exitCode).toBe(0);
    const diffOutput = logs.join("\n");
    expect(diffOutput).toContain("Revert reason: Restored after regression");
    expect(diffOutput).toContain("--- v3");
    expect(diffOutput).toContain("+++ v4");

    logs = [];
    await memory(
      "diff",
      { "--from": "v1", "--to": "v2" },
      ["revert-cli-key"]
    );
    expect(logs.join("\n")).not.toContain("Revert reason:");

    logs = [];
    await memory("revert", { "--to": "v1" }, ["revert-cli-key"]);
    expect(process.exitCode).toBe(0);
    expect(logs.join("\n")).toMatch(/nothing to do/i);

    const check = new Database(dbPath, { readonly: true });
    try {
      const count = check
        .prepare<[], { count: number }>(
          "SELECT COUNT(*) AS count FROM observations"
        )
        .get()!.count;
      expect(count).toBe(entryCount);
    } finally {
      check.close();
    }
  });

  it("prints agent and tags in history only when present", async () => {
    const service = new MemoryService({ dbPath, projectRoot: tempDir });
    try {
      service.saveObservation({
        category: "decision",
        title: "Plain v1",
        content: "No metadata",
        topicKey: "provenance-key",
      });
      service.saveObservation({
        category: "decision",
        title: "Tagged v2",
        content: "Has metadata",
        supersedes: "provenance-key",
        tags: ["audit"],
        agent: "claude-code",
      });
    } finally {
      service.close(true);
    }

    await memory("list", { "--history": "provenance-key" });
    const output = logs.join("\n");
    expect(output).toContain("agent: claude-code");
    expect(output).toContain("tags: audit");
    expect(output).toMatch(/agent: claude-code\s+tags: audit/);
    const provenanceLines = output
      .split("\n")
      .filter((line) => line.includes("agent:") || line.includes("tags:"));
    expect(provenanceLines).toHaveLength(1);
  });

  it("rejects revert without --to and reports chain conflicts with exit code 1", async () => {
    createChain("conflict-cli-key");
    await memory("revert", {}, ["conflict-cli-key"]);
    expect(process.exitCode).toBe(1);
    expect(errors.join("\n")).toContain("--to <id|vN> is required");

    process.exitCode = 0;
    errors = [];
    const db = new Database(dbPath);
    try {
      const projectId = db
        .prepare<[], { id: string }>("SELECT id FROM projects LIMIT 1")
        .get()!.id;
      db.prepare(
        `INSERT INTO observations
           (id, project_id, category, title, content, topic_key, status, scope)
         VALUES (?, ?, 'decision', 'Extra active', 'Body', 'conflict-cli-key', 'active', 'project')`
      ).run("conflict-extra", projectId);
    } finally {
      db.close();
    }

    await memory("revert", { "--to": "v1" }, ["conflict-cli-key"]);
    expect(process.exitCode).toBe(1);
    const message = errors.join("\n");
    expect(message).toContain("2 active observations");
    expect(message).toContain("conflict-extra");
  });
});
