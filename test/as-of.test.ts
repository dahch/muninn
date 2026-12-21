import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  MemoryService,
  readSessionBrief,
} from "../src/service/memory-service.js";
import { handleMemoryCommand } from "../src/commands/memory.js";
import { createMcpServer } from "../src/mcp/server.js";
import { globalMemoryDbPath } from "../src/project/identity.js";
import { RECENCY_MAX_BOOST } from "../src/service/search-ranking.js";

function removeGlobalStore(): void {
  const globalPath = globalMemoryDbPath();
  for (const suffix of ["", "-wal", "-shm"]) {
    fs.rmSync(`${globalPath}${suffix}`, { force: true });
  }
}

describe("as-of temporal memory state", () => {
  let tempDir: string;
  let homeDir: string;
  let dbPath: string;
  let service: MemoryService;
  let previousHome: string | undefined;

  const T_BEFORE = "2025-12-31T00:00:00Z";
  const T_V1 = "2026-01-15T00:00:00Z";
  const T_V2_BOUNDARY = "2026-02-01T00:00:00Z";
  const T_V2 = "2026-02-15T00:00:00Z";
  const T_V3 = "2026-04-01T00:00:00Z";

  beforeEach(() => {
    previousHome = process.env.MUNINN_HOME;
    tempDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "muninn-asof-"))
    );
    homeDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "muninn-asof-home-"))
    );
    process.env.MUNINN_HOME = homeDir;
    dbPath = path.join(tempDir, "memory.db");
    service = new MemoryService({ dbPath, projectRoot: tempDir });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = 0;
    service.close(true);
    removeGlobalStore();
    if (previousHome === undefined) delete process.env.MUNINN_HOME;
    else process.env.MUNINN_HOME = previousHome;
    fs.rmSync(tempDir, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  });

  function setTimes(id: string, created: string, updated: string): void {
    service.db
      .prepare(
        "UPDATE observations SET created_at = ?, updated_at = ? WHERE id = ?"
      )
      .run(created, updated, id);
  }

  function setGlobalTimes(id: string, created: string, updated: string): void {
    const globalDb = new Database(globalMemoryDbPath());
    try {
      globalDb
        .prepare(
          "UPDATE observations SET created_at = ?, updated_at = ? WHERE id = ?"
        )
        .run(created, updated, id);
    } finally {
      globalDb.close();
    }
  }

  function seedChain() {
    const v1 = service.saveObservation({
      category: "decision",
      title: "Rollout v1",
      content: "rolloutterm plan version one",
      topicKey: "release.plan",
    });
    const v2 = service.saveObservation({
      category: "decision",
      title: "Rollout v2",
      content: "rolloutterm plan version two",
      supersedes: "release.plan",
    });
    const v3 = service.saveObservation({
      category: "decision",
      title: "Rollout v3",
      content: "rolloutterm plan version three",
      supersedes: "release.plan",
    });
    setTimes(v1.id, "2026-01-01 00:00:01", "2026-02-01 00:00:00");
    setTimes(v2.id, "2026-02-01 00:00:00", "2026-03-01 00:00:00");
    setTimes(v3.id, "2026-03-01 00:00:00", "2026-03-01 00:00:00");
    return { v1, v2, v3 };
  }

  it("reconstructs a v1 -> v2 -> v3 chain at each date through search, list and brief", () => {
    const { v1, v2, v3 } = seedChain();

    const cases: Array<{
      label: string;
      asOf: string;
      expected: typeof v1 | typeof v2 | typeof v3 | null;
      existingCount: number;
    }> = [
      { label: "before v1", asOf: T_BEFORE, expected: null, existingCount: 0 },
      { label: "between v1 and v2", asOf: T_V1, expected: v1, existingCount: 1 },
      {
        label: "at v2 creation boundary",
        asOf: T_V2_BOUNDARY,
        expected: v2,
        existingCount: 2,
      },
      { label: "between v2 and v3", asOf: T_V2, expected: v2, existingCount: 2 },
      { label: "after v3", asOf: T_V3, expected: v3, existingCount: 3 },
    ];

    for (const testCase of cases) {
      const results = service.search({ query: "rolloutterm", asOf: testCase.asOf });
      expect(results.map((item) => item.id), testCase.label).toEqual(
        testCase.expected ? [testCase.expected.id] : []
      );
      for (const result of results) {
        expect(result.asOf).toBe(testCase.asOf);
        expect(result.status).toBe("active");
        expect(result.superseded_by).toBeNull();
      }

      const listed = service.listObservations({ asOf: testCase.asOf, limit: 50 });
      expect(listed.map((item) => item.id), `${testCase.label} list`).toEqual(
        testCase.expected ? [testCase.expected.id] : []
      );
      for (const entry of listed) {
        expect(entry.asOf).toBe(testCase.asOf);
        expect(entry.is_current).toBe(true);
        expect(entry.status).toBe("active");
      }

      const brief = service.getSessionBrief({ asOf: testCase.asOf });
      expect(brief.asOf).toBe(testCase.asOf);
      expect(brief.counts.observations, `${testCase.label} count`).toBe(
        testCase.existingCount
      );
      const decisions = [
        ...brief.activeDecisions.keyed.flatMap((group) => group.decisions),
        ...brief.activeDecisions.unkeyed,
      ];
      expect(
        decisions.map((decision) => decision.title),
        `${testCase.label} brief`
      ).toEqual(testCase.expected ? [testCase.expected.title] : []);
      expect(brief.markdown).toContain(`- As of: ${testCase.asOf}`);
      if (testCase.expected) {
        expect(brief.markdown).toContain(testCase.expected.title);
      }
      const readOnly = readSessionBrief({
        dbPath,
        projectRoot: tempDir,
        asOf: testCase.asOf,
      });
      expect(readOnly.asOf).toBe(testCase.asOf);
      const readOnlyDecisions = [
        ...readOnly.activeDecisions.keyed.flatMap((group) => group.decisions),
        ...readOnly.activeDecisions.unkeyed,
      ];
      expect(readOnlyDecisions.map((decision) => decision.title)).toEqual(
        testCase.expected ? [testCase.expected.title] : []
      );
    }

    // The default view is still the current active version only.
    expect(service.search({ query: "rolloutterm" }).map((item) => item.id)).toEqual([
      v3.id,
    ]);
  });

  it("keeps superseded observations hidden at T unless includeSuperseded is requested", () => {
    const { v1, v2, v3 } = seedChain();
    const results = service.search({
      query: "rolloutterm",
      asOf: T_V3,
      includeSuperseded: true,
    });
    expect(results.map((item) => item.title).sort()).toEqual(
      ["Rollout v1", "Rollout v2", "Rollout v3"].sort()
    );
    expect(results.find((item) => item.id === v1.id)?.status).toBe("superseded");
    expect(results.find((item) => item.id === v2.id)?.status).toBe("superseded");
    expect(results.find((item) => item.id === v3.id)?.status).toBe("active");
  });

  it("applies scope precedence as it stood at T in search and brief", () => {
    const globalPref = service.saveObservation({
      category: "decision",
      title: "Global pref",
      content: "scopetemporalterm global preference",
      topicKey: "shared.temporal",
      scope: "global",
    });
    const projectPref = service.saveObservation({
      category: "decision",
      title: "Project pref",
      content: "scopetemporalterm project preference",
      topicKey: "shared.temporal",
    });
    setGlobalTimes(
      globalPref.id,
      "2026-01-01 00:00:00",
      "2026-01-01 00:00:00"
    );
    setTimes(projectPref.id, "2026-02-01 00:00:00", "2026-02-01 00:00:00");

    // Before the project entry existed, the global preference is effective.
    const early = service.search({
      query: "scopetemporalterm",
      includeGlobal: true,
      asOf: T_V1,
    });
    expect(early.map((item) => item.id)).toContain(globalPref.id);
    expect(early.map((item) => item.id)).not.toContain(projectPref.id);
    const earlyBrief = service.getSessionBrief({ asOf: T_V1 });
    expect(earlyBrief.markdown).toContain("Global pref");
    expect(earlyBrief.markdown).not.toContain("Project pref");
    const earlyList = service.listObservations({ scope: "all", asOf: T_V1 });
    expect(earlyList.map((item) => item.id)).toContain(globalPref.id);
    expect(earlyList.map((item) => item.id)).not.toContain(projectPref.id);

    // After it existed, the project entry shadows the global one at T.
    const late = service.search({
      query: "scopetemporalterm",
      includeGlobal: true,
      asOf: T_V2,
    });
    expect(late.map((item) => item.id)).toContain(projectPref.id);
    expect(late.map((item) => item.id)).not.toContain(globalPref.id);

    const lateAll = service.search({
      query: "scopetemporalterm",
      includeShadowed: true,
      asOf: T_V2,
    });
    const shadowed = lateAll.find((item) => item.id === globalPref.id);
    expect(shadowed?.shadowed).toBe(true);
    expect(shadowed?.shadowedBy).toBe(projectPref.id);

    const lateBrief = service.getSessionBrief({ asOf: T_V2 });
    expect(lateBrief.markdown).toContain("Project pref");
    expect(lateBrief.markdown).not.toContain("Global pref");
    const lateList = service.listObservations({ scope: "all", asOf: T_V2 });
    expect(lateList.map((item) => item.id)).toContain(projectPref.id);
    expect(lateList.map((item) => item.id)).not.toContain(globalPref.id);
    const lateBriefAll = service.getSessionBrief({
      asOf: T_V2,
      includeShadowed: true,
    });
    expect(lateBriefAll.markdown).toContain("Global pref");
    expect(lateBriefAll.markdown).toContain("shadowed by project");
    const readOnlyBrief = readSessionBrief({
      dbPath,
      projectRoot: tempDir,
      asOf: T_V2,
    });
    expect(readOnlyBrief.markdown).toContain("Project pref");
    expect(readOnlyBrief.markdown).not.toContain("Global pref");
  });

  it("computes recency relative to T and treats a future T like now", () => {
    const old = service.saveObservation({
      category: "discovery",
      title: "Historical old",
      content: "histrecencyterm old note",
    });
    const recent = service.saveObservation({
      category: "discovery",
      title: "Historical recent",
      content: "histrecencyterm recent note",
    });
    setTimes(old.id, "2025-01-01 00:00:00", "2025-01-01 00:00:00");
    setTimes(recent.id, "2025-05-31 00:00:00", "2025-05-31 00:00:00");

    const T = "2025-06-01T00:00:00Z";
    const explicitNow = Date.parse("2026-06-01T00:00:00Z");
    const results = service.search({
      query: "histrecencyterm",
      asOf: T,
      now: explicitNow,
      explain: true,
    });
    expect(results.map((item) => item.id)).toEqual([recent.id, old.id]);
    expect(results[0].recencyFactor).toBeCloseTo(RECENCY_MAX_BOOST);
    expect(results[1].recencyFactor).toBeCloseTo(
      RECENCY_MAX_BOOST * 2 ** (-(151 / 90))
    );
    expect(results[0].score).toBeGreaterThan(results[1].score);

    // Future T has the same state (and ranking when the clock is fixed).
    const { v1: _v1, v2: _v2, v3 } = seedChain();
    const nowFixed = Date.parse("2026-06-01T00:00:00Z");
    const current = service.search({
      query: "rolloutterm",
      now: nowFixed,
      explain: true,
    });
    const future = service.search({
      query: "rolloutterm",
      asOf: "2027-01-01T00:00:00Z",
      now: nowFixed,
      explain: true,
    });
    expect(future.map((item) => item.id)).toEqual(current.map((item) => item.id));
    expect(future[0].id).toBe(v3.id);
    expect(future.map((item) => item.score)).toEqual(
      current.map((item) => item.score)
    );
    const futureBrief = service.getSessionBrief({ asOf: "2027-01-01T00:00:00Z" });
    const futureDecisions = [
      ...futureBrief.activeDecisions.keyed.flatMap((group) => group.decisions),
      ...futureBrief.activeDecisions.unkeyed,
    ];
    expect(futureDecisions.map((decision) => decision.title)).toEqual([
      "Rollout v3",
    ]);
  });

  it("supports as-of through CLI search, list, list --history and brief with JSON metadata", async () => {
    const { v1, v2 } = seedChain();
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
        "--as-of": T_V1,
        "--json": true,
      },
      ["rolloutterm"]
    );
    const searchJson = JSON.parse(logs[logs.length - 1]!) as Array<
      Record<string, unknown>
    >;
    expect(searchJson).toHaveLength(1);
    expect(searchJson[0].id).toBe(v1.id);
    expect(searchJson[0].asOf).toBe(T_V1);

    logs.length = 0;
    await handleMemoryCommand(
      "search",
      { "--db": dbPath, "--project": tempDir, "--as-of": T_V2 },
      ["rolloutterm"]
    );
    expect(logs.join("\n")).toContain("As of: " + T_V2);
    expect(logs.join("\n")).toContain("Rollout v2");
    expect(logs.join("\n")).not.toContain("Rollout v3");

    logs.length = 0;
    await handleMemoryCommand(
      "list",
      { "--db": dbPath, "--project": tempDir, "--as-of": T_V1, "--json": true }
    );
    const listJson = JSON.parse(logs[logs.length - 1]!) as Array<
      Record<string, unknown>
    >;
    expect(listJson).toHaveLength(1);
    expect(listJson[0].id).toBe(v1.id);
    expect(listJson[0].asOf).toBe(T_V1);
    expect(listJson[0].is_current).toBe(true);

    logs.length = 0;
    await handleMemoryCommand("list", {
      "--db": dbPath,
      "--project": tempDir,
      "--history": "release.plan",
      "--as-of": T_V2,
      "--json": true,
    });
    const historyJson = JSON.parse(logs[logs.length - 1]!) as {
      asOf: string;
      entries: Array<Record<string, unknown>>;
    };
    expect(historyJson.asOf).toBe(T_V2);
    expect(historyJson.entries.map((entry) => entry.title)).toEqual([
      "Rollout v1",
      "Rollout v2",
    ]);
    expect(historyJson.entries[1].is_current).toBe(true);
    expect(historyJson.entries[1].id).toBe(v2.id);

    logs.length = 0;
    await handleMemoryCommand("brief", {
      "--db": dbPath,
      "--project": tempDir,
      "--as-of": T_V1,
    });
    expect(logs.join("\n")).toContain("Rollout v1");
    expect(logs.join("\n")).not.toContain("Rollout v2");
    expect(errors).toEqual([]);

    logs.length = 0;
    await handleMemoryCommand("brief", {
      "--db": dbPath,
      "--project": tempDir,
      "--as-of": T_V1,
      "--json": true,
    });
    const briefJson = JSON.parse(logs[logs.length - 1]!) as {
      asOf: string;
      activeDecisions: { keyed: Array<{ decisions: Array<{ title: string }> }> };
    };
    expect(briefJson.asOf).toBe(T_V1);
    expect(
      briefJson.activeDecisions.keyed.flatMap((group) =>
        group.decisions.map((decision) => decision.title)
      )
    ).toEqual(["Rollout v1"]);
  });

  it("rejects invalid dates clearly across the service and CLI", async () => {
    seedChain();
    for (const invalid of ["not-a-date", "2026-02-30", "2026-13-01T00:00:00Z"]) {
      expect(() => service.search({ query: "rolloutterm", asOf: invalid })).toThrow(
        /Invalid asOf value/
      );
      expect(() => service.listObservations({ asOf: invalid })).toThrow(
        /Invalid asOf value/
      );
      expect(() => service.getSessionBrief({ asOf: invalid })).toThrow(
        /Invalid asOf value/
      );
      expect(() =>
        readSessionBrief({ dbPath, projectRoot: tempDir, asOf: invalid })
      ).toThrow(/Invalid asOf value/);
    }

    service.close(true);
    const errors: string[] = [];
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errors.push(args.map(String).join(" "));
    });

    await handleMemoryCommand(
      "search",
      { "--db": dbPath, "--project": tempDir, "--as-of": "2026-02-30" },
      ["rolloutterm"]
    );
    expect(process.exitCode).toBe(1);
    expect(errors.join("\n")).toMatch(/Invalid/);

    process.exitCode = 0;
    errors.length = 0;
    await handleMemoryCommand("list", {
      "--db": dbPath,
      "--project": tempDir,
      "--as-of": "tomorrow",
    });
    expect(process.exitCode).toBe(1);
    expect(errors.join("\n")).toMatch(/Invalid/);

    process.exitCode = 0;
    errors.length = 0;
    await handleMemoryCommand("brief", {
      "--db": dbPath,
      "--project": tempDir,
      "--as-of": "2026-02-30",
    });
    expect(process.exitCode).toBe(1);
    expect(errors.join("\n")).toMatch(/Invalid/);
  });
});

describe("as-of through MCP", () => {
  let tempDir: string;
  let homeDir: string;
  let dbPath: string;
  let service: MemoryService;
  let server: ReturnType<typeof createMcpServer>;
  let client: Client;
  let previousHome: string | undefined;

  beforeEach(async () => {
    previousHome = process.env.MUNINN_HOME;
    tempDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "muninn-asof-mcp-"))
    );
    homeDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "muninn-asof-mcp-home-"))
    );
    process.env.MUNINN_HOME = homeDir;
    dbPath = path.join(tempDir, "memory.db");
    service = new MemoryService({ dbPath, projectRoot: tempDir });
    const v1 = service.saveObservation({
      category: "decision",
      title: "MCP v1",
      content: "mcpasofterm version one",
      topicKey: "mcp.asof",
    });
    const v2 = service.saveObservation({
      category: "decision",
      title: "MCP v2",
      content: "mcpasofterm version two",
      supersedes: "mcp.asof",
    });
    const v3 = service.saveObservation({
      category: "decision",
      title: "MCP v3",
      content: "mcpasofterm version three",
      supersedes: "mcp.asof",
    });
    service.db
      .prepare(
        "UPDATE observations SET created_at = ?, updated_at = ? WHERE id = ?"
      )
      .run("2026-01-01 00:00:01", "2026-02-01 00:00:00", v1.id);
    service.db
      .prepare(
        "UPDATE observations SET created_at = ?, updated_at = ? WHERE id = ?"
      )
      .run("2026-02-01 00:00:00", "2026-03-01 00:00:00", v2.id);
    service.db
      .prepare(
        "UPDATE observations SET created_at = ?, updated_at = ? WHERE id = ?"
      )
      .run("2026-03-01 00:00:00", "2026-03-01 00:00:00", v3.id);

    server = createMcpServer(service);
    const [t1, t2] = InMemoryTransport.createLinkedPair();
    await server.connect(t1);
    client = new Client(
      { name: "asof-mcp-client", version: "1.0.0" },
      { capabilities: {} }
    );
    await client.connect(t2);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    try {
      await client.close();
    } catch {
      // ignore
    }
    try {
      await server.close();
    } catch {
      // ignore
    }
    service.close(true);
    removeGlobalStore();
    if (previousHome === undefined) delete process.env.MUNINN_HOME;
    else process.env.MUNINN_HOME = previousHome;
    fs.rmSync(tempDir, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  });

  async function callTool(
    name: string,
    args: Record<string, unknown>
  ): Promise<{
    isError?: boolean;
    content: Array<{ type: string; text: string }>;
  }> {
    return (await client.callTool({ name, arguments: args })) as {
      isError?: boolean;
      content: Array<{ type: string; text: string }>;
    };
  }

  it("reconstructs search results and brief at asOf, including snake_case", async () => {
    const search = await callTool("muninn_search", {
      query: "mcpasofterm",
      asOf: "2026-02-15T00:00:00Z",
      explain: true,
    });
    expect(search.isError).toBeFalsy();
    const results = JSON.parse(search.content[0].text) as Array<
      Record<string, unknown>
    >;
    expect(results).toHaveLength(1);
    expect(results[0].title).toBe("MCP v2");
    expect(results[0].asOf).toBe("2026-02-15T00:00:00Z");
    expect(typeof results[0].score).toBe("number");
    expect(typeof results[0].bm25).toBe("number");
    expect(typeof results[0].keyBoost).toBe("number");
    expect(typeof results[0].recencyFactor).toBe("number");

    const snake = await callTool("muninn_search", {
      query: "mcpasofterm",
      as_of: "2026-01-15T00:00:00Z",
    });
    expect(snake.isError).toBeFalsy();
    const snakeResults = JSON.parse(snake.content[0].text) as Array<
      Record<string, unknown>
    >;
    expect(snakeResults.map((item) => item.title)).toEqual(["MCP v1"]);
    expect(snakeResults[0].asOf).toBe("2026-01-15T00:00:00Z");

    const brief = await callTool("muninn_bootstrap", {
      asOf: "2026-01-15T00:00:00Z",
    });
    expect(brief.isError).toBeFalsy();
    const markdown = brief.content[0].text;
    expect(markdown).toContain("MCP v1");
    expect(markdown).not.toContain("MCP v3");
    expect(markdown).toContain("As of: 2026-01-15T00:00:00Z");
  });

  it("returns a clear tool error for invalid asOf", async () => {
    const result = await callTool("muninn_search", {
      query: "mcpasofterm",
      asOf: "2026-02-30",
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/Invalid asOf value/);

    const brief = await callTool("muninn_bootstrap", {
      asOf: "not-a-date",
    });
    expect(brief.isError).toBe(true);
    expect(brief.content[0].text).toMatch(/Invalid asOf value/);
  });
});
