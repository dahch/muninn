import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { indexProject } from "../src/graph/index.js";
import { MemoryService } from "../src/service/memory-service.js";
import { handleMemoryCommand } from "../src/commands/memory.js";
import { handleDoctorCommand } from "../src/commands/doctor.js";
import { parseArgs } from "../src/cli.js";
import { memoryDbPath, resolveProjectContext } from "../src/project/identity.js";

interface Fixture {
  tempDir: string;
  dbPath: string;
  service: MemoryService;
  projectId: string;
  observationId: string;
}

async function createGhostFixture(): Promise<Fixture> {
  const tempDir = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "muninn-entity-prune-"))
  );
  fs.mkdirSync(path.join(tempDir, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(tempDir, "src", "pwa.js"),
    [
      "export function registerPwa() { return true; }",
      "export function isProductionBuild() { return false; }",
      "",
    ].join("\n")
  );
  const context = resolveProjectContext({ explicitRoot: tempDir });
  const dbPath = memoryDbPath(context.uid);
  const service = new MemoryService({ dbPath, projectRoot: tempDir });
  await indexProject(service, { mode: "full" });
  const observation = service.saveObservation({
    category: "architecture",
    title: "PWA symbol note",
    content: "Real symbols are linked with an explicit file path.",
    symbols: [
      { name: "registerPwa", filePath: "src/pwa.js", type: "function" },
    ],
  });
  const projectId = service.currentProject.id;
  const insertEntity = service.db.prepare(
    `INSERT INTO entities (id, project_id, entity_type, identifier, file_path)
     VALUES (?, ?, ?, ?, ?)`
  );
  const insertLink = service.db.prepare(
    `INSERT INTO observation_entities (observation_id, entity_id)
     VALUES (?, ?)`
  );
  const insertDependency = service.db.prepare(
    `INSERT INTO entity_dependencies (source_entity_id, target_entity_id, relation_type)
     VALUES (?, ?, ?)`
  );

  // Reproduce the legacy bug: bare names stored as module entities with
  // placeholder file paths, linked to the observation.
  insertEntity.run("ghost-register", projectId, "module", "registerPwa", "unknown");
  insertEntity.run(
    "ghost-build",
    projectId,
    "module",
    "isProductionBuild",
    "unknown"
  );
  insertEntity.run("ghost-empty", projectId, "module", "legacyEmpty", "");
  // Placeholder file path but the qualified identifier exists in the code graph:
  // prune must keep it (only entities outside the graph are ghosts).
  insertEntity.run(
    "graph-match-unknown",
    projectId,
    "module",
    "src/pwa.js::isProductionBuild",
    "unknown"
  );
  // Valid file_path outside the indexed graph: must never be touched.
  insertEntity.run("valid-other", projectId, "module", "src/other.ts", "src/other.ts");

  for (const ghostId of ["ghost-register", "ghost-build", "ghost-empty", "valid-other"]) {
    insertLink.run(observation.id, ghostId);
  }
  insertDependency.run("ghost-register", "ghost-build", "references");

  return {
    tempDir,
    dbPath,
    service,
    projectId,
    observationId: observation.id,
  };
}

function countRows(service: MemoryService, table: string): number {
  return (
    service.db
      .prepare<[], { n: number }>(`SELECT count(*) AS n FROM ${table}`)
      .get()?.n ?? 0
  );
}

describe("ghost entity detection and prune", () => {
  let fixture: Fixture;

  beforeEach(async () => {
    fixture = await createGhostFixture();
  });

  afterEach(() => {
    fixture.service.close(true);
    fs.rmSync(fixture.tempDir, { recursive: true, force: true });
  });

  it("reports only placeholder-path entities outside the indexed graph", () => {
    const ghosts = fixture.service.findGhostEntities();
    expect(ghosts.map((ghost) => ghost.identifier)).toEqual([
      "isProductionBuild",
      "legacyEmpty",
      "registerPwa",
    ]);
    expect(ghosts.map((ghost) => ghost.id)).toEqual([
      "ghost-build",
      "ghost-empty",
      "ghost-register",
    ]);
    expect(ghosts.every((ghost) => ghost.observation_links === 1)).toBe(true);
  });

  it("dry-run lists candidates without modifying the database", () => {
    const entitiesBefore = countRows(fixture.service, "entities");
    const linksBefore = countRows(fixture.service, "observation_entities");
    const depsBefore = countRows(fixture.service, "entity_dependencies");

    const report = fixture.service.pruneGhostEntities({ dryRun: true });

    expect(report.dryRun).toBe(true);
    expect(report.matched).toBe(3);
    expect(report.deleted).toBe(0);
    expect(report.observationLinksDeleted).toBe(0);
    expect(report.dependencyLinksDeleted).toBe(0);
    expect(report.entities).toHaveLength(3);
    expect(report.entities.map((entity) => entity.id)).toContain("ghost-register");
    expect(report.entities.map((entity) => entity.identifier)).toContain("registerPwa");

    expect(countRows(fixture.service, "entities")).toBe(entitiesBefore);
    expect(countRows(fixture.service, "observation_entities")).toBe(linksBefore);
    expect(countRows(fixture.service, "entity_dependencies")).toBe(depsBefore);
  });

  it("prunes ghost entities and their links atomically, then is idempotent", () => {
    const report = fixture.service.pruneGhostEntities();

    expect(report.dryRun).toBe(false);
    expect(report.matched).toBe(3);
    expect(report.deleted).toBe(3);
    expect(report.observationLinksDeleted).toBe(3);
    expect(report.dependencyLinksDeleted).toBe(1);

    const remaining = fixture.service.db
      .prepare<[], { id: string; identifier: string; file_path: string }>(
        "SELECT id, identifier, file_path FROM entities ORDER BY identifier ASC"
      )
      .all();
    expect(remaining.map((row) => row.identifier)).toEqual([
      "src/other.ts",
      "src/pwa.js::isProductionBuild",
      "src/pwa.js::registerPwa",
    ]);
    expect(remaining.some((row) => row.id.startsWith("ghost-"))).toBe(false);
    expect(
      remaining.find((row) => row.id === "graph-match-unknown")
    ).toMatchObject({ file_path: "unknown" });
    expect(remaining.find((row) => row.id === "valid-other")).toMatchObject({
      file_path: "src/other.ts",
    });
    expect(
      remaining.find((row) => row.identifier === "src/pwa.js::registerPwa")
    ).toMatchObject({ file_path: "src/pwa.js" });
    expect(countRows(fixture.service, "observation_entities")).toBe(2);
    expect(countRows(fixture.service, "entity_dependencies")).toBe(0);
    expect(countRows(fixture.service, "observations")).toBe(1);
    expect(fixture.service.inspectSymbol("src/pwa.js::registerPwa")).not.toBeNull();

    const second = fixture.service.pruneGhostEntities();
    expect(second).toMatchObject({
      matched: 0,
      deleted: 0,
      observationLinksDeleted: 0,
      dependencyLinksDeleted: 0,
      entities: [],
    });
    expect(countRows(fixture.service, "entities")).toBe(3);
  });

  it("exposes CLI prune (dry-run, real, idempotent), list --orphans and boolean parsing", async () => {
    const parsed = parseArgs([
      "memory",
      "entity",
      "prune",
      "--unknown",
      "--dry-run",
      "--json",
    ]);
    expect(parsed["--unknown"]).toBe(true);
    expect(parsed["--dry-run"]).toBe(true);
    expect(parsed["--json"]).toBe(true);

    fixture.service.close(true);

    let logs: string[] = [];
    const errors: string[] = [];
    const logSpy = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    });
    const errorSpy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errors.push(args.map(String).join(" "));
    });
    process.exitCode = 0;

    const run = async (
      args: Record<string, string | boolean | undefined>,
      positionals: string[] = ["prune"]
    ): Promise<void> => {
      await handleMemoryCommand(
        "entity",
        { "--db": fixture.dbPath, "--project": fixture.tempDir, ...args },
        positionals
      );
    };

    try {
      await run({ "--dry-run": true, "--json": true });
      expect(process.exitCode).toBe(0);
      const dry = JSON.parse(logs[logs.length - 1]!) as {
        dryRun: boolean;
        matched: number;
        deleted: number;
        entities: Array<{ id: string; identifier: string }>;
      };
      expect(dry.dryRun).toBe(true);
      expect(dry.matched).toBe(3);
      expect(dry.deleted).toBe(0);
      expect(dry.entities.map((entity) => entity.identifier).sort()).toEqual([
        "isProductionBuild",
        "legacyEmpty",
        "registerPwa",
      ]);

      logs = [];
      await run({ "--orphans": true, "--json": true }, ["list"]);
      const orphans = JSON.parse(logs[logs.length - 1]!) as Array<{
        id: string;
        identifier: string;
      }>;
      expect(orphans.map((entity) => entity.id).sort()).toEqual([
        "ghost-build",
        "ghost-empty",
        "ghost-register",
      ]);

      logs = [];
      await run({ "--unknown": true, "--json": true });
      const pruned = JSON.parse(logs[logs.length - 1]!) as {
        matched: number;
        deleted: number;
        observationLinksDeleted: number;
        dependencyLinksDeleted: number;
        entities: Array<{ id: string; identifier: string }>;
      };
      expect(pruned.matched).toBe(3);
      expect(pruned.deleted).toBe(3);
      expect(pruned.observationLinksDeleted).toBe(3);
      expect(pruned.dependencyLinksDeleted).toBe(1);
      expect(pruned.entities).toHaveLength(3);

      logs = [];
      await run({ "--json": true });
      const repeat = JSON.parse(logs[logs.length - 1]!) as {
        matched: number;
        deleted: number;
      };
      expect(repeat).toMatchObject({ matched: 0, deleted: 0 });
      expect(errors).toEqual([]);
    } finally {
      logSpy.mockRestore();
      errorSpy.mockRestore();
      process.exitCode = 0;
    }
  });

  it("doctor reports ghost entities with ids/names and prune hint as warnings (exit 0)", async () => {
    fixture.service.close(true);

    let logs: string[] = [];
    const errors: string[] = [];
    const logSpy = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    });
    const errorSpy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errors.push(args.map(String).join(" "));
    });
    process.exitCode = 0;

    try {
      await handleDoctorCommand({ "--project": fixture.tempDir, "--json": true });
      expect(process.exitCode).toBe(0);
      const payload = JSON.parse(logs[logs.length - 1]!) as {
        ghosts: {
          ok: boolean;
          issues: Array<{
            type: string;
            ids: string[];
            identifier: string;
            filePath: string | null;
            observationLinks: number;
          }>;
          hint: string | null;
        };
        warnings: string[];
      };
      expect(payload.ghosts.ok).toBe(false);
      expect(payload.ghosts.issues).toHaveLength(3);
      expect(payload.ghosts.issues.map((issue) => issue.identifier).sort()).toEqual([
        "isProductionBuild",
        "legacyEmpty",
        "registerPwa",
      ]);
      expect(payload.ghosts.issues.map((issue) => issue.ids[0]).sort()).toEqual([
        "ghost-build",
        "ghost-empty",
        "ghost-register",
      ]);
      expect(payload.ghosts.issues.every((issue) => issue.type === "ghost_entity")).toBe(
        true
      );
      expect(payload.ghosts.hint).toContain("muninn memory entity prune");
      for (const ghostId of ["ghost-build", "ghost-empty", "ghost-register"]) {
        expect(
          payload.warnings.some(
            (warning) =>
              warning.includes(ghostId) &&
              warning.includes("muninn memory entity prune")
          )
        ).toBe(true);
      }

      logs = [];
      await handleDoctorCommand({ "--project": fixture.tempDir });
      expect(process.exitCode).toBe(0);
      const text = logs.join("\n");
      expect(text).toContain("Ghost entities");
      expect(text).toContain("ghost-register");
      expect(text).toContain("legacyEmpty");
      expect(text).toContain("muninn memory entity prune");
      expect(errors).toEqual([]);

      const cleanup = new MemoryService({
        dbPath: fixture.dbPath,
        projectRoot: fixture.tempDir,
      });
      try {
        cleanup.pruneGhostEntities();
      } finally {
        cleanup.close(true);
      }

      logs = [];
      await handleDoctorCommand({ "--project": fixture.tempDir, "--json": true });
      const after = JSON.parse(logs[logs.length - 1]!) as {
        ghosts: { ok: boolean; issues: unknown[]; hint: string | null };
      };
      expect(after.ghosts).toEqual({ ok: true, issues: [], hint: null });
      expect(process.exitCode).toBe(0);
    } finally {
      logSpy.mockRestore();
      errorSpy.mockRestore();
      process.exitCode = 0;
    }
  });
});
