import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MemoryService } from "../src/service/memory-service.js";
import type { SearchResult } from "../src/service/memory-service.js";
import {
  SEARCH_TRUNCATION_MARKER,
  applySearchBudget,
  estimateSearchContextTokens,
} from "../src/service/search-budget.js";

const MARKER_SUFFIX = ` ${SEARCH_TRUNCATION_MARKER}`;

function makeResult(id: string, content: string, score = 1): SearchResult {
  return {
    id,
    content,
    score,
    topic_key: "k",
    title: "T",
    rank: 1,
  } as unknown as SearchResult;
}

function bodyOf(content: string): string {
  return content.endsWith(MARKER_SUFFIX)
    ? content.slice(0, -MARKER_SUFFIX.length)
    : content;
}

function markerCount(content: string): number {
  return content.split(SEARCH_TRUNCATION_MARKER).length - 1;
}

describe("multi-window budget packing", () => {
  const sentences = [
    "Opening filler sentence with routine details.",
    "First queryterm evidence sentence sits here.",
    "Filler sentence two adds unrelated context.",
    "Filler sentence three adds unrelated context.",
    "Filler sentence four adds unrelated context.",
    "Filler sentence five adds unrelated context.",
    "Second queryterm evidence sentence sits here.",
    "Closing filler sentence with routine details.",
  ];
  const multiContent = sentences.join(" ");

  it("joins disjoint windows with ' … ' in original order", () => {
    const budget = applySearchBudget([makeResult("multi", multiContent)], {
      query: "queryterm",
      maxTokens: 64,
    });

    expect(budget.results).toHaveLength(1);
    const result = budget.results[0]!;
    expect(result.truncated).toBe(true);
    const content = result.content;
    expect(content).toContain("First queryterm evidence sentence sits here.");
    expect(content).toContain("Second queryterm evidence sentence sits here.");
    expect(content).toContain(" … ");
    expect(content.indexOf("First queryterm")).toBeLessThan(
      content.indexOf("Second queryterm")
    );
    expect(content.split("First queryterm").length - 1).toBe(1);
    expect(content.split("Second queryterm").length - 1).toBe(1);
    const windows = content.split(" … ");
    expect(windows.length).toBeGreaterThanOrEqual(2);
    expect(markerCount(content)).toBe(1);
  });

  it("respects maxTokens and keeps a single trailing truncation marker", () => {
    for (const maxTokens of [32, 48, 64, 96]) {
      const budget = applySearchBudget(
        [makeResult("budget", multiContent, 2), makeResult("second", multiContent, 1)],
        { query: "queryterm", maxTokens, k: 2 }
      );
      expect(budget.usedTokens).toBeLessThanOrEqual(maxTokens);
      expect(estimateSearchContextTokens(budget.results)).toBeLessThanOrEqual(
        maxTokens
      );
      const sumTokens = budget.results.reduce(
        (total, result) => total + Math.ceil(result.content.length / 4),
        0
      );
      expect(sumTokens).toBeLessThanOrEqual(maxTokens);
      for (const result of budget.results) {
        expect(result.content.trim().length).toBeGreaterThan(0);
        expect(markerCount(result.content)).toBeLessThanOrEqual(1);
        if (result.truncated) {
          expect(result.content).toContain(SEARCH_TRUNCATION_MARKER);
        }
      }
    }
  });

  it("enforces the 24-character partial minimum without breaking URLs or emails", () => {
    const content =
      "Please contact john.doe@example.com about the verified documentation at https://example.com/very/long/path/that/will/not/fit and continue with outage details.";
    for (const maxTokens of [24, 32]) {
      const budget = applySearchBudget([makeResult("partial", content)], {
        query: "outage",
        maxTokens,
      });
      for (const result of budget.results) {
        const body = bodyOf(result.content);
        const startsEllipsis = body.startsWith("… ");
        const endsEllipsis = body.endsWith(" …");
        let core = startsEllipsis ? body.slice(2) : body;
        if (endsEllipsis) core = core.slice(0, -2);
        expect(core.length).toBeGreaterThanOrEqual(24);
        expect(content).toContain(core);
        const startIndex = content.indexOf(core);
        const endIndex = startIndex + core.length;
        expect(startIndex).toBeGreaterThanOrEqual(0);
        if (startsEllipsis) {
          expect(startIndex).toBeGreaterThan(0);
          expect(/\s/.test(content[startIndex - 1] ?? "")).toBe(true);
        }
        if (endsEllipsis) {
          expect(endIndex).toBeLessThan(content.length);
          expect(/\s/.test(content[endIndex] ?? "")).toBe(true);
        }
        if (core.includes("john.doe")) {
          expect(core).toContain("john.doe@example.com");
        }
        if (core.includes("https://")) {
          expect(core).toContain(
            "https://example.com/very/long/path/that/will/not/fit"
          );
        }
        expect(markerCount(result.content)).toBe(1);
      }
    }
  });

  it("keeps the propagated assistant role prefix on continuation text", () => {
    const filler = "Neutral filler sentence without matches. ".repeat(5).trim();
    const content = `assistant: First sentence.\n\nContinuation mentions roleblankterm here. ${filler}`;

    const budget = applySearchBudget([makeResult("role", content)], {
      query: "roleblankterm",
      maxTokens: 32,
    });

    expect(budget.results).toHaveLength(1);
    expect(budget.results[0]!.content).toContain(
      "assistant: Continuation mentions roleblankterm here."
    );
  });

  it("does not let rare-heavy non-query units outrank query-matched units", () => {
    const querySentence =
      "This particular notification identifies the kestrel event for the operator.";
    const rareHeavy = "Quasar xylophone zephyr narwhal pangolin.";
    const content = `${querySentence} ${rareHeavy}`;

    const budget = applySearchBudget([makeResult("rare-guard", content)], {
      query: "kestrel",
      maxTokens: 24,
    });

    expect(budget.results).toHaveLength(1);
    expect(budget.results[0]!.content).toContain("kestrel");
    expect(budget.results[0]!.content).not.toContain("Quasar");
  });

  it("never seeds a window with a non-query sentence when query-matched units exist", () => {
    const fixtureB = [
      "user: How does the kestrel failover work?",
      "",
      "assistant: The kestrel failover restarts the standby node and checks the kestrel dashboard. Then it confirms replication health before returning traffic.",
      "",
      "Checklist for kestrel:",
      "- verify the kestrel lock",
      "- restart the kestrel worker",
      "- confirm the kestrel metric",
      "",
      "```bash",
      "systemctl restart kestrel-service",
      "journalctl -u kestrel-service --since today",
      "```",
      "",
      "Contact ops@example.com about the kestrel incident at https://example.com/very/long/path/that/will/not/fit/kestrel/incident and continue with kestrel notes.",
    ].join("\n");
    const result = {
      ...makeResult("fixture-b", fixtureB),
      topic_key: "budget.search",
      title: "Chunked retrieval note",
    } as unknown as SearchResult;

    const tight = applySearchBudget([result], {
      query: "kestrel",
      maxTokens: 32,
    });
    expect(tight.usedTokens).toBeLessThanOrEqual(32);
    expect(tight.results.length).toBeGreaterThan(0);
    for (const entry of tight.results) {
      expect(entry.content).toContain("kestrel");
    }

    const full = applySearchBudget([result], {
      query: "kestrel",
      maxTokens: 1024,
    });
    expect(full.results).toHaveLength(1);
    expect(full.results[0]!.content).toBe(fixtureB);
    expect(full.results[0]!.truncated).toBe(false);
  });
});

describe("unbudgeted search byte identity", () => {
  let tempDir: string;
  let service: MemoryService;

  beforeEach(() => {
    tempDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "muninn-multi-window-"))
    );
    service = new MemoryService({
      dbPath: path.join(tempDir, "memory.db"),
      projectRoot: tempDir,
    });
  });

  afterEach(() => {
    try {
      service.close(true);
    } catch {
      // already closed
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("returns the original content unchanged without maxTokens", () => {
    const filler = "Unrelated filler sentence without the search token. ".repeat(
      20
    ).trim();
    const content = `${filler} The queryterm evidence is preserved byte for byte.`;
    service.saveObservation({
      category: "note",
      title: "Byte identity note",
      content,
      topicKey: "budget.multiwindow.identity",
    });

    const unbudgeted = service.search({ query: "queryterm", limit: 5 });
    expect(unbudgeted).toHaveLength(1);
    expect(unbudgeted[0]!.content).toBe(content);
    expect(unbudgeted[0]).not.toHaveProperty("truncated");

    const budgeted = service.search({
      query: "queryterm",
      limit: 5,
      maxTokens: 40,
    });
    expect(budgeted).toHaveLength(1);
    expect(budgeted[0]!.truncated).toBe(true);
    expect(budgeted[0]!.content).toContain("queryterm");
    expect(markerCount(budgeted[0]!.content)).toBe(1);
    expect(estimateSearchContextTokens(budgeted)).toBeLessThanOrEqual(40);
  });
});
