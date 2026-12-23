import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { MemoryService } from "../src/service/memory-service.js";
import type { SearchResult } from "../src/service/memory-service.js";
import {
  SEARCH_TRUNCATION_MARKER,
  applySearchBudget,
  estimateSearchContextTokens,
} from "../src/service/search-budget.js";
import { handleMemoryCommand } from "../src/commands/memory.js";
import { parseArgs } from "../src/cli.js";
import {
  createMcpServer,
  MuninnSearchSchema,
  normalizeArgs,
} from "../src/mcp/server.js";

function makeBudgetResult(overrides: {
  id: string;
  content: string;
  score?: number;
  topic_key?: string;
  title?: string;
}): SearchResult {
  return {
    id: overrides.id,
    content: overrides.content,
    score: overrides.score ?? 1,
    topic_key: overrides.topic_key ?? "k",
    title: overrides.title ?? "T",
    rank: 1,
  } as unknown as SearchResult;
}

describe("budgeted memory search evidence", () => {
  let tempDir: string;
  let dbPath: string;
  let service: MemoryService;

  beforeEach(() => {
    tempDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "muninn-search-budget-"))
    );
    dbPath = path.join(tempDir, "memory.db");
    service = new MemoryService({ dbPath, projectRoot: tempDir });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = 0;
    try {
      service.close(true);
    } catch {
      // already closed
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  function seedChunkedObservation(): {
    observation: ReturnType<MemoryService["saveObservation"]>;
    content: string;
  } {
    const filler = "filler passage without matches. ".repeat(12);
    const content = [
      filler.trim(),
      "The queryterm paragraph holds the answer pelican.",
      filler.trim(),
    ].join("\n\n");
    const observation = service.saveObservation({
      category: "note",
      title: "Chunked retrieval note",
      content,
      topicKey: "budget.search",
    });
    return { observation, content };
  }

  it("caps total evidence, prioritizes query chunks and leaves unbudgeted searches intact", () => {
    const { observation, content } = seedChunkedObservation();
    const unbudgeted = service.search({ query: "queryterm", limit: 5 });
    expect(unbudgeted.map((entry) => entry.id)).toContain(observation.id);
    expect(unbudgeted[0]!.content).toBe(content);
    expect(unbudgeted[0]).not.toHaveProperty("truncated");

    const raw = service.search({ query: "queryterm", limit: 5 });
    const budget = applySearchBudget(raw, { query: "queryterm", maxTokens: 27 });
    expect(budget.maxTokens).toBe(27);
    expect(budget.usedTokens).toBeLessThanOrEqual(27);
    expect(budget.truncated).toBe(true);
    expect(budget.results.length).toBeGreaterThan(0);
    expect(estimateSearchContextTokens(budget.results)).toBeLessThanOrEqual(27);
    const sumTokens = budget.results.reduce(
      (total, result) => total + Math.ceil(result.content.length / 4),
      0
    );
    expect(sumTokens).toBeLessThanOrEqual(27);

    const first = budget.results[0]!;
    expect(first.truncated).toBe(true);
    expect(first.content).toContain("queryterm");
    expect(first.content).toContain(SEARCH_TRUNCATION_MARKER);
    expect(first.content).not.toContain("filler passage");

    const direct = service.search({
      query: "queryterm",
      limit: 5,
      maxTokens: 27,
    });
    expect(direct[0]!.content).toContain("queryterm");
    expect(direct[0]!.truncated).toBe(true);
    expect(estimateSearchContextTokens(direct)).toBeLessThanOrEqual(27);
  });

  it("chunks role-prefixed messages and keeps matching messages under a tight budget", () => {
    const content = [
      "user: " + "unrelated chatter ".repeat(8).trim(),
      "assistant: " + "unrelated reply ".repeat(8).trim(),
      "user: the queryterm message keeps the evidence",
    ].join("\n");
    const observation = service.saveObservation({
      category: "note",
      title: "Message transcript",
      content,
      topicKey: "budget.messages",
    });
    const results = service.search({
      query: "queryterm",
      limit: 1,
      maxTokens: 24,
    });
    expect(results).toHaveLength(1);
    expect(results[0]!.id).toBe(observation.id);
    expect(results[0]!.truncated).toBe(true);
    expect(results[0]!.content).toContain("queryterm");
    expect(results[0]!.content).toContain(SEARCH_TRUNCATION_MARKER);
    expect(estimateSearchContextTokens(results)).toBeLessThanOrEqual(24);
  });

  it("returns an empty result list without changing exit codes for tiny budgets", async () => {
    seedChunkedObservation();
    service.close(true);

    const logs: string[] = [];
    const errors: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    });
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errors.push(args.map(String).join(" "));
    });

    process.exitCode = 0;
    await handleMemoryCommand(
      "search",
      {
        "--db": dbPath,
        "--project": tempDir,
        "--max-tokens": "1",
        "--json": true,
      },
      ["queryterm"]
    );
    expect(process.exitCode).toBe(0);
    const payload = JSON.parse(logs[logs.length - 1]!) as {
      maxTokens: number;
      usedTokens: number;
      truncated: boolean;
      results: unknown[];
    };
    expect(payload.maxTokens).toBe(1);
    expect(payload.usedTokens).toBe(0);
    expect(payload.truncated).toBe(true);
    expect(payload.results).toEqual([]);
    expect(errors).toEqual([]);

    logs.length = 0;
    process.exitCode = 0;
    await handleMemoryCommand(
      "search",
      {
        "--db": dbPath,
        "--project": tempDir,
        "--max-tokens": "1",
      },
      ["queryterm"]
    );
    expect(process.exitCode).toBe(0);
    expect(logs.join("\n")).toContain("evidence budget");
  });

  it("emits truncated JSON metadata, explain state and validates budgets on the CLI", async () => {
    const { content } = seedChunkedObservation();
    service.close(true);

    expect(
      parseArgs(["memory", "search", "--max-tokens", "120", "queryterm"])
        ._positionals
    ).toEqual(["search", "queryterm"]);
    expect(
      parseArgs(["memory", "search", "--max-tokens", "120", "queryterm"])[
        "--max-tokens"
      ]
    ).toBe("120");

    const logs: string[] = [];
    const errors: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    });
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errors.push(args.map(String).join(" "));
    });

    process.exitCode = 0;
    await handleMemoryCommand(
      "search",
      {
        "--db": dbPath,
        "--project": tempDir,
        "--json": true,
        "--explain": true,
        "--max-tokens": "30",
      },
      ["queryterm"]
    );
    expect(process.exitCode).toBe(0);
    const payload = JSON.parse(logs[logs.length - 1]!) as {
      maxTokens: number;
      usedTokens: number;
      truncated: boolean;
      results: Array<Record<string, unknown>>;
    };
    expect(payload.maxTokens).toBe(30);
    expect(payload.usedTokens).toBeLessThanOrEqual(30);
    expect(payload.truncated).toBe(true);
    expect(payload.results.length).toBeGreaterThan(0);
    expect(payload.results[0]!.truncated).toBe(true);
    expect(String(payload.results[0]!.content)).toContain("queryterm");
    expect(String(payload.results[0]!.content)).toContain(
      SEARCH_TRUNCATION_MARKER
    );
    expect(typeof payload.results[0]!.bm25).toBe("number");
    expect(typeof payload.results[0]!.score).toBe("number");

    logs.length = 0;
    process.exitCode = 0;
    await handleMemoryCommand(
      "search",
      {
        "--db": dbPath,
        "--project": tempDir,
        "--explain": true,
        "--max-tokens": "30",
      },
      ["queryterm"]
    );
    expect(process.exitCode).toBe(0);
    const human = logs.join("\n");
    expect(human).toContain("Evidence budget: 30 tokens");
    expect(human).toContain("truncated: true");
    expect(human).toContain(SEARCH_TRUNCATION_MARKER);

    logs.length = 0;
    await handleMemoryCommand(
      "search",
      {
        "--db": dbPath,
        "--project": tempDir,
        "--json": true,
      },
      ["queryterm"]
    );
    const plain = JSON.parse(logs[logs.length - 1]!) as Array<
      Record<string, unknown>
    >;
    expect(Array.isArray(plain)).toBe(true);
    expect(plain[0]!.content).toBe(content);
    expect(plain[0]).not.toHaveProperty("truncated");

    for (const bad of ["0", "-1", "abc", true]) {
      process.exitCode = 0;
      errors.length = 0;
      await handleMemoryCommand(
        "search",
        { "--db": dbPath, "--project": tempDir, "--max-tokens": bad },
        ["queryterm"]
      );
      expect(process.exitCode).toBe(1);
      expect(errors.join("\n")).toContain("--max-tokens");
    }
  });

  it("accepts maxTokens through the MCP schema and returns bounded results", async () => {
    const parsed = MuninnSearchSchema.safeParse(
      normalizeArgs({ query: "queryterm", max_tokens: "30", explain: true })
    );
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.maxTokens).toBe(30);
    }
    expect(
      MuninnSearchSchema.safeParse({ query: "queryterm", maxTokens: 0 }).success
    ).toBe(false);
    expect(
      MuninnSearchSchema.safeParse({ query: "queryterm", maxTokens: 1.5 }).success
    ).toBe(false);

    const { content } = seedChunkedObservation();
    const server = createMcpServer(service);
    const [serverTransport, clientTransport] =
      InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client(
      { name: "search-budget-mcp-client", version: "1.0.0" },
      { capabilities: {} }
    );
    await client.connect(clientTransport);
    try {
      const fullResult = (await client.callTool({
        name: "muninn_search",
        arguments: {
          query: "queryterm",
          maxTokens: 30,
          detail: "full",
          explain: true,
        },
      })) as {
        content: Array<{ type: string; text: string }>;
        isError?: boolean;
      };
      expect(fullResult.isError).toBeFalsy();
      const full = JSON.parse(fullResult.content[0]!.text) as Array<{
        content: string;
        truncated?: boolean;
        bm25?: number;
      }>;
      expect(full).toHaveLength(1);
      expect(full[0]!.content).toContain("queryterm");
      expect(full[0]!.content).toContain(SEARCH_TRUNCATION_MARKER);
      expect(full[0]!.truncated).toBe(true);
      expect(typeof full[0]!.bm25).toBe("number");
      expect(
        full.reduce(
          (total, result) => total + Math.ceil(result.content.length / 4),
          0
        )
      ).toBeLessThanOrEqual(30);

      const compactResult = (await client.callTool({
        name: "muninn_search",
        arguments: {
          query: "queryterm",
          maxTokens: 30,
        },
      })) as {
        content: Array<{ type: string; text: string }>;
        isError?: boolean;
      };
      expect(compactResult.isError).toBeFalsy();
      const compact = JSON.parse(compactResult.content[0]!.text) as Array<{
        snippet: string;
        truncated?: boolean;
      }>;
      expect(compact).toHaveLength(1);
      expect(compact[0]!.truncated).toBe(true);
      expect(compact[0]!.snippet).toContain("queryterm");

      const unboundedResult = (await client.callTool({
        name: "muninn_search",
        arguments: { query: "queryterm" },
      })) as {
        content: Array<{ type: string; text: string }>;
        isError?: boolean;
      };
      const unbounded = JSON.parse(unboundedResult.content[0]!.text) as Array<
        Record<string, unknown>
      >;
      expect(unbounded[0]).not.toHaveProperty("truncated");
      expect(String(unbounded[0]!.snippet)).not.toBe(content);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("shares the budget across k ranked results and keeps each result's matching chunk", () => {
    const filler = "unrelated passage without matches. ".repeat(30).trim();
    for (let index = 0; index < 5; index += 1) {
      service.saveObservation({
        category: "note",
        title: `Fair share result ${index + 1}`,
        content: `${filler}\n\nresult${index + 1} queryterm evidence pelican.\n\n${filler}`,
        topicKey: `budget.fair.${index + 1}`,
      });
    }

    const raw = service.search({ query: "queryterm", limit: 5 });
    expect(raw).toHaveLength(5);
    const budget = applySearchBudget(raw, {
      query: "queryterm",
      maxTokens: 400,
      k: 5,
    });
    expect(budget.maxTokens).toBe(400);
    expect(budget.usedTokens).toBeLessThanOrEqual(400);
    expect(budget.truncated).toBe(true);
    expect(budget.results).toHaveLength(5);
    expect(estimateSearchContextTokens(budget.results)).toBeLessThanOrEqual(400);
    const sumTokens = budget.results.reduce(
      (total, result) => total + Math.ceil(result.content.length / 4),
      0
    );
    expect(sumTokens).toBeLessThanOrEqual(400);
    for (const result of budget.results) {
      expect(result.content.trim().length).toBeGreaterThan(0);
      expect(result.content).toContain("queryterm");
      expect(result.content).toContain(SEARCH_TRUNCATION_MARKER);
      expect(result.truncated).toBe(true);
    }
    expect(budget.results[0]!.content.length).toBeGreaterThanOrEqual(
      budget.results[4]!.content.length
    );
  });

  it("weights the remainder by rank, score and query terms present in chunks", () => {
    const filler = "filler text without the token. ".repeat(200).trim();
    const ranked = applySearchBudget(
      [
        makeBudgetResult({ id: "one", content: filler, score: 3 }),
        makeBudgetResult({ id: "two", content: filler, score: 1 }),
        makeBudgetResult({ id: "three", content: filler, score: 0 }),
      ],
      { query: "queryterm", maxTokens: 300 }
    );
    expect(ranked.results).toHaveLength(3);
    expect(estimateSearchContextTokens(ranked.results)).toBeLessThanOrEqual(300);
    expect(ranked.results[0]!.content.length).toBeGreaterThan(
      ranked.results[1]!.content.length
    );
    expect(ranked.results[1]!.content.length).toBeGreaterThan(
      ranked.results[2]!.content.length
    );

    const half = Math.floor(filler.length / 2);
    const withQueryTerm =
      filler.slice(0, half) + " queryterm " + filler.slice(half);
    const termWeighted = applySearchBudget(
      [
        makeBudgetResult({ id: "plain", content: filler, score: 1 }),
        makeBudgetResult({ id: "rich", content: withQueryTerm, score: 1 }),
      ],
      { query: "queryterm", maxTokens: 200 }
    );
    expect(termWeighted.results.map((result) => result.id)).toEqual([
      "plain",
      "rich",
    ]);
    expect(termWeighted.results[1]!.content.length).toBeGreaterThan(
      termWeighted.results[0]!.content.length
    );
    expect(estimateSearchContextTokens(termWeighted.results)).toBeLessThanOrEqual(
      200
    );
  });

  it("degrades gracefully on tight budgets and never returns empty evidence", () => {
    const longContent = "lorem ipsum dolor sit amet. ".repeat(80).trim();
    const results = Array.from({ length: 5 }, (_, index) =>
      makeBudgetResult({
        id: `result-${index + 1}`,
        content: longContent,
        score: 5 - index,
      })
    );

    const tight = applySearchBudget(results, {
      query: "queryterm",
      maxTokens: 40,
      k: 5,
    });
    expect(tight.truncated).toBe(true);
    expect(tight.results.length).toBeGreaterThanOrEqual(1);
    expect(tight.results.length).toBeLessThan(5);
    expect(tight.usedTokens).toBeLessThanOrEqual(40);
    expect(estimateSearchContextTokens(tight.results)).toBeLessThanOrEqual(40);
    for (const result of tight.results) {
      expect(result.content.trim().length).toBeGreaterThan(0);
      expect(result.content).toContain(SEARCH_TRUNCATION_MARKER);
      expect(result.truncated).toBe(true);
    }

    const tighter = applySearchBudget(results, {
      query: "queryterm",
      maxTokens: 40,
      k: 5,
      minTokensPerResult: 12,
    });
    expect(tighter.results.length).toBeGreaterThanOrEqual(1);
    expect(tighter.results.length).toBeLessThan(tight.results.length);
    expect(estimateSearchContextTokens(tighter.results)).toBeLessThanOrEqual(40);

    const empty = applySearchBudget(
      [
        makeBudgetResult({ id: "empty", content: "", score: 3 }),
        makeBudgetResult({ id: "whitespace", content: "   \n\t  ", score: 2 }),
        makeBudgetResult({
          id: "valid",
          content: "queryterm useful evidence",
          score: 1,
        }),
      ],
      { query: "queryterm", maxTokens: 40 }
    );
    expect(empty.results.map((result) => result.id)).toEqual(["valid"]);
    expect(empty.results[0]!.content).toContain("queryterm");
    expect(empty.results.every((result) => result.content.trim().length > 0)).toBe(
      true
    );
    expect(empty.truncated).toBe(true);

    const allFit = applySearchBudget(
      [
        makeBudgetResult({ id: "a", content: "queryterm one" }),
        makeBudgetResult({ id: "b", content: "queryterm two" }),
      ],
      { query: "queryterm", maxTokens: 100 }
    );
    expect(allFit.results).toHaveLength(2);
    expect(allFit.truncated).toBe(false);
    expect(allFit.results.every((result) => result.truncated === false)).toBe(
      true
    );
  });
});
