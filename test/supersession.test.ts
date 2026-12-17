import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import {
  getDatabase,
  type Observation,
} from "../src/db/client.js";
import { MemoryService } from "../src/service/memory-service.js";

describe("append-only memory supersession", () => {
  let tempDir: string;
  let db: Database.Database;
  let service: MemoryService;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "muninn-versioned-memory-"));
    db = getDatabase(":memory:");
    service = new MemoryService({ db, projectRoot: tempDir });
  });

  afterEach(() => {
    service.close(true);
    if (db.open) db.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  function observationRow(id: string): Observation {
    return db
      .prepare<[string], Observation>(
        `SELECT id, project_id, category, title, content, topic_key, status,
                superseded_by, supersedes, scope, agent, session_id, tags, files,
                created_at, updated_at
         FROM observations WHERE id = ?`
      )
      .get(id)!;
  }

  function observationCount(): number {
    return db
      .prepare<[], { count: number }>("SELECT COUNT(*) AS count FROM observations")
      .get()!.count;
  }

  it("appends a new active version and leaves the old entry intact", () => {
    const first = service.saveObservation({
      category: "decision",
      title: "Storage v1",
      content: "Use one database file for every project.",
      topicKey: "storage",
    });
    const second = service.saveObservation({
      category: "decision",
      title: "Storage v2",
      content: "Use one database file per project.",
      supersedes: "storage",
    });

    expect(second.status).toBe("active");
    expect(second.topic_key).toBe("storage");
    expect(second.supersedes).toBe(first.id);
    expect(second.superseded_by).toBeNull();

    expect(observationRow(first.id)).toMatchObject({
      status: "superseded",
      superseded_by: second.id,
      supersedes: null,
      title: "Storage v1",
      content: "Use one database file for every project.",
      topic_key: "storage",
    });
    expect(observationCount()).toBe(2);
  });

  it("rejects a duplicate active key without supersedes and explains both ways out", () => {
    service.saveObservation({
      category: "decision",
      title: "Only version",
      content: "Current.",
      topicKey: "storage",
    });
    const attempt = () =>
      service.saveObservation({
        category: "decision",
        title: "Duplicate version",
        content: "Should not be written.",
        topicKey: "storage",
      });

    expect(attempt).toThrow(/An active decision with key "storage" already exists/i);
    expect(attempt).toThrow(/--supersedes storage/);
    expect(attempt).toThrow(/--history storage/);
    expect(observationCount()).toBe(1);
  });

  it("rejects an empty supersedes key", () => {
    expect(() =>
      service.saveObservation({
        category: "decision",
        title: "Empty supersedes",
        content: "Nothing is replaced.",
        supersedes: "   ",
      })
    ).toThrow(/non-empty key/i);
  });

  it("rejects a supersedes key that does not exist", () => {
    expect(() =>
      service.saveObservation({
        category: "decision",
        title: "Missing predecessor",
        content: "Nothing matches.",
        supersedes: "missing-key",
      })
    ).toThrow(/no active decision with that key/i);
    expect(observationCount()).toBe(0);
  });

  it("rejects a supersedes key whose chain has no active entry", () => {
    const dead = service.saveObservation({
      category: "decision",
      title: "Dead decision",
      content: "Already retired.",
      topicKey: "dead-key",
    });
    db.prepare(
      "UPDATE observations SET status = 'superseded', superseded_by = NULL WHERE id = ?"
    ).run(dead.id);

    expect(() =>
      service.saveObservation({
        category: "decision",
        title: "Revive",
        content: "Should not be written.",
        supersedes: "dead-key",
      })
    ).toThrow(/already superseded/i);
    expect(observationCount()).toBe(1);
  });

  it("rejects a new key that differs from the superseded key", () => {
    service.saveObservation({
      category: "decision",
      title: "Alpha",
      content: "Current alpha.",
      topicKey: "alpha",
    });
    expect(() =>
      service.saveObservation({
        category: "decision",
        title: "Beta",
        content: "Would split the chain.",
        topicKey: "beta",
        supersedes: "alpha",
      })
    ).toThrow(/does not match the supersedes key/i);
  });

  it("inherits the key from supersedes when the new entry omits it", () => {
    const first = service.saveObservation({
      category: "decision",
      title: "Inherited key v1",
      content: "First.",
      topicKey: "inherit-key",
    });
    const second = service.saveObservation({
      category: "decision",
      title: "Inherited key v2",
      content: "Second.",
      supersedes: "inherit-key",
    });
    expect(second.topic_key).toBe("inherit-key");
    expect(second.supersedes).toBe(first.id);
  });

  it("links a three-version chain in both directions", () => {
    const v1 = service.saveObservation({
      category: "decision",
      title: "Chain v1",
      content: "Version one.",
      topicKey: "chain",
    });
    const v2 = service.saveObservation({
      category: "decision",
      title: "Chain v2",
      content: "Version two.",
      supersedes: "chain",
    });
    const v3 = service.saveObservation({
      category: "decision",
      title: "Chain v3",
      content: "Version three.",
      supersedes: "chain",
    });

    expect(observationRow(v1.id)).toMatchObject({
      status: "superseded",
      superseded_by: v2.id,
      supersedes: null,
    });
    expect(observationRow(v2.id)).toMatchObject({
      status: "superseded",
      superseded_by: v3.id,
      supersedes: v1.id,
    });
    expect(observationRow(v3.id)).toMatchObject({
      status: "active",
      superseded_by: null,
      supersedes: v2.id,
    });

    const history = service.getObservationHistory("chain");
    expect(history.key).toBe("chain");
    expect(history.entries.map((entry) => entry.id)).toEqual([
      v1.id,
      v2.id,
      v3.id,
    ]);
    expect(history.entries.map((entry) => entry.is_current)).toEqual([
      false,
      false,
      true,
    ]);
    expect(history.entries.map((entry) => entry.supersedes)).toEqual([
      null,
      v1.id,
      v2.id,
    ]);
    expect(history.entries.map((entry) => entry.superseded_by)).toEqual([
      v2.id,
      v3.id,
      null,
    ]);
    // Every historical body is still present and unchanged.
    expect(history.entries.map((entry) => entry.content)).toEqual([
      "Version one.",
      "Version two.",
      "Version three.",
    ]);
  });

  it("scopes uniqueness and supersession to the observation category", () => {
    const decision = service.saveObservation({
      category: "decision",
      title: "Decision about shared",
      content: "Decision.",
      topicKey: "shared",
    });
    const convention = service.saveObservation({
      category: "convention",
      title: "Convention about shared",
      content: "Convention.",
      topicKey: "shared",
    });

    const replacement = service.saveObservation({
      category: "decision",
      title: "Decision replacement",
      content: "New decision.",
      supersedes: "shared",
    });

    expect(observationRow(decision.id).status).toBe("superseded");
    expect(observationRow(replacement.id).status).toBe("active");
    expect(observationRow(convention.id)).toMatchObject({
      status: "active",
      superseded_by: null,
    });

    const conventions = service.getObservationHistory("shared", {
      category: "convention",
    });
    expect(conventions.entries.map((entry) => entry.id)).toEqual([convention.id]);
  });

  it("lists only current entries by default and marks them", () => {
    const first = service.saveObservation({
      category: "decision",
      title: "List v1",
      content: "First.",
      topicKey: "list-key",
    });
    const second = service.saveObservation({
      category: "decision",
      title: "List v2",
      content: "Second.",
      supersedes: "list-key",
    });

    const current = service.listObservations({ key: "list-key" });
    expect(current.map((entry) => entry.id)).toEqual([second.id]);
    expect(current[0].is_current).toBe(true);
    expect(current[0].status).toBe("active");

    const all = service.listObservations({
      key: "list-key",
      includeSuperseded: true,
    });
    expect(all.map((entry) => entry.id).sort()).toEqual(
      [first.id, second.id].sort()
    );
    expect(all.find((entry) => entry.id === first.id)?.is_current).toBe(false);
    expect(all.find((entry) => entry.id === second.id)?.is_current).toBe(true);

    const history = service.getObservationHistory("list-key");
    expect(history.entries.map((entry) => entry.is_current)).toEqual([
      false,
      true,
    ]);
  });

  it("derives a missing supersedes link for rows written before the column existed", () => {
    const first = service.saveObservation({
      category: "decision",
      title: "Legacy v1",
      content: "First.",
      topicKey: "legacy-chain",
    });
    const second = service.saveObservation({
      category: "decision",
      title: "Legacy v2",
      content: "Second.",
      supersedes: "legacy-chain",
    });
    // Simulate a row created before schema v6.
    db.prepare("UPDATE observations SET supersedes = NULL WHERE id = ?").run(
      second.id
    );

    const history = service.getObservationHistory("legacy-chain");
    expect(history.entries.map((entry) => entry.id)).toEqual([
      first.id,
      second.id,
    ]);
    expect(history.entries[0].superseded_by).toBe(second.id);
    expect(history.entries[1].supersedes).toBe(first.id);
  });

  it("keeps global-scope chains separate from project memory", () => {
    const key = `global-preference-${Math.random().toString(16).slice(2)}`;
    const first = service.saveObservation({
      category: "convention",
      title: "Global convention v1",
      content: "First global preference.",
      topicKey: key,
      scope: "global",
    });
    const second = service.saveObservation({
      category: "convention",
      title: "Global convention v2",
      content: "Second global preference.",
      supersedes: key,
      scope: "global",
    });

    expect(second.topic_key).toBe(key);
    const globalList = service.listObservations({
      scope: "global",
      key,
    });
    expect(globalList.map((entry) => entry.id)).toEqual([second.id]);
    expect(globalList[0].scope).toBe("global");

    const history = service.getObservationHistory(key, { scope: "global" });
    expect(history.entries.map((entry) => entry.id)).toEqual([
      first.id,
      second.id,
    ]);

    expect(service.listObservations({ scope: "project", key })).toEqual([]);
  });

  it("preserves supersedes through JSONL export and import", () => {
    const first = service.saveObservation({
      category: "decision",
      title: "Snapshot v1",
      content: "First.",
      topicKey: "snapshot-chain",
    });
    const second = service.saveObservation({
      category: "decision",
      title: "Snapshot v2",
      content: "Second.",
      supersedes: "snapshot-chain",
    });

    const file = path.join(tempDir, "memory.jsonl");
    service.syncToDisk(file);

    const target = new MemoryService({ dbPath: ":memory:", projectRoot: tempDir });
    try {
      target.importFromDisk(file);
      const importedFirst = target.db
        .prepare<[string], Observation>(
          "SELECT id, status, superseded_by, supersedes FROM observations WHERE id = ?"
        )
        .get(first.id);
      const importedSecond = target.db
        .prepare<[string], Observation>(
          "SELECT id, status, superseded_by, supersedes FROM observations WHERE id = ?"
        )
        .get(second.id);
      expect(importedFirst).toMatchObject({
        status: "superseded",
        superseded_by: second.id,
        supersedes: null,
      });
      expect(importedSecond).toMatchObject({
        status: "active",
        superseded_by: null,
        supersedes: first.id,
      });
    } finally {
      target.close(true);
    }
  });
});
