import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getDatabase } from "../src/db/client.js";
import { MemoryService, sanitizeFtsQuery } from "../src/service/memory-service.js";
import { planSearchQuery } from "../src/service/search-plan.js";
import {
  OBSERVATION_BM25_B,
  OBSERVATION_BM25_K1,
  ObservationBm25Scorer,
} from "../src/service/observation-bm25.js";

describe("observation BM25 scorer", () => {
  let tempDir: string;
  let db: ReturnType<typeof getDatabase>;
  let service: MemoryService;

  beforeEach(() => {
    tempDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "muninn-bm25-"))
    );
    db = getDatabase(":memory:");
    service = new MemoryService({ db, projectRoot: tempDir });
  });

  afterEach(() => {
    try {
      service.close(false);
    } catch {
      // already closed
    }
    if (db.open) db.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("matches built-in FTS5 bm25 at the default b and k1", () => {
    expect(OBSERVATION_BM25_B).toBe(0.25);
    expect(OBSERVATION_BM25_K1).toBe(2.0);
    service.saveObservation({
      category: "note",
      title: "Alpha note",
      content: "alpha beta gamma short document",
      topicKey: "bm25.alpha",
    });
    service.saveObservation({
      category: "note",
      title: "Beta note",
      content:
        "alpha beta delta " + "longer filler words without the target ".repeat(12),
      topicKey: "bm25.beta",
    });
    service.saveObservation({
      category: "note",
      title: "Phrase note",
      content: "the 5 day plan mentions alpha and beta together",
      topicKey: "bm25.phrase",
    });

    const scorer = new ObservationBm25Scorer(db, 0.75, 1.2);
    for (const query of ["alpha beta", "5-day", "alpha"]) {
      const exact = sanitizeFtsQuery(query);
      const plan = planSearchQuery(query, exact);
      expect(plan).not.toBeNull();
      for (const fts of [plan!.exact, plan!.broad]) {
        const rows = db
          .prepare(
            "SELECT rowid, bm25(observations_fts) AS rank FROM observations_fts WHERE observations_fts MATCH ?"
          )
          .all(fts) as Array<{ rowid: number; rank: number }>;
        expect(rows.length).toBeGreaterThan(0);
        const scoreDoc = scorer.scoreQuery(fts);
        for (const row of rows) {
          expect(scoreDoc(row.rowid)).toBeCloseTo(row.rank, 10);
        }
      }
    }
  });

  it("refreshes its index cache after observation writes", () => {
    service.saveObservation({
      category: "note",
      title: "Initial note",
      content: "alpha initial document",
      topicKey: "bm25.cache.one",
    });
    expect(service.search({ query: "alpha" })).toHaveLength(1);

    service.saveObservation({
      category: "note",
      title: "New note",
      content: "zephyr appears only after the first search",
      topicKey: "bm25.cache.two",
    });
    const results = service.search({ query: "zephyr" });
    expect(results).toHaveLength(1);
    expect(results[0]!.title).toBe("New note");
  });
});
