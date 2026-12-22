import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { indexProject } from "../src/graph/index.js";
import { MemoryService } from "../src/service/memory-service.js";
import { createMcpServer } from "../src/mcp/server.js";
import { handleMemoryCommand } from "../src/commands/memory.js";

function writeProject(root: string): void {
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "src", "pwa.js"),
    [
      "export function registerPwa() { return true; }",
      "export function isProductionBuild() { return false; }",
      "",
    ].join("\n")
  );
  fs.writeFileSync(
    path.join(root, "src", "dup-a.ts"),
    "export function sharedHandler(): number { return 1; }\n"
  );
  fs.writeFileSync(
    path.join(root, "src", "dup-b.ts"),
    "export function sharedHandler(): number { return 2; }\n"
  );
}

describe("symbols validation on memory save", () => {
  let tempDir: string;
  let service: MemoryService;

  beforeEach(async () => {
    tempDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "muninn-symbol-validation-"))
    );
    writeProject(tempDir);
    service = new MemoryService({ dbPath: ":memory:", projectRoot: tempDir });
    await indexProject(service, { mode: "full" });
  });

  afterEach(() => {
    service.close(true);
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  function counts(): { observations: number; entities: number; links: number } {
    const count = (table: string): number =>
      service.db
        .prepare<[], { n: number }>(`SELECT count(*) AS n FROM ${table}`)
        .get()?.n ?? 0;
    return {
      observations: count("observations"),
      entities: count("entities"),
      links: count("observation_entities"),
    };
  }

  it("accepts bare names that resolve to exactly one indexed symbol", () => {
    const obs = service.saveObservation({
      category: "decision",
      title: "PWA helpers",
      content: "registerPwa and isProductionBuild are the PWA entry points.",
      symbols: ["registerPwa", "isProductionBuild"],
    });

    const byIdentifier = new Map(
      obs.entities.map((entity) => [entity.identifier, entity])
    );
    expect(byIdentifier.get("src/pwa.js::registerPwa")).toMatchObject({
      file_path: "src/pwa.js",
      entity_type: "function",
    });
    expect(byIdentifier.get("src/pwa.js::isProductionBuild")).toMatchObject({
      file_path: "src/pwa.js",
      entity_type: "function",
    });
    expect(
      service.db
        .prepare<[], { n: number }>(
          "SELECT count(*) AS n FROM entities WHERE file_path = 'unknown' OR trim(file_path) = '' OR file_path IS NULL"
        )
        .get()?.n
    ).toBe(0);
  });

  it("rejects an unresolvable bare string before writing anything", () => {
    const before = counts();

    expect(() =>
      service.saveObservation({
        category: "decision",
        title: "Ghost symbol",
        content: "Should not be persisted.",
        symbols: ["definitelyNotIndexed"],
      })
    ).toThrow(/does not resolve/i);

    expect(() =>
      service.saveObservation({
        category: "decision",
        title: "Ghost symbol 2",
        content: "Also should not fail with a different message.",
        symbols: ["definitelyNotIndexed"],
      })
    ).toThrow(/name, filePath, type/);

    expect(counts()).toEqual(before);
    expect(before).toEqual({ observations: 0, entities: 0, links: 0 });
  });

  it("rejects an ambiguous bare string with the candidate matches", () => {
    const before = counts();

    let message = "";
    try {
      service.saveObservation({
        category: "decision",
        title: "Ambiguous symbol",
        content: "Should not be persisted.",
        symbols: ["sharedHandler"],
      });
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }

    expect(message).toMatch(/ambiguous/i);
    expect(message).toContain("src/dup-a.ts::sharedHandler");
    expect(message).toContain("src/dup-b.ts::sharedHandler");
    expect(message).toContain("{ name, filePath, type }");
    expect(message).toContain("file::name");
    expect(counts()).toEqual(before);
  });

  it("keeps accepting objects, file::name strings, file paths, and uniquely resolvable name-only objects", () => {
    const obs = service.saveObservation({
      category: "architecture",
      title: "Canonical symbol forms",
      content: "Objects, file::name and file paths remain supported.",
      symbols: [
        { name: "registerPwa", filePath: "src/pwa.js", type: "function" },
        "src/pwa.js::isProductionBuild",
        "src/pwa.js",
        { name: "sharedHandler", filePath: "src/dup-a.ts", type: "function" },
      ],
    });

    const identifiers = obs.entities.map((entity) => entity.identifier).sort();
    expect(identifiers).toEqual([
      "src/dup-a.ts::sharedHandler",
      "src/pwa.js",
      "src/pwa.js::isProductionBuild",
      "src/pwa.js::registerPwa",
    ]);

    const nameOnly = service.saveObservation({
      category: "discovery",
      title: "Name-only object resolves uniquely",
      content: "The object still resolves through the indexed graph.",
      symbols: [{ name: "registerPwa" }],
    });
    expect(nameOnly.entities[0]).toMatchObject({
      identifier: "src/pwa.js::registerPwa",
      file_path: "src/pwa.js",
      entity_type: "function",
    });
  });

  it("rejects objects without a concrete file path and malformed file::name inputs", () => {
    const before = counts();

    expect(() =>
      service.saveObservation({
        category: "decision",
        title: "Orphan object",
        content: "No file path and no indexed match.",
        symbols: [{ name: "unresolvableNameOnly" }],
      })
    ).toThrow(/does not resolve/i);

    expect(() =>
      service.saveObservation({
        category: "decision",
        title: "Unknown path object",
        content: "Explicit placeholder path.",
        symbols: [{ name: "registerPwa", filePath: "unknown" }],
      })
    ).toThrow(/filePath/);

    expect(() =>
      service.saveObservation({
        category: "decision",
        title: "Malformed file::name",
        content: "Missing file part.",
        symbols: ["::registerPwa"],
      })
    ).toThrow(/file::name/);

    expect(counts()).toEqual(before);
  });

  it("also validates symbols on linkSymbol before creating links", () => {
    const obs = service.saveObservation({
      category: "decision",
      title: "Link target",
      content: "Base observation without symbols.",
    });
    const before = counts();

    expect(() =>
      service.linkSymbol(obs.id, "definitelyNotIndexed")
    ).toThrow(/does not resolve/i);
    expect(counts()).toEqual(before);

    const linked = service.linkSymbol(obs.id, "registerPwa");
    expect(linked.entity).toMatchObject({
      identifier: "src/pwa.js::registerPwa",
      file_path: "src/pwa.js",
      entity_type: "function",
    });
  });

  it("returns a structured MCP error and writes nothing for an unresolvable symbol", async () => {
    const server = createMcpServer(service);
    const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client(
      { name: "symbol-validation-test", version: "1.0.0" },
      { capabilities: {} }
    );
    await client.connect(clientTransport);
    const before = counts();

    try {
      const result = (await client.callTool({
        name: "muninn_save",
        arguments: {
          category: "decision",
          title: "MCP ghost symbol",
          content: "Should fail without writing.",
          symbols: ["definitelyNotIndexed"],
        },
      })) as { isError?: boolean; content: Array<{ text: string }> };

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toMatch(/^Error:/);
      expect(result.content[0].text).toMatch(/does not resolve/i);
      expect(result.content[0].text).toContain("{ name, filePath, type }");
      expect(result.content[0].text).toContain("file::name");
      expect(counts()).toEqual(before);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("fails the CLI save with exit code 1 and writes nothing for an unresolvable symbol", async () => {
    const dbPath = path.join(tempDir, "cli-symbols.db");
    const cliService = new MemoryService({ dbPath, projectRoot: tempDir });
    await indexProject(cliService, { mode: "full" });
    cliService.close(true);

    let logs: string[] = [];
    let errors: string[] = [];
    const logSpy = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    });
    const errorSpy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errors.push(args.map(String).join(" "));
    });
    process.exitCode = 0;

    try {
      await handleMemoryCommand("save", {
        "--db": dbPath,
        "--project": tempDir,
        "--category": "decision",
        "--title": "CLI ghost save",
        "--content": "No writes on failure.",
        "--symbols": "definitelyNotIndexed",
      });

      expect(process.exitCode).toBe(1);
      expect(errors.join("\n")).toMatch(/does not resolve/i);
      expect(errors.join("\n")).toContain("{ name, filePath, type }");

      const check = new MemoryService({ dbPath, projectRoot: tempDir });
      try {
        expect(
          check.db
            .prepare<[], { n: number }>("SELECT count(*) AS n FROM observations")
            .get()?.n
        ).toBe(0);
        expect(
          check.db
            .prepare<[], { n: number }>("SELECT count(*) AS n FROM entities")
            .get()?.n
        ).toBe(0);
      } finally {
        check.close(true);
      }

      logs = [];
      errors = [];
      process.exitCode = 0;
      await handleMemoryCommand("save", {
        "--db": dbPath,
        "--project": tempDir,
        "--category": "decision",
        "--title": "CLI canonical save",
        "--content": "Resolvable bare name and file::name work.",
        "--symbols": "registerPwa,src/pwa.js::isProductionBuild",
        "--json": true,
      });

      expect(process.exitCode).toBe(0);
      const payload = JSON.parse(logs[logs.length - 1]!) as {
        entities: Array<{ identifier: string; file_path: string }>;
      };
      expect(payload.entities.map((entity) => entity.identifier).sort()).toEqual([
        "src/pwa.js::isProductionBuild",
        "src/pwa.js::registerPwa",
      ]);
      expect(payload.entities.every((entity) => entity.file_path === "src/pwa.js")).toBe(
        true
      );
    } finally {
      logSpy.mockRestore();
      errorSpy.mockRestore();
      process.exitCode = 0;
    }
  });
});
