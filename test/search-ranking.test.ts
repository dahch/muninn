import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MemoryService } from "../src/service/memory-service.js";
import { handleMemoryCommand } from "../src/commands/memory.js";
import { parseArgs } from "../src/cli.js";
import {
  ENTITY_BOOST,
  RECENCY_MAX_BOOST,
  TOPIC_KEY_EXACT_BOOST,
  TOPIC_KEY_SEGMENT_BOOST,
  matchTopicKey,
  rankSearchCandidates,
} from "../src/service/search-ranking.js";

const NOW = Date.parse("2026-06-01T00:00:00Z");

describe("explainable search ranking", () => {
  let tempDir: string;
  let dbPath: string;
  let service: MemoryService;

  beforeEach(() => {
    tempDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "muninn-ranking-"))
    );
    dbPath = path.join(tempDir, "memory.db");
    service = new MemoryService({ dbPath, projectRoot: tempDir });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = 0;
    service.close(true);
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  function setTimes(id: string, created: string, updated: string): void {
    service.db
      .prepare(
        "UPDATE observations SET created_at = ?, updated_at = ? WHERE id = ?"
      )
      .run(created, updated, id);
  }

  it("boosts an exact topic key above a segment match and an unrelated key", () => {
    const exact = service.saveObservation({
      category: "decision",
      title: "Alpha note",
      content: "rankingterm appears here",
      topicKey: "rankingterm",
    });
    const segment = service.saveObservation({
      category: "decision",
      title: "Bravo note",
      content: "rankingterm appears here",
      topicKey: "area.rankingterm",
    });
    const plain = service.saveObservation({
      category: "decision",
      title: "Ch4rlie note",
      content: "rankingterm appears here",
    });
    for (const obs of [exact, segment, plain]) {
      setTimes(obs.id, "2026-05-01 00:00:00", "2026-05-01 00:00:00");
    }

    const results = service.search({
      query: "RANKINGTERM",
      now: NOW,
      explain: true,
    });
    expect(results.map((item) => item.id)).toEqual([
      exact.id,
      segment.id,
      plain.id,
    ]);
    expect(results[0].keyBoost).toBeCloseTo(TOPIC_KEY_EXACT_BOOST);
    expect(results[1].keyBoost).toBeCloseTo(TOPIC_KEY_SEGMENT_BOOST);
    expect(results[2].keyBoost).toBe(0);
    expect(results[0].score).toBeGreaterThan(results[1].score);
    expect(results[1].score).toBeGreaterThan(results[2].score);
  });

  it("classifies topic-key matching through exact, segment and query variants", () => {
    expect(matchTopicKey("STYLE.MODULES", "style.modules")).toEqual({
      boost: TOPIC_KEY_EXACT_BOOST,
      kind: "exact",
    });
    expect(matchTopicKey("modules", "style.modules").kind).toBe("segment");
    expect(matchTopicKey("style modules", "style.modules").kind).toBe("exact");
    expect(matchTopicKey("style-modules", "style.modules").kind).toBe("exact");
    expect(matchTopicKey("security", "auth-security").kind).toBe("segment");
    expect(matchTopicKey("styles", "style.modules").kind).toBe("none");
    expect(matchTopicKey("anything", null).kind).toBe("none");
  });

  it("favours a recent active entry with a fixed clock and honours the half-life", () => {
    const old = service.saveObservation({
      category: "discovery",
      title: "Alpha note",
      content: "recencyterm appears here",
    });
    const recent = service.saveObservation({
      category: "discovery",
      title: "Bravo note",
      content: "recencyterm appears here",
    });
    setTimes(old.id, "2025-01-01 00:00:00", "2025-01-01 00:00:00");
    setTimes(recent.id, "2026-05-01 00:00:00", "2026-05-01 00:00:00");

    const results = service.search({
      query: "recencyterm",
      now: NOW,
      explain: true,
    });
    expect(results.map((item) => item.id)).toEqual([recent.id, old.id]);
    const recentAgeDays = (NOW - Date.parse("2026-05-01T00:00:00Z")) / 86_400_000;
    expect(results[0].recencyFactor).toBeCloseTo(
      RECENCY_MAX_BOOST * 2 ** (-recentAgeDays / 90)
    );
    const oldAgeDays = (NOW - Date.parse("2025-01-01T00:00:00Z")) / 86_400_000;
    expect(results[1].recencyFactor).toBeCloseTo(
      RECENCY_MAX_BOOST * 2 ** (-oldAgeDays / 90)
    );
    expect(results[0].recencyFactor).toBeGreaterThan(results[1].recencyFactor);
    expect(results[0].score).toBeGreaterThan(results[1].score);

    const ninetyDays = service.saveObservation({
      category: "discovery",
      title: "Ch4rlie note",
      content: "halflefterm appears here",
    });
    setTimes(
      ninetyDays.id,
      "2026-03-03 00:00:00",
      "2026-03-03 00:00:00"
    );
    const defaultHalfLife = service.search({
      query: "halflefterm",
      now: NOW,
      explain: true,
    })[0];
    const shortHalfLife = service.search({
      query: "halflefterm",
      now: NOW,
      recencyHalfLifeDays: 30,
      explain: true,
    })[0];
    const ageDays = (NOW - Date.parse("2026-03-03T00:00:00Z")) / 86_400_000;
    expect(defaultHalfLife.recencyFactor).toBeCloseTo(
      RECENCY_MAX_BOOST * 2 ** (-ageDays / 90)
    );
    expect(shortHalfLife.recencyFactor).toBeCloseTo(
      RECENCY_MAX_BOOST * 2 ** (-ageDays / 30)
    );
    expect(shortHalfLife.recencyFactor).toBeLessThan(
      defaultHalfLife.recencyFactor
    );
  });

  it("breaks score ties deterministically by ascending id", () => {
    const ranked = rankSearchCandidates(
      [
        { id: "obs-b", rank: -1, updated_at: "2026-05-01 00:00:00" },
        { id: "obs-a", rank: -1, updated_at: "2026-05-01 00:00:00" },
        { id: "obs-c", rank: -1, updated_at: "2026-05-01 00:00:00" },
      ],
      { query: "nothing", nowMs: NOW, recencyHalfLifeDays: 90 }
    );
    expect(ranked.map((row) => row.id)).toEqual([
      "obs-a",
      "obs-b",
      "obs-c",
    ]);
    const first = service.search({ query: "tie", now: NOW });
    const second = service.search({ query: "tie", now: NOW });
    expect(second.map((item) => item.id)).toEqual(
      first.map((item) => item.id)
    );
  });

  it("exposes explain fields only when requested and adds score by default", () => {
    const obs = service.saveObservation({
      category: "decision",
      title: "Explain me",
      content: "explainterm body",
      topicKey: "explainterm",
      symbols: ["src/explain.ts"],
    });
    setTimes(obs.id, "2026-05-01 00:00:00", "2026-05-01 00:00:00");

    const plain = service.search({ query: "explainterm", now: NOW });
    expect(plain[0]).toHaveProperty("score");
    expect(plain[0]).not.toHaveProperty("bm25");
    expect(plain[0]).not.toHaveProperty("keyBoost");
    expect(plain[0]).not.toHaveProperty("recencyFactor");

    const explained = service.search({
      query: "explainterm",
      now: NOW,
      explain: true,
    });
    const item = explained[0];
    expect(item.bm25).toBeGreaterThanOrEqual(0);
    expect(item.bm25).toBeLessThanOrEqual(1);
    expect(item.keyBoost).toBeCloseTo(TOPIC_KEY_EXACT_BOOST);
    expect(item.recencyFactor).toBeGreaterThanOrEqual(0);
    expect(item.score).toBeCloseTo(
      (item.bm25 ?? 0) +
        (item.keyBoost ?? 0) +
        (item.recencyFactor ?? 0) +
        (item.entityBoost ?? 0)
    );
    if (item.entityBoost !== undefined) {
      expect(item.entityBoost).toBeCloseTo(ENTITY_BOOST);
    }
  });

  it("prints explain details in human output and equivalent fields in JSON", async () => {
    const obs = service.saveObservation({
      category: "decision",
      title: "CLI explain",
      content: "cliexplainterm body",
      topicKey: "cliexplainterm",
    });
    setTimes(obs.id, "2025-12-31 00:00:00", "2025-12-31 00:00:00");
    service.close(true);

    const logs: string[] = [];
    const errors: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    });
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errors.push(args.map(String).join(" "));
    });

    await handleMemoryCommand(
      "search",
      {
        "--db": dbPath,
        "--project": tempDir,
        "--explain": true,
        "--as-of": "2026-01-01T00:00:00Z",
        "--recency-half-life": "90",
      },
      ["cliexplainterm"]
    );
    const human = logs.join("\n");
    expect(human).toContain("bm25:");
    expect(human).toContain("keyBoost:");
    expect(human).toContain("recencyFactor:");
    expect(human).toContain("score:");

    logs.length = 0;
    await handleMemoryCommand(
      "search",
      {
        "--db": dbPath,
        "--project": tempDir,
        "--json": true,
        "--explain": true,
        "--as-of": "2026-01-01T00:00:00Z",
      },
      ["cliexplainterm"]
    );
    const parsed = JSON.parse(logs[logs.length - 1]!) as Array<
      Record<string, number | string>
    >;
    expect(parsed).toHaveLength(1);
    expect(parsed[0].asOf).toBe("2026-01-01T00:00:00Z");
    expect(typeof parsed[0].bm25).toBe("number");
    expect(typeof parsed[0].keyBoost).toBe("number");
    expect(typeof parsed[0].recencyFactor).toBe("number");
    expect(typeof parsed[0].score).toBe("number");
    expect(parsed[0].score as number).toBeCloseTo(
      (parsed[0].bm25 as number) +
        (parsed[0].keyBoost as number) +
        (parsed[0].recencyFactor as number)
    );
    expect(errors).toEqual([]);

    logs.length = 0;
    await handleMemoryCommand(
      "search",
      {
        "--db": dbPath,
        "--project": tempDir,
        "--json": true,
        "--as-of": "2026-01-01T00:00:00Z",
      },
      ["cliexplainterm"]
    );
    const plain = JSON.parse(logs[logs.length - 1]!) as Array<
      Record<string, unknown>
    >;
    expect(plain[0]).toHaveProperty("score");
    expect(plain[0]).not.toHaveProperty("bm25");
    expect(plain[0]).not.toHaveProperty("keyBoost");
    expect(plain[0]).not.toHaveProperty("recencyFactor");
  });

  it("keeps only active results by default and respects scope precedence", () => {
    const v1 = service.saveObservation({
      category: "decision",
      title: "Active check v1",
      content: "activecheckterm v1",
      topicKey: "active.check",
    });
    const v2 = service.saveObservation({
      category: "decision",
      title: "Active check v2",
      content: "activecheckterm v2",
      supersedes: "active.check",
    });
    expect(v1.id).not.toBe(v2.id);
    const defaultResults = service.search({ query: "activecheckterm", now: NOW });
    expect(defaultResults.map((item) => item.id)).toEqual([v2.id]);
    const allResults = service.search({
      query: "activecheckterm",
      now: NOW,
      includeSuperseded: true,
    });
    expect(allResults.map((item) => item.id).sort()).toEqual(
      [v1.id, v2.id].sort()
    );
  });

  it("parses --explain as a boolean flag so it does not swallow the query", () => {
    const parsed = parseArgs(["memory", "search", "--explain", "rankingterm"]);
    expect(parsed["--explain"]).toBe(true);
    expect(parsed._positionals).toEqual(["search", "rankingterm"]);
  });

  it("validates --recency-half-life and --as-of CLI inputs", async () => {
    const errors: string[] = [];
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errors.push(args.map(String).join(" "));
    });

    await handleMemoryCommand(
      "search",
      {
        "--db": dbPath,
        "--project": tempDir,
        "--recency-half-life": "0",
      },
      ["rankingterm"]
    );
    expect(process.exitCode).toBe(1);
    expect(errors.join("\n")).toContain("--recency-half-life");

    process.exitCode = 0;
    errors.length = 0;
    await handleMemoryCommand(
      "search",
      {
        "--db": dbPath,
        "--project": tempDir,
        "--as-of": "2026-02-30",
      },
      ["rankingterm"]
    );
    expect(process.exitCode).toBe(1);
    expect(errors.join("\n")).toMatch(/Invalid/);
  });
});
