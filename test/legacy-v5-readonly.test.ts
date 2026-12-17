import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { getReadOnlyDatabase } from "../src/db/client.js";
import { MemoryService, readSessionBrief } from "../src/service/memory-service.js";
import { globalMemoryDbPath } from "../src/project/identity.js";

/**
 * Read-only openers (session bootstrap and the global store) do not run schema
 * migrations. A database created before schema v6 has no `observations.supersedes`
 * column, so the queries that select it must degrade to NULL instead of failing.
 */
describe("read-only compatibility with schema v5 databases", () => {
  let tempDir: string;
  let projectDbPath: string;

  const V5_PROJECT_DDL = `
    CREATE TABLE projects (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      git_remote TEXT,
      root_path TEXT NOT NULL UNIQUE,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE observations (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      category TEXT NOT NULL,
      title TEXT NOT NULL,
      content TEXT NOT NULL,
      topic_key TEXT,
      status TEXT NOT NULL DEFAULT 'active',
      superseded_by TEXT,
      scope TEXT DEFAULT 'project',
      agent TEXT,
      session_id TEXT,
      tags TEXT,
      files TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE entities (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      entity_type TEXT NOT NULL,
      identifier TEXT NOT NULL,
      file_path TEXT NOT NULL
    );
    CREATE TABLE observation_entities (
      observation_id TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      PRIMARY KEY(observation_id, entity_id)
    );
  `;

  const V5_GLOBAL_DDL = `
    CREATE TABLE observations (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      category TEXT NOT NULL,
      title TEXT NOT NULL,
      content TEXT NOT NULL,
      topic_key TEXT,
      status TEXT NOT NULL DEFAULT 'active',
      superseded_by TEXT,
      scope TEXT DEFAULT 'global',
      agent TEXT,
      session_id TEXT,
      tags TEXT,
      files TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
  `;

  function removeGlobalStore(): void {
    const globalPath = globalMemoryDbPath();
    fs.rmSync(globalPath, { force: true });
    fs.rmSync(`${globalPath}-wal`, { force: true });
    fs.rmSync(`${globalPath}-shm`, { force: true });
  }

  function createLegacyProject(): void {
    const legacy = new Database(projectDbPath);
    try {
      legacy.exec(V5_PROJECT_DDL);
      legacy
        .prepare(
          "INSERT INTO projects (id, name, root_path) VALUES (?, ?, ?)"
        )
        .run("legacy-project", "Legacy v5", path.resolve(tempDir));
      legacy
        .prepare(
          `INSERT INTO observations
             (id, project_id, category, title, content, topic_key, status, scope, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          "legacy-decision",
          "legacy-project",
          "decision",
          "Legacy v5 decision",
          "Decision body from v5.",
          "legacy-key",
          "active",
          "project",
          "2026-01-01 00:00:01",
          "2026-01-01 00:00:01"
        );
      legacy
        .prepare(
          `INSERT INTO observations
             (id, project_id, category, title, content, topic_key, status, scope, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          "legacy-discovery",
          "legacy-project",
          "discovery",
          "Legacy v5 discovery",
          "Discovery body from v5.",
          null,
          "active",
          "project",
          "2026-01-01 00:00:02",
          "2026-01-01 00:00:02"
        );
    } finally {
      legacy.close();
    }
    const probe = new Database(projectDbPath, { readonly: true });
    try {
      const columns = probe
        .prepare<[], { name: string }>("PRAGMA table_info(observations)")
        .all()
        .map((column) => column.name);
      expect(columns).not.toContain("supersedes");
    } finally {
      probe.close();
    }
  }

  function createLegacyGlobal(): void {
    const globalPath = globalMemoryDbPath();
    fs.mkdirSync(path.dirname(globalPath), { recursive: true });
    const legacy = new Database(globalPath);
    try {
      legacy.exec(V5_GLOBAL_DDL);
      const insert = legacy.prepare(
        `INSERT INTO observations
           (id, project_id, category, title, content, topic_key, status, superseded_by,
            scope, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      insert.run(
        "legacy-global-old",
        "global",
        "decision",
        "Legacy global v1",
        "Older global preference.",
        "legacy-global-key",
        "superseded",
        "legacy-global-new",
        "global",
        "2026-01-01 00:00:01",
        "2026-01-01 00:00:03"
      );
      insert.run(
        "legacy-global-new",
        "global",
        "decision",
        "Legacy global v2",
        "Current global preference.",
        "legacy-global-key",
        "active",
        null,
        "global",
        "2026-01-01 00:00:02",
        "2026-01-01 00:00:02"
      );
    } finally {
      legacy.close();
    }
  }

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "muninn-legacy-v5-"));
    projectDbPath = path.join(tempDir, "memory.db");
    removeGlobalStore();
    createLegacyProject();
    createLegacyGlobal();
  });

  afterEach(() => {
    removeGlobalStore();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("renders a session brief from a read-only v5 database and global store", () => {
    const db = getReadOnlyDatabase(projectDbPath, tempDir);
    try {
      const brief = readSessionBrief({
        db,
        projectRoot: tempDir,
        expandGraph: false,
      });

      expect(brief.markdown).not.toContain("Muninn memory is unavailable");
      expect(brief.markdown).toContain("Legacy v5 decision");
      expect(brief.markdown).toContain("Legacy v5 discovery");
      expect(brief.markdown).toContain("Legacy global v2");
      expect(brief.activeDecisions.unkeyed).toHaveLength(0);
      const decision = brief.activeDecisions.keyed
        .flatMap((group) => group.decisions)
        .find((entry) => entry.id === "legacy-decision");
      expect(decision).toBeDefined();
      expect(decision?.supersedes).toBeNull();
    } finally {
      if (db.open) db.close();
    }
  });

  it("lists the v5 project and global stores without the supersedes column", () => {
    const service = new MemoryService({
      dbPath: ":memory:",
      projectRoot: tempDir,
    });
    try {
      const global = service.listObservations({ scope: "global" });
      expect(global.map((entry) => entry.id)).toContain("legacy-global-new");
      expect(
        global.find((entry) => entry.id === "legacy-global-new")?.supersedes
      ).toBeNull();
      expect(
        global.some((entry) => entry.id === "legacy-global-old")
      ).toBe(false);

      const local = service.saveObservation({
        category: "discovery",
        title: "Local v6 discovery",
        content: "Written through the migrated project store.",
      });
      const all = service.listObservations({ scope: "all" });
      expect(all.some((entry) => entry.id === local.id)).toBe(true);
      expect(all.some((entry) => entry.id === "legacy-global-new")).toBe(true);
    } finally {
      service.close(true);
    }
  });

  it("returns v5 history and derives the missing predecessor link", () => {
    const service = new MemoryService({
      dbPath: ":memory:",
      projectRoot: tempDir,
    });
    try {
      const history = service.getObservationHistory("legacy-global-key", {
        scope: "global",
      });
      expect(history.entries.map((entry) => entry.id)).toEqual([
        "legacy-global-old",
        "legacy-global-new",
      ]);
      expect(history.entries[0].status).toBe("superseded");
      expect(history.entries[0].superseded_by).toBe("legacy-global-new");
      expect(history.entries[1].is_current).toBe(true);
      expect(history.entries[1].supersedes).toBe("legacy-global-old");
    } finally {
      service.close(true);
    }
  });

  it("derives timeline events from a v5 global store", () => {
    const service = new MemoryService({
      dbPath: ":memory:",
      projectRoot: tempDir,
    });
    try {
      const globalEvents = service.getTimeline({ scope: "global" });
      expect(
        globalEvents.some(
          (event) =>
            event.type === "observation" &&
            event.id === "legacy-global-new"
        )
      ).toBe(true);
      expect(
        globalEvents.some(
          (event) =>
            event.type === "supersession" &&
            event.id === "legacy-global-old" &&
            event.replaces_id === "legacy-global-new"
        )
      ).toBe(true);

      const local = service.saveObservation({
        category: "discovery",
        title: "Local timeline event",
        content: "Written through the migrated project store.",
      });
      const projectEvents = service.getTimeline();
      expect(
        projectEvents.some(
          (event) => event.type === "observation" && event.id === local.id
        )
      ).toBe(true);
    } finally {
      service.close(true);
    }
  });
});
