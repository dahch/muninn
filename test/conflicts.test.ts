import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MemoryService } from "../src/service/memory-service.js";
import { handleMemoryCommand } from "../src/commands/memory.js";
import { handleDoctorCommand } from "../src/commands/doctor.js";
import {
  findObservationConflicts,
  type ConflictObservation,
} from "../src/service/conflict-detection.js";
import { globalMemoryDbPath, memoryDbPath, resolveProjectContext } from "../src/project/identity.js";

function removeGlobalStore(): void {
  const globalPath = globalMemoryDbPath();
  for (const suffix of ["", "-wal", "-shm"]) {
    fs.rmSync(`${globalPath}${suffix}`, { force: true });
  }
}

describe("possible memory conflicts", () => {
  let tempDir: string;
  let dbPath: string;
  let service: MemoryService;

  beforeEach(() => {
    removeGlobalStore();
    tempDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "muninn-conflicts-"))
    );
    dbPath = path.join(tempDir, "memory.db");
    service = new MemoryService({ dbPath, projectRoot: tempDir });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = 0;
    try {
      service.close(true);
    } catch {
      // already closed by a test
    }
    removeGlobalStore();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("groups active non-expired rows by (category, topicKey) across scopes and same-scope duplicates", () => {
    const project = service.saveObservation({
      category: "decision",
      title: "Project conflict entry",
      content: "Project value.",
      topicKey: "conflict.key",
      importance: 4,
    });
    const global = service.saveObservation({
      category: "decision",
      title: "Global conflict entry",
      content: "Global value.",
      topicKey: "conflict.key",
      scope: "global",
      importance: 2,
    });

    // Same key in another category is not a conflict.
    service.saveObservation({
      category: "convention",
      title: "Convention same key",
      content: "Different category.",
      topicKey: "conflict.key",
    });
    // Different key in the same category is not a conflict.
    service.saveObservation({
      category: "decision",
      title: "Other decision",
      content: "Other key.",
      topicKey: "other.key",
    });
    // An expired counterpart does not create a conflict.
    service.saveObservation({
      category: "decision",
      title: "Expired project entry",
      content: "Expired one.",
      topicKey: "expired.conflict",
      expiresAt: "2020-01-01T00:00:00Z",
    });
    service.saveObservation({
      category: "decision",
      title: "Live global entry",
      content: "Live one.",
      topicKey: "expired.conflict",
      scope: "global",
    });

    const conflicts = service.findConflicts();
    expect(conflicts).toHaveLength(1);
    const [conflict] = conflicts;
    expect(conflict).toMatchObject({
      topicKey: "conflict.key",
      category: "decision",
      count: 2,
      scopes: ["global", "project"],
    });
    expect(conflict!.ids.sort()).toEqual([project.id, global.id].sort());
    expect(conflict!.summary).toContain(project.id);
    expect(conflict!.summary).toContain(global.id);
    expect(conflict!.summary).toContain("Project conflict entry");
    expect(conflict!.summary).toContain("Global conflict entry");

    // Same-scope legacy duplicate in the project store is reported too.
    const legacyFirst = service.saveObservation({
      category: "architecture",
      title: "Legacy first",
      content: "First active row.",
      topicKey: "legacy.dup",
    });
    service.db
      .prepare(
        `INSERT INTO observations
           (id, project_id, category, title, content, topic_key, status, scope)
         VALUES (?, ?, 'architecture', ?, ?, ?, 'active', 'project')`
      )
      .run(
        "legacy-dup-second",
        service.currentProject.id,
        "Legacy second",
        "Second active row.",
        "legacy.dup"
      );
    const withLegacy = service.findConflicts();
    const legacyConflict = withLegacy.find(
      (entry) => entry.topicKey === "legacy.dup"
    );
    expect(legacyConflict).toBeDefined();
    expect(legacyConflict!.ids).toEqual(
      [legacyFirst.id, "legacy-dup-second"].sort()
    );
    expect(legacyConflict!.scopes).toEqual(["project"]);

    // Pure grouping also ignores malformed/expired rows deterministically.
    const rows: ConflictObservation[] = [
      {
        id: "b",
        project_id: "p",
        category: "decision",
        title: "B",
        topic_key: " pure.key ",
        status: "active",
        scope: "project",
        expires_at: "2099-01-01T00:00:00Z",
      },
      {
        id: "a",
        project_id: "p",
        category: "decision",
        title: "A",
        topic_key: "pure.key",
        status: "active",
        scope: "global",
        expires_at: null,
      },
      {
        id: "expired",
        project_id: "p",
        category: "decision",
        title: "Expired",
        topic_key: "pure.key",
        status: "active",
        scope: "project",
        expires_at: "2020-01-01T00:00:00Z",
      },
      {
        id: "superseded",
        project_id: "p",
        category: "decision",
        title: "Old",
        topic_key: "pure.key",
        status: "superseded",
        scope: "project",
      },
    ];
    const pure = findObservationConflicts(
      rows,
      Date.parse("2026-01-01T00:00:00Z")
    );
    expect(pure).toHaveLength(1);
    expect(pure[0]!.ids).toEqual(["a", "b"]);
  });

  it("exposes CLI conflicts --json and human output without mutating rows", async () => {
    const project = service.saveObservation({
      category: "decision",
      title: "CLI conflict project",
      content: "A",
      topicKey: "cli.conflict",
    });
    const global = service.saveObservation({
      category: "decision",
      title: "CLI conflict global",
      content: "B",
      topicKey: "cli.conflict",
      scope: "global",
    });
    service.close(true);

    const logs: string[] = [];
    const errors: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    });
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errors.push(args.map(String).join(" "));
    });

    await handleMemoryCommand(
      "conflicts",
      { "--db": dbPath, "--project": tempDir, "--json": true },
      []
    );
    expect(process.exitCode ?? 0).toBe(0);
    const json = JSON.parse(logs[logs.length - 1]!) as Array<{
      topicKey: string;
      category: string;
      ids: string[];
      summary: string;
      count: number;
    }>;
    expect(json).toHaveLength(1);
    expect(json[0]).toMatchObject({
      topicKey: "cli.conflict",
      category: "decision",
      count: 2,
    });
    expect(json[0]!.ids.sort()).toEqual([project.id, global.id].sort());
    expect(json[0]!.summary).toContain("cli.conflict");

    logs.length = 0;
    await handleMemoryCommand(
      "conflicts",
      { "--db": dbPath, "--project": tempDir },
      []
    );
    const human = logs.join("\n");
    expect(human).toContain("cli.conflict");
    expect(human).toContain(project.id);
    expect(human).toContain(global.id);
    expect(human).toContain("no rows were changed");
    expect(errors).toEqual([]);

    // CLI never resolved the conflict.
    const check = new MemoryService({ dbPath, projectRoot: tempDir });
    try {
      const listed = check.listObservations({ scope: "all" });
      expect(listed.filter((entry) => entry.topic_key === "cli.conflict")).toHaveLength(
        2
      );
    } finally {
      check.close(true);
    }
  });

  it("doctor emits one possible_conflict warning per conflicted topicKey and exits 0", async () => {
    service.close(true);
    const context = resolveProjectContext({ explicitRoot: tempDir });
    const portable = memoryDbPath(context.uid);
    const portableService = new MemoryService({
      dbPath: portable,
      projectRoot: tempDir,
    });
    let projectId: string;
    let globalId: string;
    try {
      projectId = portableService.saveObservation({
        category: "decision",
        title: "Doctor conflict project",
        content: "Project side.",
        topicKey: "doctor.conflict",
      }).id;
      globalId = portableService.saveObservation({
        category: "decision",
        title: "Doctor conflict global",
        content: "Global side.",
        topicKey: "doctor.conflict",
        scope: "global",
      }).id;
    } finally {
      portableService.close(true);
    }

    const logs: string[] = [];
    const errors: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    });
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errors.push(args.map(String).join(" "));
    });

    await handleDoctorCommand({ "--project": tempDir, "--json": true });
    expect(process.exitCode ?? 0).toBe(0);
    const payload = JSON.parse(logs[logs.length - 1]!) as {
      conflicts: {
        ok: boolean;
        type: string;
        count: number;
        issues: Array<{
          type: string;
          topicKey: string;
          category: string;
          ids: string[];
          summary: string;
        }>;
        hint: string | null;
      };
      warnings: string[];
    };
    expect(payload.conflicts.ok).toBe(false);
    expect(payload.conflicts.type).toBe("possible_conflict");
    expect(payload.conflicts.count).toBe(1);
    expect(payload.conflicts.issues[0]).toMatchObject({
      type: "possible_conflict",
      topicKey: "doctor.conflict",
      category: "decision",
    });
    expect(payload.conflicts.issues[0]!.ids.sort()).toEqual(
      [projectId, globalId].sort()
    );
    expect(payload.conflicts.hint).toContain("muninn memory conflicts");
    expect(
      payload.warnings.filter((warning) =>
        warning.includes("possible_conflict")
      )
    ).toHaveLength(1);
    expect(
      payload.warnings.some(
        (warning) =>
          warning.includes("possible_conflict") &&
          warning.includes("doctor.conflict") &&
          warning.includes(projectId) &&
          warning.includes(globalId)
      )
    ).toBe(true);

    logs.length = 0;
    await handleDoctorCommand({ "--project": tempDir });
    expect(process.exitCode ?? 0).toBe(0);
    const text = logs.join("\n");
    expect(text).toContain("Memory conflicts");
    expect(text).toContain("doctor.conflict");
    expect(text).toContain("not auto-resolved");

    // Doctor also leaves the duplicate active rows untouched.
    const verify = new MemoryService({ dbPath: portable, projectRoot: tempDir });
    try {
      expect(
        verify
          .listObservations({ scope: "all" })
          .filter((entry) => entry.topic_key === "doctor.conflict")
      ).toHaveLength(2);
    } finally {
      verify.close(true);
    }
    expect(errors).toEqual([]);
  });

  it("returns an empty conflict list for a clean project", async () => {
    service.saveObservation({
      category: "decision",
      title: "One clean entry",
      content: "No duplicate.",
      topicKey: "clean.key",
    });
    service.close(true);

    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
    await handleMemoryCommand(
      "conflicts",
      { "--db": dbPath, "--project": tempDir, "--json": true },
      []
    );
    expect(JSON.parse(logs[logs.length - 1]!)).toEqual([]);
    logs.length = 0;
    await handleMemoryCommand(
      "conflicts",
      { "--db": dbPath, "--project": tempDir },
      []
    );
    expect(logs.join("\n")).toContain("No possible conflicts found");
  });
});
