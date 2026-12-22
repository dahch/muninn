import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { MemoryService } from "../src/service/memory-service.js";
import { getDatabase, SCHEMA_VERSION } from "../src/db/client.js";
import * as muninn from "../src/index.js";
import * as retrieval from "../bench/memory-retrieval/lib.mjs";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, "..");
const FIXTURE = path.join(
  REPO_ROOT,
  "bench",
  "memory-retrieval",
  "fixtures",
  "mini-longmemeval.json"
);

function createIsolatedService(root) {
  const home = path.join(root, "home");
  const project = path.join(root, "project");
  const env = { ...process.env, MUNINN_HOME: home };
  delete env.MUNINN_LEGACY_STORAGE;
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(project, { recursive: true });
  const service = new MemoryService({ projectRoot: project, env });
  return { service, home, project, env };
}

describe("memory retrieval benchmark harness", () => {
  let tempDir: string;
  let services: MemoryService[];

  beforeEach(() => {
    tempDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "muninn-retrieval-test-"))
    );
    services = [];
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = 0;
    for (const service of services) {
      try {
        service.close(true);
      } catch {
        // already closed
      }
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  function makeService(): { service: MemoryService; home: string; project: string } {
    const created = createIsolatedService(tempDir);
    services.push(created.service);
    return created;
  }

  it("parses the bundled LongMemEval-S offline fixture", () => {
    const dataset = retrieval.loadDataset(FIXTURE);
    expect(dataset.name).toBe("mini-longmemeval.json");
    expect(dataset.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(dataset.questions).toHaveLength(3);
    expect(dataset.sessions).toHaveLength(5);
    expect(dataset.warnings).toEqual([]);
    expect(dataset.questions.map((q) => q.answerSessionIds)).toEqual([
      ["s-alpha-1"],
      ["s-beta-2"],
      ["s-gamma-3"],
    ]);
    expect(dataset.questions[0].haystackSessionIds).toHaveLength(4);
    expect(dataset.questions[1].haystackSessionIds).toHaveLength(5);
    expect(dataset.sessionsById.get("s-beta-2").text).toContain("Biscuit");
  });

  it("ingests every unique haystack session once as a project note", () => {
    const { service } = makeService();
    const dataset = retrieval.loadDataset(FIXTURE);
    const result = retrieval.ingestDataset(dataset, service);

    expect(result.ingested).toBe(5);
    expect(result.updated).toBe(0);
    expect(result.skipped).toBe(0);
    expect(result.durationMs).toBeGreaterThanOrEqual(0);

    const rows = service.listObservations({
      category: "note",
      scope: "project",
      limit: 50,
    });
    expect(rows).toHaveLength(5);
    for (const row of rows) {
      expect(row.category).toBe("note");
      expect(row.scope).toBe("project");
      expect(row.status).toBe("active");
      expect(row.topic_key).toMatch(/^longmemeval\./);
    }

    const second = retrieval.ingestDataset(dataset, service);
    expect(second.ingested).toBe(0);
    expect(second.updated).toBe(0);
    expect(second.skipped).toBe(5);
  });

  it("evaluates recall@k, MRR, precision, injected tokens and baselines offline", () => {
    const { service } = makeService();
    const dataset = retrieval.loadDataset(FIXTURE);
    retrieval.ingestDataset(dataset, service);

    const { results, timing } = retrieval.evaluateDataset({
      dataset,
      service,
      k: 5,
      kernelBudget: 2000,
    });

    expect(results.dataset.name).toBe("mini-longmemeval.json");
    expect(results.k).toBe(5);
    expect(results.rankingModel).toBe(retrieval.RANKING_MODEL_ID);
    expect(results.ranking.implementation).toBe("MemoryService.search");
    expect(results.aggregate.questions).toBe(3);
    expect(results.aggregate.recallAtK).toBe(1);
    expect(results.aggregate.mrr).toBe(1);
    expect(results.aggregate.precisionAtK).toBeCloseTo(1 / 5, 6);
    expect(results.aggregate.injectedTokens.mean).toBeGreaterThan(0);
    expect(timing.query.p50Ms).toBeGreaterThanOrEqual(0);
    expect(timing.query.p95Ms).toBeGreaterThanOrEqual(timing.query.p50Ms);

    for (const question of results.perQuestion) {
      expect(question.metrics.recallAtK).toBe(1);
      expect(question.metrics.mrr).toBe(1);
      expect(question.metrics.firstEvidenceRank).toBe(1);
      expect(question.metrics.precisionAtK).toBeCloseTo(0.2, 6);
      expect(question.metrics.injectedTokens).toBeGreaterThan(0);

      const searchResults = service.search({
        query: question.question,
        limit: 5,
      });
      const expectedContext = searchResults
        .map(
          (result, index) =>
            `[${index + 1}] ${result.topic_key ?? ""}\n${result.title ?? ""}\n${result.content ?? ""}`
        )
        .join("\n\n");
      expect(question.metrics.injectedTokens).toBe(
        Math.ceil(Buffer.byteLength(expectedContext, "utf8") / 4)
      );

      expect(question.baselines.fullHaystackDump.evidenceCoverage).toBe(1);
      expect(question.baselines.fullHaystackDump.tokens).toBeGreaterThan(0);
      expect(question.baselines.memoryBriefFull.evidenceCoverage).toBe(1);
      expect(question.baselines.memoryBriefFull.tokens).toBeGreaterThan(0);
      expect(question.baselines.memoryKernel.evidenceCoverage).toBe(1);
      expect(question.baselines.memoryKernel.tokens).toBeGreaterThan(0);
      expect(question.baselines.memoryKernel.tokens).toBeLessThanOrEqual(2000);
    }

    const smallKernel = retrieval.evaluateDataset({
      dataset,
      service,
      k: 2,
      kernelBudget: 50,
    });
    expect(smallKernel.results.k).toBe(2);
    expect(
      smallKernel.results.aggregate.baselines.memoryKernel.budgetTokens
    ).toBe(50);
    expect(
      smallKernel.results.aggregate.baselines.memoryKernel.tokens.value
    ).toBeLessThanOrEqual(50);
  });

  it("computes recall@k, MRR, precision@k and percentiles deterministically", () => {
    const hitSecond = retrieval.computeRetrievalMetrics({
      retrievedSessionIds: ["x", "a", "y"],
      answerSessionIds: ["a", "b"],
      k: 3,
    });
    expect(hitSecond.recallAtK).toBe(1);
    expect(hitSecond.mrr).toBe(0.5);
    expect(hitSecond.precisionAtK).toBeCloseTo(1 / 3, 6);
    expect(hitSecond.evidenceCoverageAtK).toBe(0.5);
    expect(hitSecond.firstEvidenceRank).toBe(2);

    const missedTop1 = retrieval.computeRetrievalMetrics({
      retrievedSessionIds: ["x", "a"],
      answerSessionIds: ["a"],
      k: 1,
    });
    expect(missedTop1.recallAtK).toBe(0);
    expect(missedTop1.mrr).toBe(0);
    expect(missedTop1.precisionAtK).toBe(0);

    expect(retrieval.nearestRankPercentile([10, 20, 30, 40], 0.5)).toBe(20);
    expect(retrieval.nearestRankPercentile([10, 20, 30, 40], 0.95)).toBe(40);
    expect(retrieval.estimateTokens("abcd")).toBe(1);
    expect(retrieval.estimateTokens("abcde")).toBe(2);
    expect(retrieval.estimateTokens("é")).toBe(1);
  });

  it("runs the CLI fully offline, writes results and timing separately, and is deterministic", () => {
    const outDir = path.join(tempDir, "out");
    const secondOutDir = path.join(tempDir, "out2");
    const home = path.join(tempDir, "cli-home");
    const project = path.join(tempDir, "cli-project");
    vi.spyOn(console, "log").mockImplementation(() => {});

    const code = retrieval.runCli(
      [
        "all",
        "--dataset",
        FIXTURE,
        "--home",
        home,
        "--project",
        project,
        "--out",
        outDir,
        "--k",
        "5",
        "--kernel-budget",
        "2000",
      ],
      muninn
    );
    expect(code).toBe(0);

    const resultsPath = path.join(outDir, "results.json");
    const timingsPath = path.join(outDir, "timings.json");
    const markdownPath = path.join(outDir, "results.md");
    const ingestPath = path.join(outDir, "ingest.json");
    for (const file of [resultsPath, timingsPath, markdownPath, ingestPath]) {
      expect(fs.existsSync(file)).toBe(true);
    }

    const resultsText = fs.readFileSync(resultsPath, "utf8");
    const results = JSON.parse(resultsText);
    expect(results.dataset.name).toBe("mini-longmemeval.json");
    expect(results.k).toBe(5);
    expect(results.rankingModel).toBe(retrieval.RANKING_MODEL_ID);
    expect(results.aggregate.recallAtK).toBe(1);
    expect(results.perQuestion).toHaveLength(3);
    expect(resultsText).not.toMatch(
      /"(createdAt|startedAt|finishedAt|timestamp|latencyMs|durationMs)"/
    );

    const timings = JSON.parse(fs.readFileSync(timingsPath, "utf8"));
    expect(timings.query.count).toBe(3);
    expect(typeof timings.query.p50Ms).toBe("number");
    expect(typeof timings.query.p95Ms).toBe("number");
    expect(timings.ingest.ingested).toBe(5);

    const markdown = fs.readFileSync(markdownPath, "utf8");
    expect(markdown).toContain("## Aggregate metrics");
    expect(markdown).toContain("## Aggregate context baselines");
    expect(markdown).toContain("Recall@5");
    expect(markdown).toContain("Full haystack dump");
    expect(markdown).toContain("`memory brief` full");
    expect(markdown).toContain("`memory kernel`");
    expect(markdown).toContain("mini-color");

    const code2 = retrieval.runCli(
      [
        "eval",
        "--dataset",
        FIXTURE,
        "--home",
        home,
        "--project",
        project,
        "--out",
        secondOutDir,
        "--k",
        "5",
        "--kernel-budget",
        "2000",
      ],
      muninn
    );
    expect(code2).toBe(0);
    expect(fs.readFileSync(secondOutDir + "/results.json", "utf8")).toBe(
      resultsText
    );
  });

  it("rejects invalid k and missing --out with usage exit code 2", () => {
    const errors: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errors.push(args.map(String).join(" "));
    });
    expect(
      retrieval.runCli(
        ["eval", "--dataset", FIXTURE, "--out", tempDir, "--k", "0"],
        muninn
      )
    ).toBe(2);
    expect(
      retrieval.runCli(["eval", "--dataset", FIXTURE, "--k", "5"], muninn)
    ).toBe(2);
    expect(
      retrieval.runCli(
        ["eval", "--dataset", FIXTURE, "--out", tempDir, "--k", "21"],
        muninn
      )
    ).toBe(2);
    expect(errors.join("\n")).toMatch(/--k must be an integer between 1 and 20/);
    expect(errors.join("\n")).toMatch(/--out <dir> is required/);
  });
});

describe("note category and schema v8 migration", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "muninn-note-test-"))
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = 0;
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("saves and searches category note on a fresh database", () => {
    const { service } = createIsolatedService(tempDir);
    try {
      const saved = service.saveObservation({
        category: "note",
        title: "Raw session note",
        content: "The secret retrieval word is pelican.",
        topicKey: "longmemeval.fresh-1",
        scope: "project",
      });
      expect(saved.category).toBe("note");
      expect(saved.topic_key).toBe("longmemeval.fresh-1");
      const hits = service.search({ query: "pelican", limit: 5 });
      expect(hits.map((hit) => hit.id)).toContain(saved.id);
    } finally {
      service.close(true);
    }
  });

  it("migrates a v7 observations table preserving rows, links, indexes, triggers and FTS", () => {
    const dbPath = path.join(tempDir, "legacy-v7.db");
    const modernSchema = fs.readFileSync(
      path.join(REPO_ROOT, "src", "db", "schema.sql"),
      "utf8"
    );
    const oldSchema = modernSchema
      .replace(
        "('decision', 'convention', 'discovery', 'bugfix', 'architecture', 'note')",
        "('decision', 'convention', 'discovery', 'bugfix', 'architecture')"
      )
      .replace("-- Version 9 (user_version = 9)", "-- Version 7 (user_version = 7)");
    expect(oldSchema).not.toContain("'note'");

    const legacy = new Database(dbPath);
    try {
      legacy.exec(oldSchema);
      legacy.pragma("foreign_keys = ON");
      legacy
        .prepare(
          "INSERT INTO projects (id, uid, name, root_path) VALUES (?, ?, ?, ?)"
        )
        .run("p1", "p-legacy", "legacy", "/tmp/legacy-project");
      legacy
        .prepare(
          "INSERT INTO entities (id, project_id, entity_type, identifier, file_path) VALUES (?, ?, ?, ?, ?)"
        )
        .run("e1", "p1", "module", "legacyMod", "src/legacy.ts");
      legacy
        .prepare(
          "INSERT INTO observations (id, project_id, category, title, content, topic_key) VALUES (?, ?, ?, ?, ?, ?)"
        )
        .run(
          "obs-legacy",
          "p1",
          "decision",
          "Legacy decision",
          "Original searchable xylophone content.",
          "legacy.key"
        );
      legacy
        .prepare(
          "INSERT INTO observation_entities (observation_id, entity_id) VALUES (?, ?)"
        )
        .run("obs-legacy", "e1");
      legacy.pragma("user_version = 7");
    } finally {
      legacy.close();
    }

    const db = getDatabase(dbPath);
    try {
      expect(SCHEMA_VERSION).toBe(9);
      expect(db.pragma("user_version", { simple: true })).toBe(SCHEMA_VERSION);

      const row = db
        .prepare<[string], { title: string; content: string; category: string }>(
          "SELECT title, content, category FROM observations WHERE id = ?"
        )
        .get("obs-legacy");
      expect(row).toEqual({
        title: "Legacy decision",
        content: "Original searchable xylophone content.",
        category: "decision",
      });

      const link = db
        .prepare<[string], { n: number }>(
          "SELECT COUNT(*) AS n FROM observation_entities WHERE observation_id = ?"
        )
        .get("obs-legacy");
      expect(link?.n).toBe(1);

      const ftsHit = db
        .prepare<[string], { rowid: number }>(
          "SELECT rowid FROM observations_fts WHERE observations_fts MATCH ?"
        )
        .all("xylophone");
      expect(ftsHit).toHaveLength(1);

      db.prepare(
        "INSERT INTO observations (id, project_id, category, title, content) VALUES (?, ?, ?, ?, ?)"
      ).run("obs-note", "p1", "note", "Note after migration", "New note body");

      db.prepare("UPDATE observations SET content = ? WHERE id = ?").run(
        "Updated xylophone content.",
        "obs-legacy"
      );
      const updatedHit = db
        .prepare<[string], { rowid: number }>(
          "SELECT rowid FROM observations_fts WHERE observations_fts MATCH ?"
        )
        .all("xylophone");
      expect(updatedHit).toHaveLength(1);
    } finally {
      db.close();
    }

    const reopened = getDatabase(dbPath);
    try {
      expect(reopened.pragma("user_version", { simple: true })).toBe(
        SCHEMA_VERSION
      );
      const link = reopened
        .prepare<[string], { n: number }>(
          "SELECT COUNT(*) AS n FROM observation_entities WHERE observation_id = ?"
        )
        .get("obs-legacy");
      expect(link?.n).toBe(1);
      const note = reopened
        .prepare<[string], { category: string }>(
          "SELECT category FROM observations WHERE id = ?"
        )
        .get("obs-note");
      expect(note?.category).toBe("note");
    } finally {
      reopened.close();
    }
  });
});
