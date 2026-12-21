import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { handleDoctorCommand } from "../src/commands/doctor.js";
import { memoryDbPath, resolveProjectContext } from "../src/project/identity.js";
import { MemoryService } from "../src/service/memory-service.js";

describe("muninn doctor memory integrity", () => {
  let tempDir: string;
  let dbPath: string;
  let logs: string[];
  let errors: string[];

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "muninn-doctor-integrity-"));
    const context = resolveProjectContext({ explicitRoot: tempDir });
    dbPath = memoryDbPath(context.uid);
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

  function initializeProject(): string {
    const service = new MemoryService({ dbPath, projectRoot: tempDir });
    const projectId = service.currentProject.id;
    service.close(true);
    return projectId;
  }

  it("reports corrupt chains, lists affected ids and exits non-zero", async () => {
    const projectId = initializeProject();
    const db = new Database(dbPath);
    try {
      const insert = db.prepare(
        `INSERT INTO observations
           (id, project_id, category, title, content, topic_key, status,
            superseded_by, supersedes, scope)
         VALUES (?, ?, 'decision', ?, ?, ?, ?, NULL, ?, 'project')`
      );
      insert.run(
        "corrupt-active-1",
        projectId,
        "Active one",
        "Body one",
        "broken-key",
        "active",
        null
      );
      insert.run(
        "corrupt-active-2",
        projectId,
        "Active two",
        "Body two",
        "broken-key",
        "active",
        null
      );
      insert.run(
        "dangling-row",
        projectId,
        "Dangling",
        "Dangling body",
        "dangling-key",
        "active",
        "missing-supersedes-id"
      );
    } finally {
      db.close();
    }

    await handleDoctorCommand({ "--project": tempDir, "--json": true });
    expect(process.exitCode).toBe(1);
    const payload = JSON.parse(logs[logs.length - 1]!) as {
      integrity: {
        ok: boolean;
        issues: Array<{ type: string; ids: string[]; message: string }>;
      };
      warnings: string[];
    };
    expect(payload.integrity.ok).toBe(false);
    const multiple = payload.integrity.issues.find(
      (issue) => issue.type === "multiple_active"
    )!;
    expect(multiple.ids).toEqual(["corrupt-active-1", "corrupt-active-2"]);
    const dangling = payload.integrity.issues.find(
      (issue) => issue.type === "dangling_supersedes"
    )!;
    expect(dangling.ids).toEqual(["dangling-row", "missing-supersedes-id"]);
    expect(
      payload.warnings.some(
        (warning) =>
          warning.includes("corrupt-active-1") &&
          warning.includes("corrupt-active-2")
      )
    ).toBe(true);
    expect(
      payload.warnings.some((warning) => warning.includes("missing-supersedes-id"))
    ).toBe(true);

    logs = [];
    process.exitCode = 0;
    await handleDoctorCommand({ "--project": tempDir });
    expect(process.exitCode).toBe(1);
    const text = logs.join("\n");
    expect(text).toContain("Memory integrity");
    expect(text).toContain("corrupt-active-1");
    expect(text).toContain("corrupt-active-2");
    expect(text).toContain("missing-supersedes-id");
    expect(errors).toEqual([]);
  });

  it("reports a healthy chain and exits 0 even with unrelated warnings", async () => {
    const service = new MemoryService({ dbPath, projectRoot: tempDir });
    try {
      const first = service.saveObservation({
        category: "decision",
        title: "Healthy v1",
        content: "One",
        topicKey: "healthy-key",
      });
      service.saveObservation({
        category: "decision",
        title: "Healthy v2",
        content: "Two",
        supersedes: "healthy-key",
      });
      expect(first.status).toBe("active");
    } finally {
      service.close(true);
    }

    await handleDoctorCommand({ "--project": tempDir, "--json": true });
    expect(process.exitCode).toBe(0);
    const payload = JSON.parse(logs[logs.length - 1]!) as {
      integrity: { ok: boolean; issues: unknown[] };
    };
    expect(payload.integrity).toEqual({ ok: true, issues: [] });
  });
});
