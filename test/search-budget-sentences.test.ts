import { describe, it, expect } from "vitest";
import type { SearchResult } from "../src/service/memory-service.js";
import {
  SEARCH_TRUNCATION_MARKER,
  applySearchBudget,
  estimateSearchContextTokens,
} from "../src/service/search-budget.js";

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

describe("sentence-level budget packing", () => {
  it("keeps the answering sentence from a long chunk that cannot fit whole", () => {
    const earlyMention =
      "Earlier background notes mention moonlight while discussing an unrelated archive, " +
      "then continue with padding words that add no signal at all ".repeat(10) +
      "before ending.";
    const answer = "The hidden answer says azure pelican flies at dawn.";
    const filler = Array.from(
      { length: 20 },
      (_, index) =>
        `Neutral filler sentence ${index} describes ordinary weather patterns.`
    ).join(" ");
    const content = `${earlyMention} ${filler} ${answer}`;

    const budget = applySearchBudget([makeResult("long", content)], {
      query: "moonlight azure",
      maxTokens: 40,
    });

    expect(budget.results).toHaveLength(1);
    const result = budget.results[0]!;
    expect(result.truncated).toBe(true);
    expect(result.content).toContain("azure pelican");
    expect(result.content).toContain(SEARCH_TRUNCATION_MARKER);
    expect(result.content.length).toBeLessThan(content.length);
    expect(estimateSearchContextTokens(budget.results)).toBeLessThanOrEqual(40);
  });

  it("packs several relevant sentences scattered across one long chunk", () => {
    const padding = Array.from(
      { length: 6 },
      (_, index) =>
        `Neutral padding sentence number ${index} contains no matching words whatsoever.`
    ).join(" ");
    const content = [
      padding,
      "The alpha evidence sentence appears here.",
      padding,
      "The beta evidence sentence appears here.",
      padding,
      "The gamma evidence sentence appears here.",
      padding,
    ].join(" ");

    const budget = applySearchBudget([makeResult("scattered", content)], {
      query: "alpha beta gamma",
      maxTokens: 80,
    });

    expect(budget.results).toHaveLength(1);
    const result = budget.results[0]!;
    expect(result.truncated).toBe(true);
    expect(result.content).toContain("alpha evidence");
    expect(result.content).toContain("beta evidence");
    expect(result.content).toContain("gamma evidence");
    expect(result.content.indexOf("alpha evidence")).toBeLessThan(
      result.content.indexOf("beta evidence")
    );
    expect(result.content.indexOf("beta evidence")).toBeLessThan(
      result.content.indexOf("gamma evidence")
    );
    expect(result.content).not.toContain("\n\n");
  });

  it("never exceeds the budget, keeps the marker and returns non-empty content", () => {
    const longParagraph =
      "Filler sentence without matches keeps going. ".repeat(30).trim() +
      " The queryterm answer sentence is here.";
    const longMessage = [
      "user: " +
        "Unrelated chatter sentence repeats itself. ".repeat(20).trim(),
      "assistant: queryterm evidence sentence one. " +
        "More unrelated assistant prose. ".repeat(20).trim(),
    ].join("\n");

    for (const maxTokens of [24, 32, 48, 64, 128]) {
      const budget = applySearchBudget(
        [
          makeResult("paragraph", longParagraph, 3),
          makeResult("messages", longMessage, 2),
        ],
        { query: "queryterm", maxTokens }
      );
      expect(budget.results.length).toBeGreaterThan(0);
      expect(budget.usedTokens).toBeLessThanOrEqual(maxTokens);
      expect(estimateSearchContextTokens(budget.results)).toBeLessThanOrEqual(
        maxTokens
      );
      for (const result of budget.results) {
        expect(result.content.trim().length).toBeGreaterThan(0);
        expect(result.truncated).toBe(true);
        expect(result.content).toContain(SEARCH_TRUNCATION_MARKER);
      }
    }
  });

  it("is deterministic across repeated runs", () => {
    const content = [
      "alpha first neutral lead sentence.",
      ...Array.from(
        { length: 25 },
        (_, index) => `Filler ${index} sentence with beta and gamma.`
      ),
      "The alpha beta gamma final sentence.",
    ].join(" ");
    const results = [
      makeResult("one", content, 2),
      makeResult("two", content.replace("final sentence", "other ending"), 1),
    ];
    const options = { query: "alpha beta gamma", maxTokens: 90, k: 2 };

    const first = applySearchBudget(results, options);
    const second = applySearchBudget(results, options);
    expect(second).toEqual(first);
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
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

  it("keeps role prefixes attached and joins messages with newlines", () => {
    const filler = "Filler sentence without matching words. ".repeat(5).trim();
    const content = [
      `user: alpha target sentence one. ${filler}`,
      `assistant: alpha target sentence two. ${filler}`,
    ].join("\n");

    const budget = applySearchBudget([makeResult("messages", content)], {
      query: "alpha",
      maxTokens: 30,
    });

    expect(budget.results).toHaveLength(1);
    const result = budget.results[0]!;
    expect(result.truncated).toBe(true);
    expect(result.content).toContain("user: alpha target sentence one.");
    expect(result.content).toContain("assistant: alpha target sentence two.");
    expect(result.content).toContain(
      "\nassistant: alpha target sentence two."
    );
    expect(estimateSearchContextTokens(budget.results)).toBeLessThanOrEqual(30);
  });

  it("renders selected sentences from paragraphs in original order with paragraph joiners", () => {
    const filler = "More filler without matches. ".repeat(10).trim();
    const content = [
      `First filler sentence. ${filler} Paragraph one has alpha evidence.`,
      `Paragraph two opens with beta evidence. ${filler}`,
    ].join("\n\n");

    const budget = applySearchBudget([makeResult("paragraphs", content)], {
      query: "alpha beta",
      maxTokens: 80,
    });

    expect(budget.results).toHaveLength(1);
    const result = budget.results[0]!;
    expect(result.content).toContain(
      "Paragraph one has alpha evidence.\n\nParagraph two opens with beta evidence."
    );
    expect(result.content).toContain(SEARCH_TRUNCATION_MARKER);
  });

  it("splits overlong sentences at word boundaries and keeps the matching piece", () => {
    const content =
      "padding words without punctuation keep flowing ".repeat(20) +
      "the pelican marker sits near the far end";

    const budget = applySearchBudget([makeResult("overlong", content)], {
      query: "pelican",
      maxTokens: 60,
    });

    expect(budget.results).toHaveLength(1);
    const result = budget.results[0]!;
    expect(result.truncated).toBe(true);
    expect(result.content).toContain("pelican");
    expect(result.content).toContain(SEARCH_TRUNCATION_MARKER);
    expect(estimateSearchContextTokens(budget.results)).toBeLessThanOrEqual(60);
  });
});
