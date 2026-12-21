import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { MemoryService, readSessionBrief } from "../src/service/memory-service.js";
import { globalMemoryDbPath } from "../src/project/identity.js";
import { createMcpServer } from "../src/mcp/server.js";

function removeGlobalStore(): void {
  const globalPath = globalMemoryDbPath();
  for (const suffix of ["", "-wal", "-shm"]) {
    fs.rmSync(`${globalPath}${suffix}`, { force: true });
  }
}

function parseTags(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((value): value is string => typeof value === "string")
      : [];
  } catch {
    return [];
  }
}

describe("Scope precedence (service)", () => {
  let tempDir: string;
  let dbPath: string;
  let service: MemoryService;

  beforeEach(() => {
    removeGlobalStore();
    tempDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "muninn-scope-"))
    );
    dbPath = path.join(tempDir, "memory.db");
    service = new MemoryService({ dbPath, projectRoot: tempDir });
  });

  afterEach(() => {
    service.close(true);
    removeGlobalStore();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  function seedShadowPair() {
    const project = service.saveObservation({
      category: "decision",
      title: "Project shared heading",
      content: "Use the project heading for this repository. zzsharedonly",
      topicKey: "shared.scope",
    });
    const shadowedGlobal = service.saveObservation({
      category: "decision",
      title: "Global shared heading",
      content: "Use the global heading for every repository. zzglobalshadowunique",
      topicKey: "shared.scope",
      scope: "global",
    });
    const freeGlobal = service.saveObservation({
      category: "decision",
      title: "Global free heading",
      content: "Unrelated global preference.",
      topicKey: "global.only",
      scope: "global",
    });
    return { project, shadowedGlobal, freeGlobal };
  }

  it("hides a shadowed global from search, context and brief by default and annotates it when included", () => {
    const { project, shadowedGlobal, freeGlobal } = seedShadowPair();

    const searchDefault = service.search({
      query: "heading",
      includeGlobal: true,
    });
    expect(searchDefault.map((item) => item.id)).toContain(project.id);
    expect(searchDefault.map((item) => item.id)).toContain(freeGlobal.id);
    expect(searchDefault.map((item) => item.id)).not.toContain(shadowedGlobal.id);
    expect(searchDefault.find((item) => item.id === freeGlobal.id)?.shadowed).toBeUndefined();

    const searchWithShadowed = service.search({
      query: "heading",
      includeShadowed: true,
    });
    const shadowedResult = searchWithShadowed.find(
      (item) => item.id === shadowedGlobal.id
    );
    expect(shadowedResult?.shadowed).toBe(true);
    expect(shadowedResult?.shadowedBy).toBe(project.id);

    // Shadowing is based on the active project key, not on query overlap.
    expect(
      service.search({ query: "zzglobalshadowunique", includeGlobal: true })
    ).toHaveLength(0);
    const hiddenMatch = service.search({
      query: "zzglobalshadowunique",
      includeShadowed: true,
    });
    expect(hiddenMatch).toHaveLength(1);
    expect(hiddenMatch[0].shadowed).toBe(true);
    expect(hiddenMatch[0].shadowedBy).toBe(project.id);

    const contextDefault = service.getContext({ includeGlobal: true });
    expect(contextDefault.map((item) => item.id)).toContain(project.id);
    expect(contextDefault.map((item) => item.id)).toContain(freeGlobal.id);
    expect(contextDefault.map((item) => item.id)).not.toContain(shadowedGlobal.id);

    const contextWithShadowed = service.getContext({ includeShadowed: true });
    const shadowedContext = contextWithShadowed.find(
      (item) => item.id === shadowedGlobal.id
    );
    expect(shadowedContext?.shadowed).toBe(true);
    expect(shadowedContext?.shadowedBy).toBe(project.id);

    const briefDefault = service.getSessionBrief();
    expect(briefDefault.markdown).toContain("Global free heading");
    expect(briefDefault.markdown).not.toContain("Global shared heading");
    expect(
      briefDefault.globalObservations?.some((item) => item.id === shadowedGlobal.id)
    ).toBe(false);

    const briefAll = service.getSessionBrief({ includeShadowed: true });
    const shadowedBrief = briefAll.globalObservations?.find(
      (item) => item.id === shadowedGlobal.id
    );
    expect(shadowedBrief?.shadowed).toBe(true);
    expect(shadowedBrief?.shadowedBy).toBe(project.id);
    expect(briefAll.markdown).toContain("shadowed by project");

    const readOnlyDefault = readSessionBrief({ dbPath, projectRoot: tempDir });
    expect(readOnlyDefault.markdown).toContain("Global free heading");
    expect(readOnlyDefault.markdown).not.toContain("Global shared heading");
    const readOnlyAll = readSessionBrief({
      dbPath,
      projectRoot: tempDir,
      includeShadowed: true,
    });
    expect(readOnlyAll.markdown).toContain("Global shared heading");
    expect(readOnlyAll.markdown).toContain("shadowed by project");
    expect(
      readOnlyAll.globalObservations?.find(
        (item) => item.id === shadowedGlobal.id
      )?.shadowedBy
    ).toBe(project.id);
  });

  it("only shadows entries in the same category and keeps raw listings intact", () => {
    const projectDecision = service.saveObservation({
      category: "decision",
      title: "Cross category project",
      content: "sharedcategoryword",
      topicKey: "cross.category",
    });
    const globalConvention = service.saveObservation({
      category: "convention",
      title: "Cross category global",
      content: "sharedcategoryword",
      topicKey: "cross.category",
      scope: "global",
    });

    const results = service.search({
      query: "sharedcategoryword",
      includeGlobal: true,
    });
    expect(results.map((item) => item.id)).toContain(projectDecision.id);
    expect(results.map((item) => item.id)).toContain(globalConvention.id);
    expect(
      results.find((item) => item.id === globalConvention.id)?.shadowed
    ).toBeUndefined();

    // Raw list and history still show every entry without precedence filtering.
    const raw = service.listObservations({ scope: "all" });
    expect(raw.map((item) => item.id)).toContain(projectDecision.id);
    expect(raw.map((item) => item.id)).toContain(globalConvention.id);
    expect(raw.some((item) => item.shadowed)).toBe(false);
  });

  it("promotes a project entry to global preserving content and records provenance", () => {
    const source = service.saveObservation({
      category: "convention",
      title: "Promote this convention",
      content: "Keep\nthis text exactly.",
      topicKey: "promote.key",
      tags: ["alpha", "beta"],
    });

    const result = service.promoteObservation("promote.key", {
      reason: "share across repos",
    });
    expect(result.changed).toBe(true);
    expect(result.category).toBe("convention");
    expect(result.source.id).toBe(source.id);
    expect(result.superseded).toBeNull();
    expect(result.observation).toBeTruthy();
    const globalEntry = result.observation!;
    expect(globalEntry.scope).toBe("global");
    expect(globalEntry.title).toBe(source.title);
    expect(globalEntry.content).toBe(source.content);
    expect(globalEntry.agent).toBe("muninn-promote");
    expect(parseTags(globalEntry.tags)).toEqual([
      "alpha",
      "beta",
      `promoted-from: project:${source.id}`,
      "promote-reason: share across repos",
    ]);
    expect(globalEntry.status).toBe("active");

    const projectEntries = service.listObservations({
      scope: "project",
      key: "promote.key",
    });
    expect(projectEntries).toHaveLength(1);
    expect(projectEntries[0].id).toBe(source.id);
    expect(projectEntries[0].status).toBe("active");
    expect(projectEntries[0].title).toBe(source.title);
    expect(projectEntries[0].content).toBe(source.content);
    expect(parseTags(projectEntries[0].tags)).toEqual(["alpha", "beta"]);

    const globalHistory = service.getObservationHistory("promote.key", {
      scope: "global",
    });
    expect(globalHistory.entries.map((entry) => entry.id)).toEqual([globalEntry.id]);
    expect(globalHistory.entries[0].is_current).toBe(true);
  });

  it("supersedes the active global entry and builds a global v1 -> v2 chain", () => {
    const globalV1 = service.saveObservation({
      category: "decision",
      title: "Global v1",
      content: "Old global content.",
      topicKey: "promote.chain",
      scope: "global",
      tags: ["legacy"],
    });
    const source = service.saveObservation({
      category: "decision",
      title: "Project v2",
      content: "New project content.\nLine two.",
      topicKey: "promote.chain",
      tags: ["current"],
    });

    const result = service.promoteObservation("promote.chain");
    expect(result.changed).toBe(true);
    expect(result.superseded?.id).toBe(globalV1.id);
    const globalV2 = result.observation!;
    expect(globalV2.supersedes).toBe(globalV1.id);
    expect(globalV2.title).toBe(source.title);
    expect(globalV2.content).toBe(source.content);
    expect(parseTags(globalV2.tags)).toEqual([
      "current",
      `promoted-from: project:${source.id}`,
    ]);

    const history = service.getObservationHistory("promote.chain", {
      scope: "global",
    });
    expect(history.entries.map((entry) => entry.id)).toEqual([
      globalV1.id,
      globalV2.id,
    ]);
    expect(history.entries[0].status).toBe("superseded");
    expect(history.entries[0].superseded_by).toBe(globalV2.id);
    expect(history.entries[0].title).toBe("Global v1");
    expect(history.entries[0].content).toBe("Old global content.");
    expect(history.entries[1].status).toBe("active");
    expect(history.entries[1].supersedes).toBe(globalV1.id);

    const projectHistory = service.getObservationHistory("promote.chain", {
      scope: "project",
    });
    expect(projectHistory.entries.map((entry) => entry.id)).toEqual([source.id]);
    expect(projectHistory.entries[0].status).toBe("active");
  });

  it("is an informative no-op when the active global entry already matches", () => {
    const source = service.saveObservation({
      category: "discovery",
      title: "Idempotent promote",
      content: "Same body.",
      topicKey: "promote.idempotent",
      tags: ["one"],
    });
    const first = service.promoteObservation("promote.idempotent", {
      reason: "same reason",
    });
    expect(first.changed).toBe(true);

    const second = service.promoteObservation("promote.idempotent", {
      reason: "same reason",
    });
    expect(second.changed).toBe(false);
    expect(second.superseded).toBeNull();
    expect(second.observation?.id).toBe(first.observation?.id);
    expect(second.message).toMatch(/nothing to do/i);
    expect(parseTags(second.observation?.tags)).toContain(
      `promoted-from: project:${source.id}`
    );

    const history = service.getObservationHistory("promote.idempotent", {
      scope: "global",
    });
    expect(history.entries).toHaveLength(1);
  });

  it("reports clear errors for missing, duplicate and ambiguous entries", () => {
    expect(() => service.promoteObservation("missing.key")).toThrow(
      /No active project entry/
    );

    const decision = service.saveObservation({
      category: "decision",
      title: "Decision entry",
      content: "Decision body.",
      topicKey: "ambiguous.key",
    });
    service.saveObservation({
      category: "convention",
      title: "Convention entry",
      content: "Convention body.",
      topicKey: "ambiguous.key",
    });
    expect(() => service.promoteObservation("ambiguous.key")).toThrow(
      /--category/
    );
    const chosen = service.promoteObservation("ambiguous.key", {
      category: "decision",
    });
    expect(chosen.changed).toBe(true);
    expect(chosen.category).toBe("decision");
    expect(chosen.source.id).toBe(decision.id);

    // Two active project rows for the same (key, category) are a conflict.
    service.db
      .prepare(
        `INSERT INTO observations
           (id, project_id, category, title, content, topic_key, status, scope)
         VALUES (?, ?, ?, ?, ?, ?, 'active', 'project')`
      )
      .run(
        "dup-project-active",
        service.currentProject.id,
        "decision",
        "Duplicate active",
        "Duplicate body.",
        "ambiguous.key"
      );
    expect(() =>
      service.promoteObservation("ambiguous.key", { category: "decision" })
    ).toThrow(/Multiple active project entries/);

    // A global entry for the same key in another category is not mixed silently.
    service.saveObservation({
      category: "bugfix",
      title: "Other category global",
      content: "Global bugfix body.",
      topicKey: "other.category.key",
      scope: "global",
    });
    service.saveObservation({
      category: "decision",
      title: "Project decision",
      content: "Project decision body.",
      topicKey: "other.category.key",
    });
    expect(() => service.promoteObservation("other.category.key")).toThrow(
      /another category.*--category/s
    );
    const explicit = service.promoteObservation("other.category.key", {
      category: "decision",
    });
    expect(explicit.changed).toBe(true);
    expect(explicit.category).toBe("decision");

    // Two active global rows for the same (key, category) are a conflict.
    const conflictSource = service.saveObservation({
      category: "architecture",
      title: "Conflict project",
      content: "Conflict body.",
      topicKey: "global.conflict",
    });
    service.saveObservation({
      category: "architecture",
      title: "Global conflict v1",
      content: "Global conflict body.",
      topicKey: "global.conflict",
      scope: "global",
    });
    const globalDb = new Database(globalMemoryDbPath());
    try {
      const projectRow = globalDb
        .prepare<[], { project_id: string }>(
          "SELECT project_id FROM observations WHERE scope = 'global' LIMIT 1"
        )
        .get();
      globalDb
        .prepare(
          `INSERT INTO observations
             (id, project_id, category, title, content, topic_key, status, scope)
           VALUES (?, ?, ?, ?, ?, ?, 'active', 'global')`
        )
        .run(
          "dup-global-active",
          projectRow?.project_id ?? "global-project",
          "architecture",
          "Global conflict v2",
          "Second global conflict body.",
          "global.conflict"
        );
    } finally {
      globalDb.close();
    }
    expect(() =>
      service.promoteObservation("global.conflict", {
        category: "architecture",
      })
    ).toThrow(/Multiple active global entries/);
    expect(conflictSource.id).toBeTruthy();
  });
});

describe("Scope precedence (MCP)", () => {
  let tempDir: string;
  let dbPath: string;
  let service: MemoryService;
  let server: ReturnType<typeof createMcpServer>;
  let client: Client;
  let clientTransport: InMemoryTransport;
  let serverTransport: InMemoryTransport;

  beforeEach(async () => {
    removeGlobalStore();
    tempDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "muninn-scope-mcp-"))
    );
    dbPath = path.join(tempDir, "memory.db");
    service = new MemoryService({ dbPath, projectRoot: tempDir });
    server = createMcpServer(service);

    const [t1, t2] = InMemoryTransport.createLinkedPair();
    serverTransport = t1;
    clientTransport = t2;
    await server.connect(serverTransport);
    client = new Client(
      { name: "scope-mcp-client", version: "1.0.0" },
      { capabilities: {} }
    );
    await client.connect(clientTransport);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    try {
      await client.close();
    } catch {
      // ignore close errors
    }
    try {
      await server.close();
    } catch {
      // ignore close errors
    }
    service.close(true);
    removeGlobalStore();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  async function callTool<T>(
    name: string,
    args: Record<string, unknown>
  ): Promise<T> {
    const result = (await client.callTool({ name, arguments: args })) as {
      content: Array<{ type: string; text: string }>;
      isError?: boolean;
    };
    expect(result.isError).toBeFalsy();
    return JSON.parse(result.content[0].text) as T;
  }

  it("excludes shadowed globals by default and returns them marked with includeShadowed", async () => {
    const project = service.saveObservation({
      category: "decision",
      title: "MCP project entry",
      content: "shared mcpword from project",
      topicKey: "mcp.scope",
    });
    const shadowed = service.saveObservation({
      category: "decision",
      title: "MCP shadowed global",
      content: "shared mcpword from global",
      topicKey: "mcp.scope",
      scope: "global",
    });

    const defaultResults = await callTool<
      Array<{ id: string; title: string; shadowed?: boolean }>
    >("muninn_search", { query: "mcpword", includeGlobal: true });
    expect(defaultResults.map((item) => item.id)).toContain(project.id);
    expect(defaultResults.map((item) => item.id)).not.toContain(shadowed.id);

    const allScopesResults = await callTool<
      Array<{
        id: string;
        title: string;
        shadowed?: boolean;
        shadowedBy?: string;
      }>
    >("muninn_search", { query: "mcpword", includeShadowed: true });
    const marked = allScopesResults.find((item) => item.id === shadowed.id);
    expect(marked?.shadowed).toBe(true);
    expect(marked?.shadowedBy).toBe(project.id);

    const snakeResults = await callTool<
      Array<{ id: string; shadowed?: boolean; shadowedBy?: string }>
    >("muninn_search", { query: "mcpword", include_shadowed: true });
    expect(snakeResults.find((item) => item.id === shadowed.id)?.shadowedBy).toBe(
      project.id
    );

    const defaultContext = await callTool<
      Array<{ id: string; shadowed?: boolean }>
    >("muninn_context", { includeGlobal: true });
    expect(defaultContext.map((item) => item.id)).toContain(project.id);
    expect(defaultContext.map((item) => item.id)).not.toContain(shadowed.id);

    const shadowedContext = await callTool<
      Array<{ id: string; shadowed?: boolean; shadowedBy?: string }>
    >("muninn_context", { includeShadowed: true });
    const markedContext = shadowedContext.find((item) => item.id === shadowed.id);
    expect(markedContext?.shadowed).toBe(true);
    expect(markedContext?.shadowedBy).toBe(project.id);
  });
});
