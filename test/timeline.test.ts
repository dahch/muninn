import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { getDatabase } from "../src/db/client.js";
import { MemoryService } from "../src/service/memory-service.js";
import { globalMemoryDbPath } from "../src/project/identity.js";

describe("derived timeline", () => {
  let tempDir: string;
  let db: Database.Database;
  let service: MemoryService;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "muninn-timeline-"));
    const globalPath = globalMemoryDbPath();
    fs.rmSync(globalPath, { force: true });
    fs.rmSync(`${globalPath}-wal`, { force: true });
    fs.rmSync(`${globalPath}-shm`, { force: true });
    db = getDatabase(":memory:");
    service = new MemoryService({ db, projectRoot: tempDir });
  });

  afterEach(() => {
    service.close(true);
    if (db.open) db.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  function setObservationTimes(
    id: string,
    created: string,
    updated: string
  ): void {
    db.prepare(
      "UPDATE observations SET created_at = ?, updated_at = ? WHERE id = ?"
    ).run(created, updated, id);
  }

  function setHandoffTimes(id: string, created: string, updated: string): void {
    db.prepare(
      "UPDATE handoffs SET created_at = ?, updated_at = ? WHERE id = ?"
    ).run(created, updated, id);
  }

  it("derives observation, handoff and supersession events", () => {
    const v1 = service.saveObservation({
      category: "decision",
      title: "Timeline v1",
      content: "First version.",
      topicKey: "timeline-key",
    });
    const v2 = service.saveObservation({
      category: "decision",
      title: "Timeline v2",
      content: "Second version.",
      supersedes: "timeline-key",
    });
    const h1 = service.saveHandoff({
      goal: "Timeline handoff v1",
      state: "First handoff.",
    });
    const h2 = service.saveHandoff({
      goal: "Timeline handoff v2",
      state: "Second handoff.",
    });

    setObservationTimes(v1.id, "2026-01-01 00:00:01", "2026-01-01 00:00:02");
    setObservationTimes(v2.id, "2026-01-01 00:00:03", "2026-01-01 00:00:03");
    setHandoffTimes(h1.id, "2026-01-01 00:00:04", "2026-01-01 00:00:05");
    setHandoffTimes(h2.id, "2026-01-01 00:00:06", "2026-01-01 00:00:06");

    const events = service.getTimeline();
    expect(events.map((event) => event.timestamp)).toEqual([
      "2026-01-01 00:00:06",
      "2026-01-01 00:00:05",
      "2026-01-01 00:00:04",
      "2026-01-01 00:00:03",
      "2026-01-01 00:00:02",
      "2026-01-01 00:00:01",
    ]);
    expect(events.map((event) => event.type)).toEqual([
      "handoff",
      "supersession",
      "handoff",
      "observation",
      "supersession",
      "observation",
    ]);

    const observationEvent = events.find(
      (event) => event.type === "observation" && event.id === v2.id
    )!;
    expect(observationEvent).toMatchObject({
      source_type: "observation",
      scope: "project",
      category: "decision",
      key: "timeline-key",
      status: "active",
    });
    expect(observationEvent.summary).toContain("Timeline v2");

    const observationSupersession = events.find(
      (event) => event.type === "supersession" && event.id === v1.id
    )!;
    expect(observationSupersession.replaces_id).toBe(v2.id);
    expect(observationSupersession.replaces_title).toBe("Timeline v2");
    expect(observationSupersession.summary).toContain("Timeline v1");
    expect(observationSupersession.summary).toContain("Timeline v2");

    const handoffSupersession = events.find(
      (event) => event.type === "supersession" && event.id === h1.id
    )!;
    expect(handoffSupersession.source_type).toBe("handoff");
    expect(handoffSupersession.replaces_id).toBe(h2.id);
    expect(handoffSupersession.replaces_title).toBe("Timeline handoff v2");
  });

  it("orders oldest first on request", () => {
    const first = service.saveObservation({
      category: "discovery",
      title: "Older",
      content: "Older.",
    });
    const second = service.saveObservation({
      category: "discovery",
      title: "Newer",
      content: "Newer.",
    });
    setObservationTimes(first.id, "2026-01-01 00:00:01", "2026-01-01 00:00:01");
    setObservationTimes(second.id, "2026-01-01 00:00:02", "2026-01-01 00:00:02");

    const events = service.getTimeline({ order: "asc" });
    expect(events.map((event) => event.id)).toEqual([first.id, second.id]);
    expect(events.map((event) => event.type)).toEqual([
      "observation",
      "observation",
    ]);
  });

  it("filters by event type", () => {
    const v1 = service.saveObservation({
      category: "decision",
      title: "Type v1",
      content: "First.",
      topicKey: "type-key",
    });
    service.saveObservation({
      category: "decision",
      title: "Type v2",
      content: "Second.",
      supersedes: "type-key",
    });
    const h1 = service.saveHandoff({ goal: "Type handoff v1", state: "One." });
    service.saveHandoff({ goal: "Type handoff v2", state: "Two." });
    setObservationTimes(v1.id, "2026-01-01 00:00:01", "2026-01-01 00:00:02");
    setHandoffTimes(h1.id, "2026-01-01 00:00:03", "2026-01-01 00:00:04");

    expect(
      service.getTimeline({ type: "observation" }).every(
        (event) => event.type === "observation"
      )
    ).toBe(true);
    const observations = service.getTimeline({ type: "observation" });
    expect(observations).toHaveLength(2);

    const handoffs = service.getTimeline({ type: "handoff" });
    expect(handoffs).toHaveLength(2);
    expect(handoffs.every((event) => event.type === "handoff")).toBe(true);

    const supersessions = service.getTimeline({ type: "supersession" });
    expect(supersessions).toHaveLength(2);
    expect(
      supersessions.map((event) => event.source_type).sort()
    ).toEqual(["handoff", "observation"]);
    expect(
      service.getTimeline({ type: "supersession" }).some(
        (event) => event.id === v1.id
      )
    ).toBe(true);
  });

  it("filters by scope and keeps handoffs project-only", () => {
    const projectObservation = service.saveObservation({
      category: "decision",
      title: "Project observation",
      content: "Project scope.",
      topicKey: "project-scope-key",
    });
    const globalObservation = service.saveObservation({
      category: "convention",
      title: "Global preference",
      content: "Global scope.",
      topicKey: "global-scope-key",
      scope: "global",
    });
    service.saveHandoff({ goal: "Scoped handoff", state: "Project." });
    setObservationTimes(
      projectObservation.id,
      "2026-01-01 00:00:01",
      "2026-01-01 00:00:01"
    );

    const project = service.getTimeline();
    expect(project.every((event) => event.scope === "project")).toBe(true);
    expect(project.some((event) => event.id === globalObservation.id)).toBe(false);

    const global = service.getTimeline({ scope: "global" });
    expect(global.length).toBeGreaterThan(0);
    expect(global.every((event) => event.scope === "global")).toBe(true);
    expect(global.some((event) => event.id === globalObservation.id)).toBe(true);
    expect(global.some((event) => event.type === "handoff")).toBe(false);

    const all = service.getTimeline({ scope: "all" });
    expect(all.some((event) => event.scope === "project")).toBe(true);
    expect(all.some((event) => event.scope === "global")).toBe(true);
    expect(all.some((event) => event.type === "handoff")).toBe(true);
  });

  it("respects the limit after ordering", () => {
    const ids: string[] = [];
    for (let index = 0; index < 4; index++) {
      const observation = service.saveObservation({
        category: "discovery",
        title: `Limit ${index}`,
        content: `Limit body ${index}.`,
      });
      setObservationTimes(
        observation.id,
        `2026-01-01 00:00:0${index + 1}`,
        `2026-01-01 00:00:0${index + 1}`
      );
      ids.push(observation.id);
    }

    const limited = service.getTimeline({ limit: 2 });
    expect(limited).toHaveLength(2);
    expect(limited.map((event) => event.id)).toEqual([ids[3], ids[2]]);
  });

  it("derives supersessions without creating a timeline table", () => {
    const first = service.saveObservation({
      category: "decision",
      title: "No table v1",
      content: "First.",
      topicKey: "no-table-key",
    });
    service.saveObservation({
      category: "decision",
      title: "No table v2",
      content: "Second.",
      supersedes: "no-table-key",
    });

    const tables = db
      .prepare<[], { name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table'"
      )
      .all()
      .map((row) => row.name);
    expect(tables.some((name) => name.toLowerCase().includes("timeline"))).toBe(
      false
    );

    const supersession = service
      .getTimeline({ type: "supersession" })
      .find((event) => event.id === first.id);
    expect(supersession).toBeDefined();
  });

  it("returns no events for an empty database", () => {
    expect(service.getTimeline()).toEqual([]);
  });

  it("bounds long summaries", () => {
    service.saveObservation({
      category: "discovery",
      title: "x".repeat(500),
      content: "Long title.",
    });
    const [event] = service.getTimeline({ type: "observation" });
    expect(event.summary.length).toBeLessThanOrEqual(160);
  });
});
