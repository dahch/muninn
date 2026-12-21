import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { getDatabase, type Observation } from "../src/db/client.js";
import { MemoryService } from "../src/service/memory-service.js";
import { analyzeObservationIntegrity } from "../src/service/memory-versioning.js";

describe("versioned memory diff and revert", () => {
  let tempDir: string;
  let db: Database.Database;
  let service: MemoryService;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "muninn-versioning-"));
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

  function saveThreeVersions(key = "storage") {
    const v1 = service.saveObservation({
      category: "decision",
      title: "Storage v1",
      content: "alpha\nbeta\ngamma",
      topicKey: key,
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
  }

  it("diffs the previous and latest versions by default with a unified diff", () => {
    const { v2, v3 } = saveThreeVersions();

    const result = service.diffObservation("storage");
    expect(result.key).toBe("storage");
    expect(result.category).toBe("decision");
    expect(result.scope).toBe("project");
    expect(result.from).toMatchObject({
      id: v2.id,
      version: 2,
      created_at: v2.created_at,
      title: "Storage v2",
      content: "alpha\nbeta\ngamma",
    });
    expect(result.to).toMatchObject({
      id: v3.id,
      version: 3,
      title: "Storage v2",
      content: "alpha\nBETA\ngamma",
    });
    expect(result.titleChanged).toBe(false);
    expect(result.contentChanged).toBe(true);
    expect(result.diff).toContain(`--- v2 (${v2.id})`);
    expect(result.diff).toContain(`+++ v3 (${v3.id})`);
    expect(result.diff).toContain("-beta");
    expect(result.diff).toContain("+BETA");
    expect(result.diff).not.toContain("Title:");
  });

  it("supports explicit versions, full ids, unique prefixes and empty diffs", () => {
    const v1 = service.saveObservation({
      category: "decision",
      title: "Storage v1",
      content: "alpha\nbeta",
      topicKey: "selectors",
      id: "select-v1-aaaa",
    });
    const v2 = service.saveObservation({
      category: "decision",
      title: "Storage v2",
      content: "alpha\nbeta",
      supersedes: "selectors",
      id: "select-v2-bbbb",
    });
    const v3 = service.saveObservation({
      category: "decision",
      title: "Storage v2",
      content: "alpha\nBETA",
      supersedes: "selectors",
      id: "select-v3-cccc",
    });

    const titleOnly = service.diffObservation("selectors", {
      from: "v1",
      to: "v2",
    });
    expect(titleOnly.from.id).toBe(v1.id);
    expect(titleOnly.to.id).toBe(v2.id);
    expect(titleOnly.titleChanged).toBe(true);
    expect(titleOnly.contentChanged).toBe(false);
    expect(titleOnly.diff).toContain("Title:");
    expect(titleOnly.diff).toContain("-Storage v1");
    expect(titleOnly.diff).toContain("+Storage v2");

    const byPrefix = service.diffObservation("selectors", {
      from: "select-v2",
      to: "select-v3",
    });
    expect(byPrefix.from.id).toBe(v2.id);
    expect(byPrefix.to.id).toBe(v3.id);
    expect(byPrefix.titleChanged).toBe(false);
    expect(byPrefix.contentChanged).toBe(true);

    const same = service.diffObservation("selectors", {
      from: v3.id,
      to: "v3",
    });
    expect(same.titleChanged).toBe(false);
    expect(same.contentChanged).toBe(false);
    expect(same.diff).toBe("");
  });

  it("reports clear diff errors for missing keys, versions, ambiguous ids and single-element chains", () => {
    const single = service.saveObservation({
      category: "decision",
      title: "Only one",
      content: "Body",
      topicKey: "single-key",
    });
    expect(() => service.diffObservation("missing-key")).toThrow(
      /No observations found for key "missing-key"/
    );
    expect(() => service.diffObservation("single-key")).toThrow(
      new RegExp(`only one version \\(v1, ${single.id}\\)`)
    );

    service.saveObservation({
      category: "decision",
      title: "Ambiguous 1",
      content: "One",
      topicKey: "ambiguous-key",
      id: "ambig-111",
    });
    service.saveObservation({
      category: "decision",
      title: "Ambiguous 2",
      content: "Two",
      supersedes: "ambiguous-key",
      id: "ambig-222",
    });
    expect(() =>
      service.diffObservation("ambiguous-key", { from: "v9" })
    ).toThrow(/Version "v9" does not exist/);
    expect(() =>
      service.diffObservation("ambiguous-key", { from: "ambig-" })
    ).toThrow(/Ambiguous version id prefix "ambig-"/);
    expect(() =>
      service.diffObservation("ambiguous-key", { from: "unknown-id" })
    ).toThrow(/was not found in the chain/);
  });

  it("asks for a category when the same key lives in more than one category", () => {
    service.saveObservation({
      category: "decision",
      title: "Decision v1",
      content: "One",
      topicKey: "shared-key",
    });
    service.saveObservation({
      category: "decision",
      title: "Decision v2",
      content: "Two",
      supersedes: "shared-key",
    });
    service.saveObservation({
      category: "convention",
      title: "Convention v1",
      content: "Other",
      topicKey: "shared-key",
    });

    expect(() => service.diffObservation("shared-key")).toThrow(
      /multiple categories \(convention, decision\); pass --category/
    );
    const scoped = service.diffObservation("shared-key", {
      category: "decision",
    });
    expect(scoped.category).toBe("decision");
    expect(scoped.from.version).toBe(1);
    expect(scoped.to.version).toBe(2);
  });

  it("reverts append-only with a new active row and keeps repeated reverts idempotent", () => {
    const v1 = service.saveObservation({
      category: "convention",
      title: "Policy v1",
      content: "Old\nBody",
      topicKey: "policy",
      tags: ["team", "core"],
    });
    const v2 = service.saveObservation({
      category: "convention",
      title: "Policy v2",
      content: "New\nBody",
      supersedes: "policy",
    });

    const reverted = service.revertObservation("policy", {
      to: "v1",
      reason: "Regression in v2",
    });
    expect(reverted.changed).toBe(true);
    expect(reverted.target.id).toBe(v1.id);
    expect(reverted.superseded?.id).toBe(v2.id);
    expect(reverted.reason).toBe("Regression in v2");
    expect(reverted.observation).toBeTruthy();
    const created = reverted.observation!;
    expect(created.id).not.toBe(v1.id);
    expect(created.id).not.toBe(v2.id);
    expect(created.status).toBe("active");
    expect(created.title).toBe("Policy v1");
    expect(created.content).toBe("Old\nBody");
    expect(created.category).toBe("convention");
    expect(created.scope).toBe("project");
    expect(created.supersedes).toBe(v2.id);
    expect(created.superseded_by).toBeNull();
    expect(created.agent).toBe("muninn-revert");
    expect(JSON.parse(created.tags ?? "[]")).toEqual([
      "team",
      "core",
      "revert-reason: Regression in v2",
    ]);

    expect(observationRow(v2.id)).toMatchObject({
      status: "superseded",
      superseded_by: created.id,
      title: "Policy v2",
      content: "New\nBody",
    });
    expect(observationRow(v1.id)).toMatchObject({
      status: "superseded",
      title: "Policy v1",
      content: "Old\nBody",
    });
    expect(observationCount()).toBe(3);

    const history = service.getObservationHistory("policy");
    expect(history.entries.map((entry) => entry.title)).toEqual([
      "Policy v1",
      "Policy v2",
      "Policy v1",
    ]);
    expect(history.entries.at(-1)?.is_current).toBe(true);

    const repeated = service.revertObservation("policy", { to: "v1" });
    expect(repeated.changed).toBe(false);
    expect(repeated.observation?.id).toBe(created.id);
    expect(repeated.message).toMatch(/nothing to do/i);
    expect(observationCount()).toBe(3);

    const alreadyActive = service.revertObservation("policy", { to: "v3" });
    expect(alreadyActive.changed).toBe(false);
    expect(alreadyActive.observation?.id).toBe(created.id);
    expect(alreadyActive.message).toMatch(/already active/i);
    expect(observationCount()).toBe(3);
  });

  it("fails revert when the chain has multiple or zero active observations", () => {
    const v1 = service.saveObservation({
      category: "decision",
      title: "Conflict v1",
      content: "One",
      topicKey: "conflict-key",
    });
    const v2 = service.saveObservation({
      category: "decision",
      title: "Conflict v2",
      content: "Two",
      supersedes: "conflict-key",
    });
    db.prepare(
      "UPDATE observations SET status = 'active', superseded_by = NULL WHERE id = ?"
    ).run(v1.id);

    expect(() =>
      service.revertObservation("conflict-key", { to: "v1" })
    ).toThrow(/2 active observations/);
    expect(observationCount()).toBe(2);

    db.prepare(
      "UPDATE observations SET status = 'superseded', superseded_by = NULL WHERE id IN (?, ?)"
    ).run(v1.id, v2.id);
    expect(() =>
      service.revertObservation("conflict-key", { to: "v1" })
    ).toThrow(/no active observation/);
    expect(() =>
      service.revertObservation("conflict-key", { to: "v99" })
    ).toThrow(/no active observation/);
  });

  it("diffs and reverts global-scope chains in the global store", () => {
    const key = `global-chain-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    service.saveObservation({
      category: "convention",
      title: "Global v1",
      content: "First",
      topicKey: key,
      scope: "global",
    });
    service.saveObservation({
      category: "convention",
      title: "Global v2",
      content: "Second",
      supersedes: key,
      scope: "global",
    });

    const diff = service.diffObservation(key, { scope: "global" });
    expect(diff.scope).toBe("global");
    expect(diff.from.version).toBe(1);
    expect(diff.to.version).toBe(2);

    const reverted = service.revertObservation(key, {
      to: "v1",
      scope: "global",
      reason: "Restore global",
    });
    expect(reverted.changed).toBe(true);
    expect(reverted.scope).toBe("global");
    expect(reverted.observation?.content).toBe("First");
    const history = service.getObservationHistory(key, { scope: "global" });
    expect(history.entries.map((entry) => entry.content)).toEqual([
      "First",
      "Second",
      "First",
    ]);
    expect(history.entries.at(-1)?.is_current).toBe(true);
  });

  it("detects multiple active rows, dangling supersedes, cycles and incoherent superseded_by", () => {
    const projectId = service.currentProject.id;
    const insert = db.prepare(
      `INSERT INTO observations
         (id, project_id, category, title, content, topic_key, status,
          superseded_by, supersedes, scope, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    const add = (
      id: string,
      title: string,
      topicKey: string,
      status: string,
      supersedes: string | null,
      supersededBy: string | null
    ) => {
      insert.run(
        id,
        projectId,
        "decision",
        title,
        title,
        topicKey,
        status,
        supersededBy,
        supersedes,
        "project",
        "2026-01-01 00:00:00",
        "2026-01-01 00:00:00"
      );
    };

    add("dup-a", "Dup A", "dup-key", "active", null, null);
    add("dup-b", "Dup B", "dup-key", "active", null, null);
    add("dang-row", "Dangling", "dang-key", "active", "missing-target", null);
    add("cyc-a", "Cycle A", "cyc-key", "superseded", "cyc-b", "cyc-b");
    add("cyc-b", "Cycle B", "cyc-key", "superseded", "cyc-a", "cyc-a");
    add("mis-a", "Mismatch A", "mis-key", "superseded", null, "mis-b");
    add("mis-b", "Mismatch B", "mis-key", "active", "mis-c", null);
    add("mis-c", "Mismatch C", "mis-key", "superseded", null, null);

    const report = analyzeObservationIntegrity(db);
    expect(report.ok).toBe(false);
    const types = new Set(report.issues.map((issue) => issue.type));
    expect(types).toEqual(
      new Set([
        "multiple_active",
        "dangling_supersedes",
        "cycle",
        "superseded_by_mismatch",
      ])
    );

    const multiple = report.issues.find(
      (issue) => issue.type === "multiple_active"
    )!;
    expect(multiple.ids).toEqual(["dup-a", "dup-b"]);
    expect(multiple.key).toBe("dup-key");

    const dangling = report.issues.find(
      (issue) => issue.type === "dangling_supersedes"
    )!;
    expect(dangling.ids).toEqual(["dang-row", "missing-target"]);

    const cycle = report.issues.find((issue) => issue.type === "cycle")!;
    expect(cycle.ids).toEqual(["cyc-a", "cyc-b"]);

    const mismatches = report.issues.filter(
      (issue) => issue.type === "superseded_by_mismatch"
    );
    expect(
      mismatches.some(
        (issue) =>
          issue.ids.includes("mis-a") && issue.ids.includes("mis-b")
      )
    ).toBe(true);
  });

  it("reports a clean chain as healthy and tolerates legacy null supersedes links", () => {
    const v1 = service.saveObservation({
      category: "decision",
      title: "Clean v1",
      content: "One",
      topicKey: "clean-key",
    });
    const v2 = service.saveObservation({
      category: "decision",
      title: "Clean v2",
      content: "Two",
      supersedes: "clean-key",
    });
    expect(analyzeObservationIntegrity(db)).toEqual({ ok: true, issues: [] });

    db.prepare("UPDATE observations SET supersedes = NULL WHERE id = ?").run(
      v2.id
    );
    expect(analyzeObservationIntegrity(db)).toEqual({ ok: true, issues: [] });
    expect(observationRow(v1.id).superseded_by).toBe(v2.id);
  });
});
