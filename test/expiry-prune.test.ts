import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { MemoryService, readSessionBrief } from "../src/service/memory-service.js";
import { handleMemoryCommand } from "../src/commands/memory.js";
import { handleDoctorCommand } from "../src/commands/doctor.js";
import { createMcpServer } from "../src/mcp/server.js";
import { parseArgs } from "../src/cli.js";
import { globalMemoryDbPath, memoryDbPath, resolveProjectContext } from "../src/project/identity.js";

function removeGlobalStore(): void {
  const globalPath = globalMemoryDbPath();
  for (const suffix of ["", "-wal", "-shm"]) {
    fs.rmSync(`${globalPath}${suffix}`, { force: true });
  }
}

describe("expired observations: filtering, prune and doctor", () => {
  let tempDir: string;
  let dbPath: string;
  let service: MemoryService;

  beforeEach(() => {
    removeGlobalStore();
    tempDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "muninn-expiry-"))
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
      // already closed by a test
    }
    removeGlobalStore();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  function seedExpiredAndLive(): {
    expired: ReturnType<MemoryService["saveObservation"]>;
    live: ReturnType<MemoryService["saveObservation"]>;
  } {
    const expired = service.saveObservation({
      category: "decision",
      title: "Expired decision expiryterm",
      content: "expiryterm expired body expiredsearchword",
      topicKey: "expiry.expired",
      importance: 4,
      expiresAt: "2020-01-01T00:00:00Z",
    });
    const live = service.saveObservation({
      category: "decision",
      title: "Live decision expiryterm",
      content: "expiryterm live body",
      topicKey: "expiry.live",
      importance: 5,
      expiresAt: "2099-01-01T00:00:00Z",
    });
    return { expired, live };
  }

  it("search defaults to excluding expired observations and honors includeExpired everywhere", async () => {
    const { expired, live } = seedExpiredAndLive();
    service.saveObservation({
      category: "decision",
      title: "Expired global expiryterm",
      content: "expiryterm global expired body",
      topicKey: "expiry.global",
      scope: "global",
      expiresAt: "2020-01-01T00:00:00Z",
    });
    service.saveObservation({
      category: "decision",
      title: "Live global expiryterm",
      content: "expiryterm global live body",
      topicKey: "expiry.global.live",
      scope: "global",
      expiresAt: "2099-01-01T00:00:00Z",
    });

    const defaultSearch = service.search({
      query: "expiryterm",
      includeGlobal: true,
      now: Date.parse("2026-01-01T00:00:00Z"),
    });
    expect(defaultSearch.map((result) => result.id)).toContain(live.id);
    expect(defaultSearch.map((result) => result.id)).not.toContain(expired.id);
    expect(
      defaultSearch.some((result) => result.title.includes("expired"))
    ).toBe(false);

    const includedSearch = service.search({
      query: "expiryterm",
      includeGlobal: true,
      includeExpired: true,
      now: Date.parse("2026-01-01T00:00:00Z"),
    });
    expect(includedSearch.map((result) => result.id)).toContain(expired.id);
    expect(
      includedSearch.some((result) => result.title === "Expired global expiryterm")
    ).toBe(true);

    const defaultList = service.listObservations({
      scope: "all",
      now: Date.parse("2026-01-01T00:00:00Z"),
    });
    expect(defaultList.map((entry) => entry.id)).toContain(live.id);
    expect(defaultList.map((entry) => entry.id)).not.toContain(expired.id);
    expect(
      defaultList.some((entry) => entry.title === "Expired global expiryterm")
    ).toBe(false);

    const includedList = service.listObservations({
      scope: "all",
      includeExpired: true,
      now: Date.parse("2026-01-01T00:00:00Z"),
    });
    expect(includedList.map((entry) => entry.id)).toContain(expired.id);
    expect(
      includedList.some((entry) => entry.title === "Expired global expiryterm")
    ).toBe(true);

    const context = service.getContext({
      now: Date.parse("2026-01-01T00:00:00Z"),
    });
    expect(context.map((entry) => entry.id)).toContain(live.id);
    expect(context.map((entry) => entry.id)).not.toContain(expired.id);
    const contextIncluded = service.getContext({
      includeExpired: true,
      now: Date.parse("2026-01-01T00:00:00Z"),
    });
    expect(contextIncluded.map((entry) => entry.id)).toContain(expired.id);

    const brief = service.getSessionBrief({
      now: Date.parse("2026-01-01T00:00:00Z"),
    });
    expect(brief.markdown).toContain("Live decision expiryterm");
    expect(brief.markdown).not.toContain("Expired decision expiryterm");
    expect(brief.markdown).not.toContain("Expired global expiryterm");
    const decisions = brief.activeDecisions.keyed.flatMap(
      (group) => group.decisions
    );
    expect(decisions.map((entry) => entry.id)).toContain(live.id);
    expect(decisions.map((entry) => entry.id)).not.toContain(expired.id);
    expect(
      brief.recentActivity.map((entry) => entry.id)
    ).not.toContain(expired.id);
    expect(
      brief.globalObservations?.some(
        (entry) => entry.title === "Expired global expiryterm"
      )
    ).toBe(false);
    expect(brief.counts.observations).toBe(1);

    const briefIncluded = service.getSessionBrief({
      includeExpired: true,
      now: Date.parse("2026-01-01T00:00:00Z"),
    });
    expect(briefIncluded.markdown).toContain("Expired decision expiryterm");
    expect(briefIncluded.markdown).toContain("Expired global expiryterm");
    expect(
      briefIncluded.activeDecisions.keyed
        .flatMap((group) => group.decisions)
        .map((entry) => entry.id)
    ).toContain(expired.id);

    const readonlyBrief = readSessionBrief({
      dbPath,
      projectRoot: tempDir,
      now: Date.parse("2026-01-01T00:00:00Z"),
    });
    expect(readonlyBrief.markdown).not.toContain("Expired decision expiryterm");
    const readonlyIncluded = readSessionBrief({
      dbPath,
      projectRoot: tempDir,
      includeExpired: true,
      now: Date.parse("2026-01-01T00:00:00Z"),
    });
    expect(readonlyIncluded.markdown).toContain("Expired decision expiryterm");

    const kernel = service.getKernel({
      budget: 2000,
      now: Date.parse("2026-01-01T00:00:00Z"),
    });
    expect(kernel.entries.map((entry) => entry.id)).toContain(live.id);
    expect(kernel.entries.map((entry) => entry.id)).not.toContain(expired.id);
    expect(kernel.omittedExpired).toBe(2);
    expect(kernel.markdown).toContain("omittedExpired=2");
    expect(kernel.markdown).toContain(
      "_Warning: 2 expired observation(s) omitted._"
    );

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
      { "--db": dbPath, "--project": tempDir, "--json": true },
      ["expiryterm"]
    );
    const searchDefault = JSON.parse(logs[logs.length - 1]!) as Array<{
      id: string;
    }>;
    expect(searchDefault.map((entry) => entry.id)).not.toContain(expired.id);

    logs.length = 0;
    await handleMemoryCommand(
      "search",
      {
        "--db": dbPath,
        "--project": tempDir,
        "--include-expired": true,
        "--json": true,
      },
      ["expiryterm"]
    );
    const searchIncluded = JSON.parse(logs[logs.length - 1]!) as Array<{
      id: string;
    }>;
    expect(searchIncluded.map((entry) => entry.id)).toContain(expired.id);

    logs.length = 0;
    await handleMemoryCommand(
      "list",
      { "--db": dbPath, "--project": tempDir, "--json": true },
      []
    );
    const listDefault = JSON.parse(logs[logs.length - 1]!) as Array<{
      id: string;
    }>;
    expect(listDefault.map((entry) => entry.id)).not.toContain(expired.id);

    logs.length = 0;
    await handleMemoryCommand(
      "list",
      {
        "--db": dbPath,
        "--project": tempDir,
        "--include-expired": true,
        "--json": true,
      },
      []
    );
    const listIncluded = JSON.parse(logs[logs.length - 1]!) as Array<{
      id: string;
      importance: number;
      expiresAt: string;
    }>;
    expect(listIncluded.map((entry) => entry.id)).toContain(expired.id);
    expect(
      listIncluded.find((entry) => entry.id === expired.id)
    ).toMatchObject({ importance: 4, expiresAt: "2020-01-01T00:00:00.000Z" });

    logs.length = 0;
    await handleMemoryCommand(
      "brief",
      {
        "--db": dbPath,
        "--project": tempDir,
        "--json": true,
      },
      []
    );
    const briefDefaultJson = JSON.parse(logs[logs.length - 1]!) as {
      markdown: string;
      counts: { observations: number };
    };
    expect(briefDefaultJson.markdown).not.toContain(
      "Expired decision expiryterm"
    );
    expect(briefDefaultJson.counts.observations).toBe(1);

    logs.length = 0;
    await handleMemoryCommand(
      "brief",
      {
        "--db": dbPath,
        "--project": tempDir,
        "--include-expired": true,
        "--json": true,
      },
      []
    );
    const briefIncludedJson = JSON.parse(logs[logs.length - 1]!) as {
      markdown: string;
    };
    expect(briefIncludedJson.markdown).toContain("Expired decision expiryterm");

    logs.length = 0;
    await handleMemoryCommand(
      "kernel",
      { "--db": dbPath, "--project": tempDir, "--json": true },
      []
    );
    const kernelJson = JSON.parse(logs[logs.length - 1]!) as {
      omittedExpired: number;
      entries: Array<{ id: string }>;
      truncated: boolean;
    };
    expect(kernelJson.omittedExpired).toBe(2);
    expect(kernelJson.entries.map((entry) => entry.id)).toContain(live.id);
    expect(kernelJson.entries.map((entry) => entry.id)).not.toContain(expired.id);
    expect(errors).toEqual([]);
  });

  it("supports includeExpired over MCP search and bootstrap", async () => {
    const { expired, live } = seedExpiredAndLive();
    const server = createMcpServer(service);
    const [serverTransport, clientTransport] =
      InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client(
      { name: "expiry-mcp-client", version: "1.0.0" },
      { capabilities: {} }
    );
    await client.connect(clientTransport);
    try {
      const call = async (name: string, args: Record<string, unknown>) => {
        const result = (await client.callTool({ name, arguments: args })) as {
          content: Array<{ type: string; text: string }>;
          isError?: boolean;
        };
        expect(result.isError).toBeFalsy();
        return result.content[0]!.text;
      };

      const hidden = JSON.parse(
        await call("muninn_search", { query: "expiryterm" })
      ) as Array<{ id: string }>;
      expect(hidden.map((entry) => entry.id)).toEqual([live.id]);

      const shown = JSON.parse(
        await call("muninn_search", {
          query: "expiryterm",
          include_expired: true,
        })
      ) as Array<{ id: string }>;
      expect(shown.map((entry) => entry.id)).toContain(expired.id);

      const hiddenBrief = await call("muninn_bootstrap", {
        now: "2026-01-01T00:00:00Z",
      });
      expect(hiddenBrief).not.toContain("Expired decision expiryterm");
      const shownBrief = await call("muninn_bootstrap", {
        includeExpired: true,
        now: "2026-01-01T00:00:00Z",
      });
      expect(shownBrief).toContain("Expired decision expiryterm");
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("prunes expired observations transactionally, idempotently and via CLI flags", async () => {
    const { expired, live } = seedExpiredAndLive();
    service.saveObservation({
      category: "discovery",
      title: "Expired linked discovery",
      content: "expiredlinkword linked",
      symbols: ["src/linked.ts"],
      expiresAt: "2021-01-01T00:00:00Z",
    });

    expect(parseArgs(["memory", "prune", "--expired", "--dry-run"])["--dry-run"]).toBe(
      true
    );
    expect(parseArgs(["memory", "prune", "--expired"])["--expired"]).toBe(true);

    const candidatesBefore = service.findExpiredObservations();
    expect(candidatesBefore.map((entry) => entry.id)).toContain(expired.id);
    expect(candidatesBefore).toHaveLength(2);

    const dryRun = service.pruneExpiredObservations({ dryRun: true });
    expect(dryRun).toMatchObject({ dryRun: true, matched: 2, deleted: 0 });
    expect(dryRun.observations.map((entry) => entry.id)).toContain(expired.id);
    expect(
      service.db
        .prepare<[], { n: number }>("SELECT COUNT(*) AS n FROM observations")
        .get()!.n
    ).toBe(3);

    const pruned = service.pruneExpiredObservations();
    expect(pruned).toMatchObject({ dryRun: false, matched: 2, deleted: 2 });
    expect(
      service.db
        .prepare<[string], { n: number }>(
          "SELECT COUNT(*) AS n FROM observations WHERE id = ?"
        )
        .get(expired.id)!.n
    ).toBe(0);
    expect(
      service.db
        .prepare<[string], { n: number }>(
          "SELECT COUNT(*) AS n FROM observations WHERE id = ?"
        )
        .get(live.id)!.n
    ).toBe(1);
    expect(
      service.db
        .prepare<[], { n: number }>(
          "SELECT COUNT(*) AS n FROM observation_entities oe JOIN observations o ON o.id = oe.observation_id WHERE o.id != ?"
        )
        .get(live.id)!.n
    ).toBe(0);
    expect(
      service.db
        .prepare<[], { n: number }>(
          "SELECT COUNT(*) AS n FROM observations_fts WHERE observations_fts MATCH 'expiredsearchword'"
        )
        .get()!.n
    ).toBe(0);

    const second = service.pruneExpiredObservations();
    expect(second).toMatchObject({ matched: 0, deleted: 0, observations: [] });

    service.saveObservation({
      category: "decision",
      title: "CLI expired entry",
      content: "cliexpiredword",
      expiresAt: "2020-06-01T00:00:00Z",
    });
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
      "prune",
      { "--db": dbPath, "--project": tempDir, "--expired": true, "--dry-run": true, "--json": true },
      []
    );
    expect(process.exitCode ?? 0).toBe(0);
    const dryJson = JSON.parse(logs[logs.length - 1]!) as {
      dryRun: boolean;
      matched: number;
      deleted: number;
      observations: Array<{ id: string }>;
    };
    expect(dryJson).toMatchObject({ dryRun: true, matched: 1, deleted: 0 });
    expect(dryJson.observations[0]!.id).toBeTruthy();

    logs.length = 0;
    await handleMemoryCommand(
      "prune",
      { "--db": dbPath, "--project": tempDir, "--expired": true, "--json": true },
      []
    );
    const prunedJson = JSON.parse(logs[logs.length - 1]!) as {
      dryRun: boolean;
      matched: number;
      deleted: number;
    };
    expect(prunedJson).toMatchObject({ dryRun: false, matched: 1, deleted: 1 });

    logs.length = 0;
    await handleMemoryCommand(
      "prune",
      { "--db": dbPath, "--project": tempDir, "--expired": true, "--json": true },
      []
    );
    const repeatJson = JSON.parse(logs[logs.length - 1]!) as {
      matched: number;
      deleted: number;
    };
    expect(repeatJson).toMatchObject({ matched: 0, deleted: 0 });

    process.exitCode = 0;
    await handleMemoryCommand(
      "prune",
      { "--db": dbPath, "--project": tempDir, "--json": true },
      []
    );
    expect(process.exitCode).toBe(1);
    expect(errors.join("\n")).toContain("--expired");
  });

  it("doctor reports expired_observations with count and hint and is clean after prune", async () => {
    service.close(true);
    const context = resolveProjectContext({ explicitRoot: tempDir });
    const portable = memoryDbPath(context.uid);
    const portableService = new MemoryService({
      dbPath: portable,
      projectRoot: tempDir,
    });
    const expired = portableService.saveObservation({
      category: "decision",
      title: "Doctor expired decision",
      content: "doctor expired body",
      expiresAt: "2020-01-01T00:00:00Z",
    });
    portableService.close(true);

    const logs: string[] = [];
    const errors: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    });
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errors.push(args.map(String).join(" "));
    });

    await handleDoctorCommand({ "--project": tempDir, "--json": true });
    expect(process.exitCode ?? 0).toBe(0);
    const payload = JSON.parse(logs[logs.length - 1]!) as {
      expiredObservations: {
        ok: boolean;
        type: string;
        count: number;
        ids: string[];
        hint: string | null;
      };
      warnings: string[];
    };
    expect(payload.expiredObservations).toMatchObject({
      ok: false,
      type: "expired_observations",
      count: 1,
      ids: [expired.id],
    });
    expect(payload.expiredObservations.hint).toContain(
      "muninn memory prune --expired"
    );
    expect(
      payload.warnings.some(
        (warning) =>
          warning.includes("expired_observations") &&
          warning.includes(expired.id) &&
          warning.includes("muninn memory prune --expired")
      )
    ).toBe(true);

    logs.length = 0;
    await handleDoctorCommand({ "--project": tempDir });
    const text = logs.join("\n");
    expect(text).toContain("Expired observations");
    expect(text).toContain("Doctor expired decision");
    expect(text).toContain("muninn memory prune --expired");

    logs.length = 0;
    await handleMemoryCommand(
      "prune",
      { "--project": tempDir, "--expired": true, "--json": true },
      []
    );
    expect(process.exitCode ?? 0).toBe(0);

    logs.length = 0;
    await handleDoctorCommand({ "--project": tempDir, "--json": true });
    expect(process.exitCode ?? 0).toBe(0);
    const clean = JSON.parse(logs[logs.length - 1]!) as {
      expiredObservations: {
        ok: boolean;
        count: number;
        hint: string | null;
      };
      warnings: string[];
    };
    expect(clean.expiredObservations).toMatchObject({
      ok: true,
      count: 0,
      hint: null,
    });
    expect(
      clean.warnings.some((warning) => warning.includes("expired_observations"))
    ).toBe(false);
    expect(errors).toEqual([]);
  });
});
