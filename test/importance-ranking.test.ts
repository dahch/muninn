import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { MemoryService } from "../src/service/memory-service.js";
import { handleMemoryCommand } from "../src/commands/memory.js";
import { parseArgs } from "../src/cli.js";
import {
  DEFAULT_IMPORTANCE_WEIGHT,
  computeImportanceBoost,
  rankSearchCandidates,
  resolveImportanceWeight,
} from "../src/service/search-ranking.js";
import {
  createMcpServer,
  MuninnSearchSchema,
  normalizeArgs,
} from "../src/mcp/server.js";

const NOW = Date.parse("2026-06-01T00:00:00Z");
const SAME_TIME = "2026-05-01 00:00:00";

describe("observation importance ranking boost", () => {
  let tempDir: string;
  let dbPath: string;
  let service: MemoryService;

  beforeEach(() => {
    tempDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "muninn-importance-"))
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

  function setTime(id: string): void {
    service.db
      .prepare("UPDATE observations SET created_at = ?, updated_at = ? WHERE id = ?")
      .run(SAME_TIME, SAME_TIME, id);
  }

  function seedImportanceRows(): {
    low: ReturnType<MemoryService["saveObservation"]>;
    mid: ReturnType<MemoryService["saveObservation"]>;
    high: ReturnType<MemoryService["saveObservation"]>;
  } {
    const low = service.saveObservation({
      category: "decision",
      title: "Low emphasis note",
      content: "importerm common body",
      importance: 1,
    });
    const mid = service.saveObservation({
      category: "decision",
      title: "Mid emphasis note",
      content: "importerm common body",
      importance: 3,
    });
    const high = service.saveObservation({
      category: "decision",
      title: "High emphasis note",
      content: "importerm common body",
      importance: 5,
    });
    for (const row of [low, mid, high]) setTime(row.id);
    return { low, mid, high };
  }

  it("weights (importance - 3) / 2 with default 0.15 and configurable override", () => {
    expect(DEFAULT_IMPORTANCE_WEIGHT).toBe(0.15);
    expect(resolveImportanceWeight(undefined)).toBe(0.15);
    expect(resolveImportanceWeight(0.4)).toBe(0.4);
    expect(() => resolveImportanceWeight(-0.1)).toThrow(/non-negative/);
    expect(() => resolveImportanceWeight(Number.NaN)).toThrow(/non-negative/);

    expect(computeImportanceBoost(3, 0.15)).toBeCloseTo(0);
    expect(computeImportanceBoost(5, 0.15)).toBeCloseTo(0.15);
    expect(computeImportanceBoost(1, 0.15)).toBeCloseTo(-0.15);
    expect(computeImportanceBoost(5, 0.4)).toBeCloseTo(0.4);
    expect(computeImportanceBoost(1, 0.4)).toBeCloseTo(-0.4);
    expect(computeImportanceBoost(null, 0.4)).toBeCloseTo(0);

    const ranked = rankSearchCandidates(
      [
        { id: "low", rank: -1, updated_at: SAME_TIME, importance: 1 },
        { id: "mid", rank: -1, updated_at: SAME_TIME, importance: 3 },
        { id: "high", rank: -1, updated_at: SAME_TIME, importance: 5 },
      ],
      { query: "nothing", nowMs: NOW, recencyHalfLifeDays: 90 }
    );
    expect(ranked.map((entry) => entry.id)).toEqual(["high", "mid", "low"]);
    expect(ranked[0]!.importanceBoost).toBeCloseTo(0.15);
    expect(ranked[1]!.importanceBoost).toBeCloseTo(0);
    expect(ranked[2]!.importanceBoost).toBeCloseTo(-0.15);
    expect(ranked[0]!.score - ranked[1]!.score).toBeCloseTo(0.15);

    const custom = rankSearchCandidates(
      [
        { id: "low", rank: -1, updated_at: SAME_TIME, importance: 1 },
        { id: "high", rank: -1, updated_at: SAME_TIME, importance: 5 },
      ],
      {
        query: "nothing",
        nowMs: NOW,
        recencyHalfLifeDays: 90,
        importanceWeight: 0.45,
      }
    );
    expect(custom[0]!.id).toBe("high");
    expect(custom[0]!.importanceBoost).toBeCloseTo(0.45);
    expect(custom[1]!.importanceBoost).toBeCloseTo(-0.45);
  });

  it("adds importanceBoost to explain output and changes the order in score", () => {
    const { low, mid, high } = seedImportanceRows();
    const results = service.search({
      query: "importerm",
      now: NOW,
      explain: true,
    });
    expect(results.map((entry) => entry.id)).toEqual([
      high.id,
      mid.id,
      low.id,
    ]);
    const byId = new Map(results.map((entry) => [entry.id, entry]));
    expect(byId.get(high.id)!.importanceBoost).toBeCloseTo(0.15);
    expect(byId.get(mid.id)!.importanceBoost).toBeCloseTo(0);
    expect(byId.get(low.id)!.importanceBoost).toBeCloseTo(-0.15);
    for (const result of results) {
      expect(result.score).toBeCloseTo(
        (result.bm25 ?? 0) +
          (result.keyBoost ?? 0) +
          (result.recencyFactor ?? 0) +
          (result.entityBoost ?? 0) +
          (result.importanceBoost ?? 0)
      );
    }
    expect(byId.get(high.id)!.score).toBeGreaterThan(
      byId.get(mid.id)!.score
    );
    expect(byId.get(mid.id)!.score).toBeGreaterThan(
      byId.get(low.id)!.score
    );

    const weighted = service.search({
      query: "importerm",
      now: NOW,
      explain: true,
      importanceWeight: 0.45,
    });
    expect(weighted.map((entry) => entry.id)).toEqual([
      high.id,
      mid.id,
      low.id,
    ]);
    expect(weighted.find((entry) => entry.id === high.id)!.importanceBoost).toBeCloseTo(
      0.45
    );
    expect(weighted.find((entry) => entry.id === low.id)!.importanceBoost).toBeCloseTo(
      -0.45
    );

    const neutral = service.search({
      query: "importerm",
      now: NOW,
      explain: true,
      importanceWeight: 0,
    });
    expect(neutral.every((entry) => entry.importanceBoost === 0)).toBe(true);

    const notExplained = service.search({ query: "importerm", now: NOW });
    expect(notExplained[0]).not.toHaveProperty("importanceBoost");
  });

  it("exposes --explain importanceBoost, --importance-weight validation and help docs", async () => {
    const { high, low } = seedImportanceRows();
    service.close(true);

    expect(
      parseArgs(["memory", "search", "--importance-weight", "0.2", "importerm"])
        ._positionals
    ).toEqual(["search", "importerm"]);
    expect(
      parseArgs(["memory", "search", "--importance-weight", "0.2", "importerm"])[
        "--importance-weight"
      ]
    ).toBe("0.2");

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
        "--json": true,
        "--explain": true,
        "--importance-weight": "0.45",
      },
      ["importerm"]
    );
    const json = JSON.parse(logs[logs.length - 1]!) as Array<{
      id: string;
      importanceBoost: number;
      score: number;
      bm25: number;
      keyBoost: number;
      recencyFactor: number;
    }>;
    expect(json.map((entry) => entry.id)).toEqual([
      high.id,
      json[1]!.id,
      low.id,
    ]);
    expect(json.find((entry) => entry.id === high.id)!.importanceBoost).toBeCloseTo(
      0.45
    );
    expect(json.find((entry) => entry.id === low.id)!.importanceBoost).toBeCloseTo(
      -0.45
    );
    for (const entry of json) {
      expect(entry.score).toBeCloseTo(
        entry.bm25 + entry.keyBoost + entry.recencyFactor + entry.importanceBoost
      );
    }

    logs.length = 0;
    await handleMemoryCommand(
      "search",
      { "--db": dbPath, "--project": tempDir, "--explain": true },
      ["importerm"]
    );
    const human = logs.join("\n");
    expect(human).toContain("importanceBoost:");

    logs.length = 0;
    await handleMemoryCommand("help", {}, []);
    const help = logs.join("\n");
    expect(help).toContain("--importance-weight");
    expect(help).toContain("0.15");
    expect(help).toContain("(importance-3)/2");

    for (const bad of [
      { "--importance-weight": "-1" },
      { "--importance-weight": "abc" },
      { "--importance-weight": true },
    ]) {
      process.exitCode = 0;
      errors.length = 0;
      await handleMemoryCommand(
        "search",
        { "--db": dbPath, "--project": tempDir, ...bad },
        ["importerm"]
      );
      expect(process.exitCode, JSON.stringify(bad)).toBe(1);
      expect(errors.join("\n")).toContain("--importance-weight");
    }
  });

  it("accepts importanceWeight through MCP search schema and explain output", async () => {
    const parsed = MuninnSearchSchema.safeParse(
      normalizeArgs({ query: "importerm", importance_weight: "0.45", explain: true })
    );
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.importanceWeight).toBe(0.45);
    }
    expect(
      MuninnSearchSchema.safeParse({ query: "importerm", importanceWeight: -0.2 })
        .success
    ).toBe(false);

    const { high } = seedImportanceRows();
    const server = createMcpServer(service);
    const [serverTransport, clientTransport] =
      InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client(
      { name: "importance-mcp-client", version: "1.0.0" },
      { capabilities: {} }
    );
    await client.connect(clientTransport);
    try {
      const result = (await client.callTool({
        name: "muninn_search",
        arguments: {
          query: "importerm",
          explain: true,
          importance_weight: 0.45,
        },
      })) as {
        content: Array<{ type: string; text: string }>;
        isError?: boolean;
      };
      expect(result.isError).toBeFalsy();
      const data = JSON.parse(result.content[0]!.text) as Array<{
        id: string;
        importanceBoost: number;
      }>;
      expect(
        data.find((entry) => entry.id === high.id)!.importanceBoost
      ).toBeCloseTo(0.45);
    } finally {
      await client.close();
      await server.close();
    }
  });
});
