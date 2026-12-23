import { describe, it, expect } from "vitest";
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

describe("sentence-level budget packing", () => {
  it("returns only a contiguous window around the matching sentence in a long paragraph", () => {
    const sentences = [
      "Opening filler sentence zero has no signal.",
      "Second filler sentence one has no signal.",
      "The unique queryterm answer sentence sits right here.",
      "Continuation sentence three adds background context.",
      "Continuation sentence four adds background context.",
      "Continuation sentence five adds background context.",
      "Continuation sentence six adds background context.",
      "Closing filler sentence seven has no signal.",
    ];
    const content = sentences.join(" ");
    const budget = applySearchBudget([makeResult("contiguous", content)], {
      query: "queryterm",
      maxTokens: 40,
    });

    expect(budget.results).toHaveLength(1);
    const result = budget.results[0]!;
    expect(result.truncated).toBe(true);
    expect(result.content).toContain(
      "The unique queryterm answer sentence sits right here."
    );
    expect(markerCount(result.content)).toBe(1);
    const body = bodyOf(result.content);
    expect(content).toContain(body);
    expect(body).toContain("queryterm");
  });

  it("does not split abbreviations, decimals, emails or domains", () => {
    const sentence =
      "Mr. Smith and Dr. Jones exchanged e.g. mail at john.doe@example.com about v3.14 and 3.14 remains on example.org.";
    const filler = Array.from(
      { length: 12 },
      (_, index) =>
        `Neutral filler sentence ${index} describes ordinary weather patterns.`
    ).join(" ");
    const content = `${sentence} ${filler}`;

    const budget = applySearchBudget([makeResult("abbreviations", content)], {
      query: "Smith",
      maxTokens: 120,
    });

    expect(budget.results).toHaveLength(1);
    const result = budget.results[0]!;
    expect(result.content).toContain(sentence);
    expect(result.content).toContain("john.doe@example.com");
    expect(result.content).toContain("3.14 remains");
    expect(markerCount(result.content)).toBe(1);
  });

  it("keeps the assistant role prefix when a window starts inside a message", () => {
    const transcript = [
      "user: The morning report was routine and quiet.",
      "assistant: First assistant sentence without the target. The service logs record exceptions during the midnight window. Third assistant sentence.",
      "user: Another note follows at noon.",
    ].join("\n");

    const budget = applySearchBudget([makeResult("transcript", transcript)], {
      query: "exceptions",
      maxTokens: 32,
    });

    expect(budget.results).toHaveLength(1);
    const result = budget.results[0]!;
    expect(result.truncated).toBe(true);
    expect(result.content.startsWith("assistant: ")).toBe(true);
    expect(result.content).toContain(
      "assistant: The service logs record exceptions during the midnight window."
    );
    expect(result.content).not.toContain("First assistant sentence");
    expect(markerCount(result.content)).toBe(1);
  });

  it("never cuts mid-word or mid-URL and enforces a 24-character partial minimum", () => {
    const sentence =
      "The verified documentation reference points to https://example.com/very/long/path/that/will/not/fit and continues with additional context for the outage.";
    for (const maxTokens of [24, 32]) {
      const budget = applySearchBudget([makeResult("long", sentence)], {
        query: "outage",
        maxTokens,
      });
      for (const result of budget.results) {
        const body = bodyOf(result.content);
        expect(body.length).toBeGreaterThanOrEqual(24);
        expect(sentence.startsWith(body)).toBe(true);
        if (body.length < sentence.length) {
          expect(/\s/.test(sentence[body.length] ?? "")).toBe(true);
        }
        if (body.includes("https://")) {
          expect(body).toContain(
            "https://example.com/very/long/path/that/will/not/fit"
          );
        }
        expect(markerCount(result.content)).toBe(1);
      }
    }

    const urlOnly = `Visit https://example.com/${"a".repeat(160)}/end safely.`;
    for (const maxTokens of [24, 32]) {
      const budget = applySearchBudget([makeResult("url", urlOnly)], {
        query: "Visit",
        maxTokens,
      });
      for (const result of budget.results) {
        expect(bodyOf(result.content).length).toBeGreaterThanOrEqual(24);
      }
      if (budget.results.length === 0) {
        expect(budget.usedTokens).toBe(0);
      }
    }
  });

  it("emits the truncation marker once at the end", () => {
    const content =
      "The queryterm answer sentence is exactly here and contains enough words. " +
      Array.from(
        { length: 12 },
        (_, index) =>
          `Neutral filler sentence ${index} describes ordinary weather patterns.`
      ).join(" ");

    for (const maxTokens of [24, 32, 64]) {
      const budget = applySearchBudget([makeResult("marker", content)], {
        query: "queryterm",
        maxTokens,
      });
      expect(budget.results).toHaveLength(1);
      const result = budget.results[0]!;
      expect(markerCount(result.content)).toBe(1);
      expect(result.content.endsWith(MARKER_SUFFIX)).toBe(true);
      expect(bodyOf(result.content)).not.toContain(SEARCH_TRUNCATION_MARKER);
    }
  });

  it("keeps the sum of estimated content tokens within maxTokens", () => {
    const filler = "Extra filler sentence without matching terms. ".repeat(8);
    const results = Array.from({ length: 5 }, (_, index) =>
      makeResult(
        `result-${index + 1}`,
        `Result ${index + 1} queryterm note. ${filler}`,
        5 - index
      )
    );

    for (const maxTokens of [32, 64, 128, 256]) {
      const budget = applySearchBudget(results, {
        query: "queryterm",
        maxTokens,
        k: 5,
      });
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
        expect(result.content).toContain("queryterm");
        expect(result.content).toContain(SEARCH_TRUNCATION_MARKER);
      }
    }
  });

  it("is deterministic across repeated runs", () => {
    const filler = Array.from(
      { length: 10 },
      (_, index) => `Filler sentence ${index} with ordinary details.`
    ).join(" ");
    const results = [
      makeResult("one", `alpha evidence sentence. ${filler}`, 2),
      makeResult("two", `beta evidence sentence. ${filler}`, 1),
      makeResult("three", `gamma evidence sentence. ${filler}`, 1),
    ];
    const options = { query: "alpha beta gamma", maxTokens: 90, k: 3 };

    const first = applySearchBudget(results, options);
    const second = applySearchBudget(results, options);
    expect(second).toEqual(first);
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
  });

  it("never concatenates partial fragments from distant sentences", () => {
    const makeSentence = (label: string): string => {
      let text = `${label} starts with several words about routine harbor maintenance and then mentions pelican-7462 somewhere near the middle of a deliberately long sentence`;
      while ((text + " with additional filler words").length <= 200) {
        text += " with additional filler words";
      }
      return `${text}.`;
    };
    const sentenceOne = makeSentence("First");
    const sentenceTwo = makeSentence("Second");
    const sentenceThree = makeSentence("Third");
    const content = `${sentenceOne} ${sentenceTwo} ${sentenceThree}`;
    const results = Array.from({ length: 5 }, (_, index) =>
      makeResult(`r-${index}`, content)
    );

    for (const maxTokens of [64, 200]) {
      const budget = applySearchBudget(results, {
        query: "pelican-7462",
        maxTokens,
        k: 5,
      });
      expect(budget.results.length).toBeGreaterThan(0);
      for (const result of budget.results) {
        const body = bodyOf(result.content);
        expect(body.length).toBeGreaterThanOrEqual(24);
        expect(content.includes(body)).toBe(true);
        expect(markerCount(result.content)).toBe(1);
      }
    }
  });

  it("does not split content inside code fences", () => {
    const fence = [
      "```js",
      'const a = "alpha. beta";',
      "",
      'const b = "gamma. delta";',
      "```",
    ].join("\n");
    const filler = "Neutral filler sentence without matches. ".repeat(5).trim();
    const content = `${filler}\n${fence}\n${filler}`;

    const budget = applySearchBudget([makeResult("code", content)], {
      query: "gamma",
      maxTokens: 60,
    });

    expect(budget.results).toHaveLength(1);
    expect(budget.results[0]!.content).toContain(fence);
    expect(markerCount(budget.results[0]!.content)).toBe(1);
  });

  it("leaves short content intact and untruncated", () => {
    const content = "Short answer: queryterm sits here.";
    const budget = applySearchBudget([makeResult("short", content)], {
      query: "queryterm",
      maxTokens: 100,
    });

    expect(budget.results).toHaveLength(1);
    expect(budget.results[0]!.content).toBe(content);
    expect(budget.results[0]!.truncated).toBe(false);
    expect(budget.results[0]!.content).not.toContain(
      SEARCH_TRUNCATION_MARKER
    );
    expect(budget.truncated).toBe(false);
  });

  it("handles empty and whitespace-only content", () => {
    const budget = applySearchBudget(
      [
        makeResult("empty", "", 3),
        makeResult("whitespace", "   \n\t  ", 2),
      ],
      { query: "queryterm", maxTokens: 100 }
    );

    expect(budget.results).toEqual([]);
    expect(budget.usedTokens).toBe(0);
    expect(budget.maxTokens).toBe(100);
    expect(budget.truncated).toBe(true);
  });
});
