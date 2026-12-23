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

  it("evaluates pooled mode with honest N/A baselines and streamed brief tokens", () => {
    const { service } = makeService();
    const dataset = retrieval.loadDataset(FIXTURE);
    retrieval.ingestDataset(dataset, service);

    const fullBrief = service.getSessionBrief({
      budgetChars: "all",
      detail: "full",
    });
    const fullBriefTokens = Math.ceil(
      Buffer.byteLength(fullBrief.markdown, "utf8") / 4
    );
    const getBriefSpy = vi.spyOn(service, "getSessionBrief");

    const { results, timing } = retrieval.evaluatePooledDataset({
      dataset,
      service,
      k: 5,
      kernelBudget: 2000,
    });

    expect(results.schema).toBe(retrieval.RESULTS_SCHEMA);
    expect(results.mode).toBe("pooled");
    expect(results.dataset.name).toBe("mini-longmemeval.json");
    expect(results.dataset.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(results.dataset.sessionCount).toBe(5);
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

    expect(
      results.aggregate.baselines.fullHaystackDump.evidenceCoverageMean
    ).toBeNull();
    expect(
      results.aggregate.baselines.fullHaystackDump.evidenceHitRate
    ).toBeNull();
    expect(
      results.aggregate.baselines.memoryBriefFull.evidenceCoverageMean
    ).toBeNull();
    expect(
      results.aggregate.baselines.memoryBriefFull.evidenceHitRate
    ).toBeNull();
    expect(
      results.aggregate.baselines.memoryBriefFull.tokens.value
    ).toBe(fullBriefTokens);
    expect(
      results.aggregate.baselines.memoryKernel.available
    ).toBe(true);
    expect(
      results.aggregate.baselines.memoryKernel.evidenceCoverageMean
    ).toBe(1);
    expect(
      results.aggregate.baselines.memoryKernel.tokens.value
    ).toBeLessThanOrEqual(2000);
    // The pooled evaluation streams the brief token estimate and lets the
    // kernel build the brief at most once internally; never twice.
    expect(getBriefSpy).toHaveBeenCalledTimes(1);

    for (const question of results.perQuestion) {
      expect(question.protocol).toBe("pooled");
      expect(question.metrics.recallAtK).toBe(1);
      expect(question.metrics.mrr).toBe(1);
      expect(question.metrics.firstEvidenceRank).toBe(1);
      expect(question.metrics.precisionAtK).toBeCloseTo(0.2, 6);
      expect(question.metrics.injectedTokens).toBeGreaterThan(0);

      const searchResults = service.search({
        query: question.question,
        limit: 5,
      });
      const expectedContext = retrieval.formatSearchContext(searchResults);
      expect(question.metrics.injectedTokens).toBe(
        Math.ceil(Buffer.byteLength(expectedContext, "utf8") / 4)
      );

      expect(question.baselines.fullHaystackDump.tokens).toBeGreaterThan(0);
      expect(question.baselines.fullHaystackDump.evidenceCoverage).toBeNull();
      expect(question.baselines.fullHaystackDump.evidenceHit).toBeNull();
      expect(question.baselines.memoryBriefFull.tokens).toBe(fullBriefTokens);
      expect(question.baselines.memoryBriefFull.evidenceCoverage).toBeNull();
      expect(question.baselines.memoryBriefFull.evidenceHit).toBeNull();
      expect(question.baselines.memoryKernel.available).toBe(true);
      expect(question.baselines.memoryKernel.evidenceCoverage).toBe(1);
      expect(question.baselines.memoryKernel.tokens).toBeLessThanOrEqual(2000);
    }

    const smallKernel = retrieval.evaluatePooledDataset({
      dataset,
      service,
      k: 2,
      kernelBudget: 50,
    });
    expect(smallKernel.results.k).toBe(2);
    expect(
      smallKernel.results.aggregate.baselines.memoryKernel.budgetTokens
    ).toBe(50);
    const smallKernelBaseline =
      smallKernel.results.aggregate.baselines.memoryKernel;
    if (smallKernelBaseline.available) {
      expect(smallKernelBaseline.tokens.value).toBeLessThanOrEqual(50);
    } else {
      expect(smallKernelBaseline.tokens).toBeNull();
      expect(smallKernelBaseline.evidenceCoverageMean).toBeNull();
      expect(smallKernelBaseline.reason).toBeTruthy();
    }
  });

  it("evaluates per-question mode with isolated haystacks, real dump tokens, per-question kernel and cleanup", () => {
    const dataset = retrieval.loadDataset(FIXTURE);
    const home = path.join(tempDir, "perq-home");
    const projectBase = path.join(tempDir, "perq-projects");
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(projectBase, { recursive: true });
    const env = { ...process.env, MUNINN_HOME: home };
    delete env.MUNINN_LEGACY_STORAGE;

    const keptBase = path.join(projectBase, "kept");
    const { results, timing } = retrieval.evaluatePerQuestionDataset({
      dataset,
      api: muninn,
      env,
      projectBase: keptBase,
      k: 5,
      kernelBudget: 2000,
      keepProject: true,
    });

    expect(results.schema).toBe(retrieval.RESULTS_SCHEMA);
    expect(results.mode).toBe("per-question");
    expect(results.dataset.perQuestionSessionCount).toBe(13);
    expect(results.dataset.questionCount).toBe(3);
    expect(results.aggregate.questions).toBe(3);
    expect(results.aggregate.recallAtK).toBe(1);
    expect(results.aggregate.mrr).toBe(1);
    expect(results.aggregate.precisionAtK).toBeCloseTo(0.2, 6);
    expect(
      results.aggregate.baselines.fullHaystackDump.evidenceCoverageMean
    ).toBeNull();
    expect(
      results.aggregate.baselines.memoryBriefFull.evidenceCoverageMean
    ).toBeNull();
    expect(results.aggregate.baselines.memoryKernel.available).toBe(true);
    expect(results.aggregate.baselines.memoryKernel.evidenceCoverageMean).toBe(1);
    expect(timing.ingest.questions).toBe(3);
    expect(timing.ingest.sessions).toBe(13);
    expect(timing.ingest.ingested).toBe(13);
    expect(timing.ingest.p50Ms).toBeGreaterThanOrEqual(0);
    expect(timing.ingest.p95Ms).toBeGreaterThanOrEqual(timing.ingest.p50Ms);

    dataset.questions.forEach((question, index) => {
      const questionResult = results.perQuestion[index];
      expect(questionResult.questionId).toBe(question.id);
      expect(questionResult.protocol).toBe("per-question");
      expect(questionResult.metrics.recallAtK).toBe(1);
      expect(questionResult.metrics.mrr).toBe(1);
      expect(questionResult.metrics.precisionAtK).toBeCloseTo(0.2, 6);

      const expectedDump = retrieval.estimateJoinedTokens(
        question.haystackSessionIds.map(
          (sessionId) => dataset.sessionsById.get(sessionId)?.text ?? ""
        )
      );
      expect(questionResult.baselines.fullHaystackDump.tokens).toBe(
        expectedDump.tokens
      );
      expect(questionResult.baselines.fullHaystackDump.evidenceCoverage).toBeNull();
      expect(questionResult.baselines.fullHaystackDump.evidenceHit).toBeNull();
      expect(questionResult.baselines.memoryBriefFull.tokens).toBeGreaterThan(0);
      expect(questionResult.baselines.memoryBriefFull.evidenceCoverage).toBeNull();
      expect(questionResult.baselines.memoryKernel.available).toBe(true);
      expect(questionResult.baselines.memoryKernel.tokens).toBeLessThanOrEqual(2000);
      expect(questionResult.baselines.memoryKernel.evidenceCoverage).toBe(1);

      const folder = `q-${String(index + 1).padStart(4, "0")}`;
      const projectRoot = path.join(keptBase, "questions", folder);
      expect(fs.existsSync(projectRoot)).toBe(true);
      const projectService = new MemoryService({ projectRoot, env });
      services.push(projectService);
      const rows = projectService.listObservations({
        category: "note",
        scope: "project",
        limit: 50,
      });
      const expectedKeys = question.haystackSessionIds
        .map((sessionId) => `longmemeval.${sessionId}`)
        .sort();
      expect(rows.map((row) => row.topic_key).sort()).toEqual(expectedKeys);

      const actualBrief = projectService.getSessionBrief({
        budgetChars: "all",
        detail: "full",
      });
      expect(
        Math.ceil(Buffer.byteLength(actualBrief.markdown, "utf8") / 4)
      ).toBe(questionResult.baselines.memoryBriefFull.tokens);
    });

    const cleanHome = path.join(tempDir, "perq-clean-home");
    const cleanBase = path.join(tempDir, "perq-clean-projects");
    fs.mkdirSync(cleanHome, { recursive: true });
    fs.mkdirSync(cleanBase, { recursive: true });
    const cleanEnv = { ...process.env, MUNINN_HOME: cleanHome };
    delete cleanEnv.MUNINN_LEGACY_STORAGE;
    retrieval.evaluatePerQuestionDataset({
      dataset,
      api: muninn,
      env: cleanEnv,
      projectBase: cleanBase,
      k: 2,
      kernelBudget: 2000,
    });
    expect(fs.readdirSync(path.join(cleanBase, "questions"))).toEqual([]);
    const cleanProjects = path.join(cleanHome, "projects");
    expect(
      fs.existsSync(cleanProjects) ? fs.readdirSync(cleanProjects) : []
    ).toEqual([]);
  });

  it("computes recall@k, MRR, precision@k, tokens and percentiles deterministically", () => {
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

  it("runs the CLI fully offline in per-question and pooled modes, writes results/timing separately, and is deterministic", () => {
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
    expect(results.mode).toBe("per-question");
    expect(results.dataset.name).toBe("mini-longmemeval.json");
    expect(results.k).toBe(5);
    expect(results.rankingModel).toBe(retrieval.RANKING_MODEL_ID);
    expect(results.aggregate.recallAtK).toBe(1);
    expect(results.perQuestion).toHaveLength(3);
    expect(resultsText).not.toMatch(
      /"(createdAt|startedAt|finishedAt|timestamp|latencyMs|durationMs)"/
    );

    const timings = JSON.parse(fs.readFileSync(timingsPath, "utf8"));
    expect(timings.mode).toBe("per-question");
    expect(timings.query.count).toBe(3);
    expect(typeof timings.query.p50Ms).toBe("number");
    expect(typeof timings.query.p95Ms).toBe("number");
    expect(timings.ingest.questions).toBe(3);
    expect(timings.ingest.ingested).toBe(13);
    expect(typeof timings.ingest.p50Ms).toBe("number");
    expect(typeof timings.ingest.p95Ms).toBe("number");

    const ingest = JSON.parse(fs.readFileSync(ingestPath, "utf8"));
    expect(ingest.mode).toBe("per-question");
    expect(ingest.questions).toBe(3);
    expect(ingest.ingested).toBe(13);
    expect(fs.readdirSync(path.join(project, "questions"))).toEqual([]);
    const projectStorage = path.join(home, "projects");
    expect(
      fs.existsSync(projectStorage) ? fs.readdirSync(projectStorage) : []
    ).toEqual([]);

    const markdown = fs.readFileSync(markdownPath, "utf8");
    expect(markdown).toContain("`per-question`");
    expect(markdown).toContain("## Aggregate metrics");
    expect(markdown).toContain("## Aggregate context baselines");
    expect(markdown).toContain("Recall@5");
    expect(markdown).toContain("Full haystack dump");
    expect(markdown).toContain("`memory brief` full");
    expect(markdown).toContain("`memory kernel`");
    expect(markdown).toContain("N/A");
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

    const pooledOut = path.join(tempDir, "pooled-out");
    const pooledHome = path.join(tempDir, "pooled-home");
    const pooledProject = path.join(tempDir, "pooled-project");
    const pooledCode = retrieval.runCli(
      [
        "all",
        "--dataset",
        FIXTURE,
        "--home",
        pooledHome,
        "--project",
        pooledProject,
        "--out",
        pooledOut,
        "--k",
        "5",
        "--kernel-budget",
        "2000",
        "--pooled",
      ],
      muninn
    );
    expect(pooledCode).toBe(0);
    const pooledResultsText = fs.readFileSync(
      path.join(pooledOut, "results.json"),
      "utf8"
    );
    const pooledResults = JSON.parse(pooledResultsText);
    expect(pooledResults.mode).toBe("pooled");
    expect(pooledResults.aggregate.recallAtK).toBe(1);
    expect(
      pooledResults.aggregate.baselines.fullHaystackDump.evidenceCoverageMean
    ).toBeNull();
    expect(
      pooledResults.aggregate.baselines.memoryBriefFull.evidenceCoverageMean
    ).toBeNull();
    expect(pooledResults.aggregate.baselines.memoryKernel.available).toBe(true);
    const pooledTimings = JSON.parse(
      fs.readFileSync(path.join(pooledOut, "timings.json"), "utf8")
    );
    expect(pooledTimings.mode).toBe("pooled");
    expect(pooledTimings.ingest.ingested).toBe(5);
    expect(
      JSON.parse(fs.readFileSync(path.join(pooledOut, "ingest.json"), "utf8"))
        .mode
    ).toBe("pooled");
    const pooledMarkdown = fs.readFileSync(
      path.join(pooledOut, "results.md"),
      "utf8"
    );
    expect(pooledMarkdown).toContain("`pooled`");
    expect(pooledMarkdown).toContain("N/A");

    const pooledSecondOut = path.join(tempDir, "pooled-out2");
    const pooledCode2 = retrieval.runCli(
      [
        "eval",
        "--dataset",
        FIXTURE,
        "--home",
        pooledHome,
        "--project",
        pooledProject,
        "--out",
        pooledSecondOut,
        "--k",
        "5",
        "--kernel-budget",
        "2000",
        "--pooled",
      ],
      muninn
    );
    expect(pooledCode2).toBe(0);
    expect(
      fs.readFileSync(pooledSecondOut + "/results.json", "utf8")
    ).toBe(pooledResultsText);
  });

  it("supports --keep-project and parses protocol flags", () => {
    const parsedDefault = retrieval.parseCliArgs([
      "all",
      "--dataset",
      FIXTURE,
      "--out",
      tempDir,
    ]);
    expect(parsedDefault.mode).toBe("per-question");
    expect(parsedDefault.keepProject).toBe(false);
    const parsedPooled = retrieval.parseCliArgs([
      "all",
      "--dataset",
      FIXTURE,
      "--out",
      tempDir,
      "--pooled",
      "--keep-project",
    ]);
    expect(parsedPooled.mode).toBe("pooled");
    expect(parsedPooled.keepProject).toBe(true);
    expect(() =>
      retrieval.parseCliArgs(["all", "--dataset", FIXTURE, "--out", tempDir, "--pooled=1"])
    ).toThrow(/--pooled does not take a value/);

    const keepHome = path.join(tempDir, "keep-home");
    const keepProject = path.join(tempDir, "keep-project");
    const keepOut = path.join(tempDir, "keep-out");
    vi.spyOn(console, "log").mockImplementation(() => {});
    const code = retrieval.runCli(
      [
        "all",
        "--dataset",
        FIXTURE,
        "--home",
        keepHome,
        "--project",
        keepProject,
        "--out",
        keepOut,
        "--keep-project",
      ],
      muninn
    );
    expect(code).toBe(0);
    expect(
      fs
        .readdirSync(path.join(keepProject, "questions"))
        .sort()
    ).toEqual(["q-0001", "q-0002", "q-0003"]);
    expect(
      fs.readdirSync(path.join(keepHome, "projects")).length
    ).toBe(3);
  });

  it("supports --max-tokens, reports answer presence and keeps injected tokens within budget", () => {
    const parsed = retrieval.parseCliArgs([
      "eval",
      "--dataset",
      FIXTURE,
      "--out",
      tempDir,
      "--max-tokens",
      "30",
    ]);
    expect(parsed.maxTokens).toBe(30);
    expect(() =>
      retrieval.parseCliArgs([
        "eval",
        "--dataset",
        FIXTURE,
        "--out",
        tempDir,
        "--max-tokens",
        "0",
      ])
    ).toThrow(/--max-tokens must be a positive integer/);
    expect(() =>
      retrieval.parseCliArgs([
        "eval",
        "--dataset",
        FIXTURE,
        "--out",
        tempDir,
        "--max-tokens",
        "abc",
      ])
    ).toThrow(/--max-tokens must be a positive integer/);

    expect(
      retrieval.computeAnswerPresence(
        "My favorite color is cerulean blue.",
        "cerulean blue"
      )
    ).toEqual({
      answerStringPresent: 1,
      answerTermPresent: 1,
      answerTermCoverage: 1,
    });
    expect(
      retrieval.computeAnswerPresence("nothing relevant here", "cerulean blue")
    ).toEqual({
      answerStringPresent: 0,
      answerTermPresent: 0,
      answerTermCoverage: 0,
    });
    expect(
      retrieval.computeAnswerPresence("only blue mentioned", "cerulean blue")
    ).toEqual({
      answerStringPresent: 0,
      answerTermPresent: 1,
      answerTermCoverage: 0.5,
    });

    vi.spyOn(console, "log").mockImplementation(() => {});
    const outDir = path.join(tempDir, "budget-out");
    const home = path.join(tempDir, "budget-home");
    const project = path.join(tempDir, "budget-project");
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
        "--max-tokens",
        "30",
      ],
      muninn
    );
    expect(code).toBe(0);
    const results = JSON.parse(
      fs.readFileSync(path.join(outDir, "results.json"), "utf8")
    );
    expect(results.maxTokens).toBe(30);
    expect(results.aggregate.recallAtK).toBe(1);
    expect(results.aggregate.mrr).toBe(1);
    expect(results.aggregate.answerStringPresence).toBe(1);
    expect(results.aggregate.answerTermPresence).toBe(1);
    expect(results.aggregate.answerTermCoverage).toBe(1);
    expect(results.aggregate.injectedTokens.max).toBeLessThanOrEqual(30);
    expect(results.aggregate.ranking.recallAtK).toBe(1);
    expect(results.aggregate.ranking.injectedTokens.mean).toBeGreaterThan(0);
    expect(results.aggregate.ranking.returnedResults.max).toBe(5);
    for (const question of results.perQuestion) {
      expect(question.metrics.injectedTokens).toBeLessThanOrEqual(30);
      expect(question.metrics.answerStringPresent).toBe(1);
      expect(question.metrics.answerTermPresent).toBe(1);
      expect(question.metrics.answerTermCoverage).toBe(1);
      expect(question.metrics.returnedResults).toBe(1);
      expect(question.ranking.metrics.returnedResults).toBeGreaterThan(1);
      expect(question.ranking.retrieved).toHaveLength(
        question.ranking.metrics.returnedResults
      );
      expect(question.ranking.metrics.recallAtK).toBe(1);
    }
    const markdown = fs.readFileSync(
      path.join(outDir, "results.md"),
      "utf8"
    );
    expect(markdown).toContain("Search evidence budget");
    expect(markdown).toContain("Answer string presence");
    expect(markdown).toContain("Answer term coverage");
    expect(markdown).toContain("Ranking vs budgeted evidence");
    expect(markdown).toContain("Ranking reference (maxTokens disabled)");
    expect(markdown).toContain("Budgeted evidence (maxTokens 30)");
  });

  it("distinguishes unbudgeted ranking recall@k from budgeted evidence coverage", () => {
    const dataset = retrieval.parseLongMemEval(
      [
        {
          question_id: "rank-vs-budget",
          question: "alpha",
          answer: "beta",
          haystack_session_ids: ["distractor", "answer-session"],
          haystack_sessions: [
            [{ role: "user", content: "alpha alpha alpha" }],
            [
              {
                role: "user",
                content:
                  "the alpha answer is beta and this is a longer session with extra context words",
              },
            ],
          ],
          answer_session_ids: ["answer-session"],
        },
      ],
      { name: "rank-vs-budget.json" }
    );
    const home = path.join(tempDir, "rank-home");
    const projectBase = path.join(tempDir, "rank-projects");
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(projectBase, { recursive: true });
    const env = { ...process.env, MUNINN_HOME: home };
    delete env.MUNINN_LEGACY_STORAGE;

    const { results } = retrieval.evaluatePerQuestionDataset({
      dataset,
      api: muninn,
      env,
      projectBase,
      k: 2,
      kernelBudget: 2000,
      maxTokens: 24,
    });

    expect(results.maxTokens).toBe(24);
    expect(results.aggregate.recallAtK).toBe(0);
    expect(results.aggregate.ranking.recallAtK).toBe(1);
    expect(results.aggregate.answerTermPresence).toBe(0);
    expect(results.aggregate.ranking.answerTermPresence).toBe(1);
    expect(results.aggregate.returnedResults.max).toBe(1);
    expect(results.aggregate.ranking.returnedResults.max).toBe(2);

    const question = results.perQuestion[0]!;
    expect(question.metrics.returnedResults).toBe(1);
    expect(question.metrics.injectedTokens).toBeLessThanOrEqual(24);
    expect(question.retrieved.map((entry) => entry.sessionId)).toEqual([
      "distractor",
    ]);
    expect(question.ranking.metrics.returnedResults).toBe(2);
    expect(question.ranking.metrics.recallAtK).toBe(1);
    expect(question.ranking.metrics.firstEvidenceRank).toBe(2);
    expect(question.ranking.retrieved.map((entry) => entry.sessionId)).toEqual([
      "distractor",
      "answer-session",
    ]);

    const markdown = retrieval.renderResultsMarkdown(results, {
      query: { p50Ms: 0, p95Ms: 0 },
    });
    expect(markdown).toContain("## Ranking vs budgeted evidence");
    expect(markdown).toContain("Ranking reference (maxTokens disabled)");
    expect(markdown).toContain("Budgeted evidence (maxTokens 24)");
    expect(markdown).toContain(
      `| Recall@2 | ${(1).toFixed(3)} | ${(0).toFixed(3)} |`
    );
  });

  it("keeps every ranked result when the budget is generous", () => {
    const dataset = retrieval.loadDataset(FIXTURE);
    const home = path.join(tempDir, "generous-home");
    const projectBase = path.join(tempDir, "generous-projects");
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(projectBase, { recursive: true });
    const env = { ...process.env, MUNINN_HOME: home };
    delete env.MUNINN_LEGACY_STORAGE;

    const { results } = retrieval.evaluatePerQuestionDataset({
      dataset,
      api: muninn,
      env,
      projectBase,
      k: 5,
      kernelBudget: 2000,
      maxTokens: 512,
    });

    expect(results.aggregate.recallAtK).toBe(1);
    expect(results.aggregate.ranking.recallAtK).toBe(1);
    expect(results.aggregate.injectedTokens.max).toBeLessThanOrEqual(512);
    expect(
      results.perQuestion.some((question) => question.metrics.returnedResults > 1)
    ).toBe(true);
    for (const question of results.perQuestion) {
      expect(question.metrics.returnedResults).toBe(
        question.ranking.metrics.returnedResults
      );
      expect(question.metrics.recallAtK).toBe(
        question.ranking.metrics.recallAtK
      );
      expect(question.metrics.injectedTokens).toBeLessThanOrEqual(512);
    }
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
    expect(
      retrieval.runCli(
        ["eval", "--dataset", FIXTURE, "--out", tempDir, "--max-tokens", "0"],
        muninn
      )
    ).toBe(2);
    expect(errors.join("\n")).toMatch(/--k must be an integer between 1 and 20/);
    expect(errors.join("\n")).toMatch(/--out <dir> is required/);
    expect(errors.join("\n")).toMatch(/--max-tokens must be a positive integer/);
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
