import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { handleMemoryCommand } from "../src/commands/memory.js";
import { parseArgs } from "../src/cli.js";
import { MemoryService } from "../src/service/memory-service.js";
import { globalMemoryDbPath } from "../src/project/identity.js";

function removeGlobalStore(): void {
  const globalPath = globalMemoryDbPath();
  for (const suffix of ["", "-wal", "-shm"]) {
    fs.rmSync(`${globalPath}${suffix}`, { force: true });
  }
}

function parseTags(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((value): value is string => typeof value === "string")
      : [];
  } catch {
    return [];
  }
}

describe("memory scope precedence and promote CLI", () => {
  let tempDir: string;
  let dbPath: string;
  let logs: string[];
  let errors: string[];

  beforeEach(() => {
    removeGlobalStore();
    tempDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "muninn-promote-cli-"))
    );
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
    removeGlobalStore();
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

  function seedScopes() {
    const service = new MemoryService({ dbPath, projectRoot: tempDir });
    try {
      const project = service.saveObservation({
        category: "decision",
        title: "CLI Project Title",
        content: "sharedcliword from the project",
        topicKey: "cli.scope",
      });
      const shadowed = service.saveObservation({
        category: "decision",
        title: "CLI Shadowed Global",
        content: "sharedcliword from the shadowed global",
        topicKey: "cli.scope",
        scope: "global",
      });
      const free = service.saveObservation({
        category: "decision",
        title: "CLI Free Global",
        content: "sharedcliword from the free global",
        topicKey: "cli.free",
        scope: "global",
      });
      return { project, shadowed, free };
    } finally {
      service.close(true);
    }
  }

  it("parses --all-scopes as a boolean flag and keeps positionals intact", () => {
    const parsed = parseArgs(["memory", "search", "--all-scopes", "sharedcliword"]);
    expect(parsed["--all-scopes"]).toBe(true);
    expect(parsed._positionals).toEqual(["search", "sharedcliword"]);

    const promote = parseArgs([
      "memory",
      "promote",
      "cli.scope",
      "--json",
      "--reason",
      "why",
    ]);
    expect(promote._positionals).toEqual(["promote", "cli.scope"]);
    expect(promote["--json"]).toBe(true);
    expect(promote["--reason"]).toBe("why");
  });

  it("hides shadowed globals by default and shows them marked with --all-scopes", async () => {
    const { project } = seedScopes();

    await memory("search", { "--global": true }, ["sharedcliword"]);
    const globalOnly = logs.join("\n");
    expect(globalOnly).toContain("CLI Project Title");
    expect(globalOnly).toContain("CLI Free Global");
    expect(globalOnly).not.toContain("CLI Shadowed Global");
    expect(globalOnly).not.toContain("shadowed by project");

    logs = [];
    await memory("search", { "--all-scopes": true }, ["sharedcliword"]);
    const allScopes = logs.join("\n");
    expect(allScopes).toContain("CLI Project Title");
    expect(allScopes).toContain("CLI Free Global");
    expect(allScopes).toContain("CLI Shadowed Global");
    expect(allScopes).toContain("shadowed by project");
    expect(allScopes).toContain(`project:${project.id}`);

    logs = [];
    await memory(
      "search",
      { "--all-scopes": true, "--json": true },
      ["sharedcliword"]
    );
    const searchJson = lastJson<
      Array<{ id: string; shadowed?: boolean; shadowedBy?: string }>
    >();
    const markedSearch = searchJson.find(
      (item) => item.shadowedBy === project.id
    );
    expect(markedSearch?.shadowed).toBe(true);

    logs = [];
    await memory("brief", {});
    const briefDefault = logs.join("\n");
    expect(briefDefault).toContain("CLI Free Global");
    expect(briefDefault).not.toContain("CLI Shadowed Global");

    logs = [];
    await memory("brief", { "--all-scopes": true });
    const briefAll = logs.join("\n");
    expect(briefAll).toContain("CLI Free Global");
    expect(briefAll).toContain("CLI Shadowed Global");
    expect(briefAll).toContain("shadowed by project");

    // Raw list still shows both scopes without precedence filtering.
    logs = [];
    await memory("list", { "--scope": "all", "--json": true });
    const raw = lastJson<Array<{ title: string; shadowed?: boolean }>>();
    expect(raw.map((item) => item.title)).toContain("CLI Shadowed Global");
    expect(raw.some((item) => item.shadowed)).toBe(false);
  });

  it("promotes with human output, no-op idempotence, provenance tags and a global v1->v2 chain", async () => {
    await memory(
      "save",
      {
        "--category": "convention",
        "--title": "CLI promote title",
        "--content": "CLI promote body\nline two",
        "--key": "cli.promote",
        "--tags": "a,b",
        "--json": true,
      }
    );
    const source = lastJson<{ id: string }>();

    logs = [];
    await memory("promote", { "--reason": "why not" }, ["cli.promote"]);
    expect(process.exitCode).toBe(0);
    const human = logs.join("\n");
    expect(human).toContain("Promoted key");
    expect(human).toContain(`Source: project:${source.id}`);
    expect(human).toContain("Reason: why not");

    const service = new MemoryService({ dbPath, projectRoot: tempDir });
    try {
      const globals = service.listObservations({
        scope: "global",
        key: "cli.promote",
      });
      expect(globals).toHaveLength(1);
      const globalV1 = globals[0];
      expect(globalV1.title).toBe("CLI promote title");
      expect(globalV1.content).toBe("CLI promote body\nline two");
      expect(globalV1.agent).toBe("muninn-promote");
      expect(parseTags(globalV1.tags)).toEqual([
        "a",
        "b",
        `promoted-from: project:${source.id}`,
        "promote-reason: why not",
      ]);

      const projects = service.listObservations({
        scope: "project",
        key: "cli.promote",
      });
      expect(projects).toHaveLength(1);
      expect(projects[0].id).toBe(source.id);
      expect(projects[0].status).toBe("active");

      logs = [];
      await memory(
        "promote",
        { "--reason": "why not", "--json": true },
        ["cli.promote"]
      );
      const noop = lastJson<{
        changed: boolean;
        observation: { id: string };
        message: string;
      }>();
      expect(noop.changed).toBe(false);
      expect(noop.observation.id).toBe(globalV1.id);
      expect(noop.message).toMatch(/nothing to do/i);

      logs = [];
      await memory(
        "promote",
        { "--reason": "new reason", "--json": true },
        ["cli.promote"]
      );
      const updated = lastJson<{
        changed: boolean;
        observation: { id: string };
        superseded: { id: string } | null;
      }>();
      expect(updated.changed).toBe(true);
      expect(updated.observation.id).not.toBe(globalV1.id);
      expect(updated.superseded?.id).toBe(globalV1.id);

      const history = service.getObservationHistory("cli.promote", {
        scope: "global",
      });
      expect(history.entries.map((entry) => entry.id)).toEqual([
        globalV1.id,
        updated.observation.id,
      ]);
      expect(history.entries[0].status).toBe("superseded");
      expect(history.entries[1].status).toBe("active");
    } finally {
      service.close(true);
    }
  });

  it("fails clearly when there is no active project entry or the category is ambiguous", async () => {
    await memory("promote", {}, ["missing.key"]);
    expect(process.exitCode).toBe(1);
    expect(errors.join("\n")).toMatch(/No active project entry/);

    const service = new MemoryService({ dbPath, projectRoot: tempDir });
    try {
      service.saveObservation({
        category: "decision",
        title: "Ambiguous decision",
        content: "Decision body.",
        topicKey: "cli.ambiguous",
      });
      service.saveObservation({
        category: "convention",
        title: "Ambiguous convention",
        content: "Convention body.",
        topicKey: "cli.ambiguous",
      });
    } finally {
      service.close(true);
    }

    errors = [];
    process.exitCode = 0;
    await memory("promote", {}, ["cli.ambiguous"]);
    expect(process.exitCode).toBe(1);
    expect(errors.join("\n")).toContain("--category");
  });
});
