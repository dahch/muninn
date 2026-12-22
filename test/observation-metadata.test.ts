import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  getDatabase,
  SCHEMA_VERSION,
  type Observation,
} from "../src/db/client.js";
import { MemoryService } from "../src/service/memory-service.js";
import {
  DEFAULT_OBSERVATION_IMPORTANCE,
  parseTtlDuration,
  resolveExpiresAt,
  resolveObservationImportance,
} from "../src/service/observation-metadata.js";
import { handleMemoryCommand } from "../src/commands/memory.js";
import { handleDoctorCommand } from "../src/commands/doctor.js";
import { memoryDbPath, resolveProjectContext } from "../src/project/identity.js";
import {
  createMcpServer,
  MuninnSaveSchema,
  normalizeArgs,
} from "../src/mcp/server.js";

const V6_DDL = `
  CREATE TABLE projects (
    id TEXT PRIMARY KEY,
    uid TEXT,
    name TEXT NOT NULL,
    git_remote TEXT,
    git_remotes TEXT,
    kind TEXT DEFAULT 'directory',
    aliases TEXT,
    root_path TEXT NOT NULL UNIQUE,
    last_seen_at DATETIME,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE observations (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    category TEXT CHECK(category IN ('decision', 'convention', 'discovery', 'bugfix', 'architecture')) NOT NULL,
    title TEXT NOT NULL,
    content TEXT NOT NULL,
    topic_key TEXT,
    status TEXT CHECK(status IN ('active', 'superseded')) NOT NULL DEFAULT 'active',
    superseded_by TEXT,
    supersedes TEXT,
    scope TEXT CHECK(scope IN ('project', 'global')) DEFAULT 'project',
    agent TEXT,
    session_id TEXT,
    tags TEXT,
    files TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE CASCADE
  );
  CREATE INDEX idx_observations_project_id ON observations(project_id);
  CREATE INDEX idx_observations_updated_at ON observations(updated_at);
  CREATE INDEX idx_observations_project_updated ON observations(project_id, updated_at DESC, created_at DESC);
  CREATE INDEX idx_observations_topic_status ON observations(project_id, category, topic_key, status);
  CREATE VIRTUAL TABLE observations_fts USING fts5(
    title, content, topic_key, content='observations', content_rowid='rowid'
  );
  CREATE TRIGGER obs_ai AFTER INSERT ON observations BEGIN
    INSERT INTO observations_fts(rowid, title, content, topic_key)
    VALUES (new.rowid, new.title, new.content, new.topic_key);
  END;
  CREATE TRIGGER obs_ad AFTER DELETE ON observations BEGIN
    INSERT INTO observations_fts(observations_fts, rowid, title, content, topic_key)
    VALUES ('delete', old.rowid, old.title, old.content, old.topic_key);
  END;
  CREATE TRIGGER obs_au AFTER UPDATE ON observations BEGIN
    INSERT INTO observations_fts(observations_fts, rowid, title, content, topic_key)
    VALUES ('delete', old.rowid, old.title, old.content, old.topic_key);
    INSERT INTO observations_fts(rowid, title, content, topic_key)
    VALUES (new.rowid, new.title, new.content, new.topic_key);
  END;
  CREATE TABLE entities (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    entity_type TEXT CHECK(entity_type IN ('file', 'function', 'class', 'interface', 'module')) NOT NULL,
    identifier TEXT NOT NULL,
    file_path TEXT NOT NULL
  );
  CREATE TABLE observation_entities (
    observation_id TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    PRIMARY KEY(observation_id, entity_id),
    FOREIGN KEY(observation_id) REFERENCES observations(id) ON DELETE CASCADE,
    FOREIGN KEY(entity_id) REFERENCES entities(id) ON DELETE CASCADE
  );
`;

function createLegacyV6Database(dbPath: string, rootPath: string): void {
  const legacy = new Database(dbPath);
  try {
    legacy.exec(V6_DDL);
    legacy
      .prepare(
        "INSERT INTO projects (id, uid, name, root_path) VALUES (?, ?, ?, ?)"
      )
      .run("project-v6", "uid-v6", "legacy-v6", rootPath);
    legacy
      .prepare(
        `INSERT INTO observations
           (id, project_id, category, title, content, topic_key, status,
            superseded_by, supersedes, scope, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'active', NULL, NULL, 'project', ?, ?)`
      )
      .run(
        "obs-v6",
        "project-v6",
        "decision",
        "Legacy v6 decision",
        "Searchable legacy xylophone content.",
        "legacy.v6",
        "2026-01-01 00:00:01",
        "2026-01-01 00:00:01"
      );
    legacy
      .prepare(
        "INSERT INTO entities (id, project_id, entity_type, identifier, file_path) VALUES (?, ?, ?, ?, ?)"
      )
      .run("entity-v6", "project-v6", "module", "src/legacy.ts", "src/legacy.ts");
    legacy
      .prepare(
        "INSERT INTO observation_entities (observation_id, entity_id) VALUES (?, ?)"
      )
      .run("obs-v6", "entity-v6");
    legacy.pragma("user_version = 6");
  } finally {
    legacy.close();
  }
}

describe("observation importance and expiry metadata", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "muninn-metadata-"))
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = 0;
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("validates importance values and defaults to 3", () => {
    expect(DEFAULT_OBSERVATION_IMPORTANCE).toBe(3);
    expect(resolveObservationImportance(undefined)).toBe(3);
    expect(resolveObservationImportance(null)).toBe(3);
    expect(resolveObservationImportance("5")).toBe(5);
    expect(resolveObservationImportance("1")).toBe(1);
    for (const bad of ["0", "6", "3.5", "abc", "", 0, 6, 2.5, true]) {
      if (bad === "") continue;
      expect(() => resolveObservationImportance(bad), String(bad)).toThrow(
        /importance.*between 1 and 5/i
      );
    }
    expect(() => resolveObservationImportance("0", "--importance")).toThrow(
      /--importance/
    );
  });

  it("parses TTL durations and strict expiry dates into ISO UTC", () => {
    const now = Date.parse("2026-01-01T00:00:00Z");
    expect(parseTtlDuration("30d")).toBe(30 * 86_400_000);
    expect(parseTtlDuration("12h")).toBe(12 * 3_600_000);
    expect(parseTtlDuration("45m")).toBe(45 * 60_000);

    expect(resolveExpiresAt({ ttl: "30d", now })).toBe(
      "2026-01-31T00:00:00.000Z"
    );
    expect(resolveExpiresAt({ ttl: "12h", now })).toBe(
      "2026-01-01T12:00:00.000Z"
    );
    expect(resolveExpiresAt({ ttl: "45m", now })).toBe(
      "2026-01-01T00:45:00.000Z"
    );
    expect(resolveExpiresAt({ expiresAt: "2030-01-15" })).toBe(
      "2030-01-15T00:00:00.000Z"
    );
    expect(resolveExpiresAt({ expiresAt: "2030-01-15T12:00:00+02:00" })).toBe(
      "2030-01-15T10:00:00.000Z"
    );
    expect(resolveExpiresAt({ expiresAt: null, ttl: null })).toBeNull();

    for (const ttl of ["0d", "30x", "1.5d", "", "-3h", "30"]) {
      expect(() => parseTtlDuration(ttl), ttl).toThrow(/ttl/);
    }
    expect(() => resolveExpiresAt({ expiresAt: "2026-02-30" })).toThrow(
      /Invalid expiresAt/
    );
    expect(() =>
      resolveExpiresAt({ expiresAt: "2030-01-01", ttl: "30d" })
    ).toThrow(/mutually exclusive/);
    expect(() =>
      resolveExpiresAt(
        { expiresAt: null, expires_at: "bad-date" },
        { expiresAt: "--expires-at" }
      )
    ).toThrow(/--expires-at/);
  });

  it("migrates a v6 database to schema v9 preserving rows, links, indexes and FTS", () => {
    const dbPath = path.join(tempDir, "legacy-v6.db");
    createLegacyV6Database(dbPath, tempDir);

    const db = getDatabase(dbPath);
    try {
      expect(SCHEMA_VERSION).toBe(9);
      expect(db.pragma("user_version", { simple: true })).toBe(9);
      const columns = db
        .prepare<[], { name: string }>("PRAGMA table_info(observations)")
        .all()
        .map((column) => column.name);
      expect(columns).toContain("importance");
      expect(columns).toContain("expires_at");
      const tableSql = db
        .prepare<[], { sql: string }>(
          "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'observations'"
        )
        .get()!.sql;
      expect(tableSql).toContain("'note'");

      const row = db
        .prepare<[string], Observation>(
          `SELECT id, project_id, category, title, content, topic_key, status,
                  superseded_by, supersedes, scope, importance, expires_at,
                  created_at, updated_at
           FROM observations WHERE id = ?`
        )
        .get("obs-v6");
      expect(row).toMatchObject({
        title: "Legacy v6 decision",
        content: "Searchable legacy xylophone content.",
        status: "active",
        importance: 3,
        expires_at: null,
      });

      expect(
        db
          .prepare<[], { count: number }>(
            "SELECT count(*) AS count FROM observation_entities WHERE observation_id = 'obs-v6'"
          )
          .get()?.count
      ).toBe(1);
      expect(
        db
          .prepare<[], { count: number }>(
            "SELECT count(*) AS count FROM observations_fts WHERE observations_fts MATCH 'xylophone'"
          )
          .get()?.count
      ).toBe(1);
      const indexes = db
        .prepare<[], { name: string }>(
          "SELECT name FROM sqlite_master WHERE type = 'index'"
        )
        .all()
        .map((entry) => entry.name);
      expect(indexes).toContain("idx_observations_expires_at");

      db.prepare(
        `INSERT INTO observations
           (id, project_id, category, title, content, importance, expires_at)
         VALUES (?, ?, 'note', ?, ?, 5, ?)`
      ).run(
        "obs-v9-note",
        "project-v6",
        "Note after migration",
        "Fresh note body",
        "2030-01-01T00:00:00.000Z"
      );
      const inserted = db
        .prepare<[string], Observation>(
          "SELECT importance, expires_at FROM observations WHERE id = ?"
        )
        .get("obs-v9-note");
      expect(inserted).toEqual({
        importance: 5,
        expires_at: "2030-01-01T00:00:00.000Z",
      });
      expect(() =>
        db
          .prepare(
            "UPDATE observations SET importance = 9 WHERE id = 'obs-v6'"
          )
          .run()
      ).toThrow(/CHECK constraint failed/);
    } finally {
      db.close();
    }

    const reopened = getDatabase(dbPath);
    try {
      expect(reopened.pragma("user_version", { simple: true })).toBe(9);
      const columns = reopened
        .prepare<[], { name: string }>("PRAGMA table_info(observations)")
        .all()
        .filter((column) => column.name === "importance");
      expect(columns).toHaveLength(1);
    } finally {
      reopened.close();
    }
  });

  it("memory init and doctor apply the v6 -> v9 migration to an existing database", async () => {
    const context = resolveProjectContext({ explicitRoot: tempDir });
    const portablePath = memoryDbPath(context.uid);
    fs.mkdirSync(path.dirname(portablePath), { recursive: true });
    createLegacyV6Database(portablePath, tempDir);

    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    });
    vi.spyOn(console, "error").mockImplementation(() => {});

    await handleDoctorCommand({ "--project": tempDir, "--json": true });
    let probe = new Database(portablePath, { readonly: true });
    try {
      expect(probe.pragma("user_version", { simple: true })).toBe(9);
      const columns = probe
        .prepare<[], { name: string }>("PRAGMA table_info(observations)")
        .all()
        .map((column) => column.name);
      expect(columns).toContain("importance");
      expect(columns).toContain("expires_at");
    } finally {
      probe.close();
    }

    // Recreate an old database and let `memory init` migrate it too.
    const initPath = path.join(tempDir, "memory-init-legacy.db");
    createLegacyV6Database(initPath, tempDir);
    await handleMemoryCommand("init", {
      "--db": initPath,
      "--project": tempDir,
      "--no-marker": true,
    });
    probe = new Database(initPath, { readonly: true });
    try {
      expect(probe.pragma("user_version", { simple: true })).toBe(9);
      const columns = probe
        .prepare<[], { name: string }>("PRAGMA table_info(observations)")
        .all()
        .map((column) => column.name);
      expect(columns).toContain("importance");
      expect(columns).toContain("expires_at");
    } finally {
      probe.close();
    }
    expect(process.exitCode ?? 0).toBe(0);
  });

  it("saves, exposes and validates importance/expiresAt through the service, CLI and MCP", async () => {
    const dbPath = path.join(tempDir, "memory.db");
    const service = new MemoryService({ dbPath, projectRoot: tempDir });
    let savedId: string;
    let expiresAt: string;
    try {
      const defaulted = service.saveObservation({
        category: "decision",
        title: "Default importance",
        content: "Default metadata",
      });
      expect(defaulted.importance).toBe(3);
      expect(defaulted.expires_at).toBeNull();
      expect(defaulted.expiresAt).toBeNull();

      const fixedNow = Date.parse("2099-01-01T00:00:00Z");
      const withTtl = service.saveObservation({
        category: "decision",
        title: "High importance TTL",
        content: "Has a TTL",
        importance: 5,
        ttl: "12h",
        now: fixedNow,
      });
      savedId = withTtl.id;
      expiresAt = withTtl.expiresAt!;
      expect(withTtl.importance).toBe(5);
      expect(expiresAt).toBe("2099-01-01T12:00:00.000Z");
      expect(withTtl.expires_at).toBe(expiresAt);

      const loaded = service.getObservation(savedId);
      expect(loaded).toMatchObject({
        id: savedId,
        importance: 5,
        expiresAt,
        expires_at: expiresAt,
      });
      const listed = service.listObservations();
      const listedEntry = listed.find((entry) => entry.id === savedId)!;
      expect(listedEntry.importance).toBe(5);
      expect(listedEntry.expiresAt).toBe(expiresAt);

      expect(() =>
        service.saveObservation({
          category: "decision",
          title: "Bad importance",
          content: "No write",
          importance: 8,
        })
      ).toThrow(/importance.*between 1 and 5/i);
      expect(() =>
        service.saveObservation({
          category: "decision",
          title: "Both expiry options",
          content: "No write",
          expiresAt: "2030-01-01",
          ttl: "30d",
        })
      ).toThrow(/mutually exclusive/i);
    } finally {
      service.close(true);
    }

    const logs: string[] = [];
    const errors: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    });
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errors.push(args.map(String).join(" "));
    });

    await handleMemoryCommand(
      "save",
      {
        "--db": dbPath,
        "--project": tempDir,
        "--category": "convention",
        "--title": "CLI metadata",
        "--content": "Saved through the CLI",
        "--importance": "4",
        "--expires-at": "2030-01-15",
        "--json": true,
      },
      []
    );
    expect(process.exitCode ?? 0).toBe(0);
    const savedJson = JSON.parse(logs[logs.length - 1]!) as {
      id: string;
      importance: number;
      expiresAt: string;
      expires_at: string;
    };
    expect(savedJson.importance).toBe(4);
    expect(savedJson.expiresAt).toBe("2030-01-15T00:00:00.000Z");
    expect(savedJson.expires_at).toBe("2030-01-15T00:00:00.000Z");

    logs.length = 0;
    await handleMemoryCommand(
      "list",
      { "--db": dbPath, "--project": tempDir, "--json": true },
      []
    );
    const listedJson = JSON.parse(logs[logs.length - 1]!) as Array<{
      id: string;
      importance: number;
      expiresAt: string | null;
    }>;
    expect(listedJson.find((entry) => entry.id === savedJson.id)).toMatchObject({
      importance: 4,
      expiresAt: "2030-01-15T00:00:00.000Z",
    });

    logs.length = 0;
    await handleMemoryCommand(
      "get",
      { "--db": dbPath, "--project": tempDir, "--json": true },
      [savedId]
    );
    const gotJson = JSON.parse(logs[logs.length - 1]!) as {
      id: string;
      importance: number;
      expiresAt: string;
    };
    expect(gotJson).toMatchObject({ id: savedId, importance: 5, expiresAt });

    for (const badArgs of [
      { "--importance": "0" },
      { "--importance": "6" },
      { "--ttl": "30x" },
      { "--expires-at": "2026-02-30" },
      { "--expires-at": "2030-01-01", "--ttl": "30d" },
    ]) {
      process.exitCode = 0;
      errors.length = 0;
      await handleMemoryCommand(
        "save",
        {
          "--db": dbPath,
          "--project": tempDir,
          "--category": "convention",
          "--title": "Invalid metadata",
          "--content": "Should fail",
          ...badArgs,
        },
        []
      );
      expect(process.exitCode, JSON.stringify(badArgs)).toBe(1);
      expect(errors.join("\n")).not.toBe("");
    }
    const checkService = new MemoryService({ dbPath, projectRoot: tempDir });
    try {
      expect(checkService.getObservation("missing")).toBeNull();
    } finally {
      checkService.close(true);
    }

    expect(
      MuninnSaveSchema.safeParse(
        normalizeArgs({
          category: "decision",
          title: "MCP metadata",
          content: "Via MCP",
          importance: "5",
          expires_at: "2030-02-01",
        })
      ).success
    ).toBe(true);
    expect(
      MuninnSaveSchema.safeParse({
        category: "decision",
        title: "MCP bad importance",
        content: "No",
        importance: 9,
      }).success
    ).toBe(false);

    const mcpService = new MemoryService({ dbPath, projectRoot: tempDir });
    const server = createMcpServer(mcpService);
    const [serverTransport, clientTransport] =
      InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client(
      { name: "metadata-test-client", version: "1.0.0" },
      { capabilities: {} }
    );
    await client.connect(clientTransport);
    try {
      const listedTools = await client.listTools();
      const saveTool = listedTools.tools.find(
        (tool) => tool.name === "muninn_save"
      )!;
      expect(saveTool.inputSchema.properties).toHaveProperty("importance");
      expect(saveTool.inputSchema.properties).toHaveProperty("expiresAt");

      const result = (await client.callTool({
        name: "muninn_save",
        arguments: {
          category: "decision",
          title: "MCP saved metadata",
          content: "Saved with importance",
          importance: 2,
          expiresAt: "2030-03-01T10:00:00Z",
        },
      })) as {
        content: Array<{ type: string; text: string }>;
        isError?: boolean;
      };
      expect(result.isError).toBeFalsy();
      const data = JSON.parse(result.content[0]!.text) as {
        importance: number;
        expiresAt: string;
      };
      expect(data.importance).toBe(2);
      expect(data.expiresAt).toBe("2030-03-01T10:00:00.000Z");
    } finally {
      await client.close();
      await server.close();
      mcpService.close(true);
    }
    expect(errors.join("\n")).not.toBe("");
  });
});
