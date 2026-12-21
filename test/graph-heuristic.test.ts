import { describe, it, expect, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { extractFile } from "../src/graph/extractor.js";
import type { ExtractedFile } from "../src/graph/types.js";
import { MemoryService } from "../src/service/memory-service.js";
import {
  findSymbol,
  getEdges,
  getImpact,
  indexProject,
  lookupSymbol,
} from "../src/graph/index.js";
import { handleGraphCommand } from "../src/commands/graph.js";

const roots: string[] = [];

function tempRoot(prefix: string): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  roots.push(root);
  return root;
}

function writeTree(root: string, files: Record<string, string>): void {
  for (const [relativePath, content] of Object.entries(files)) {
    const absolutePath = path.join(root, relativePath);
    fs.mkdirSync(path.dirname(absolutePath), { recursive: true });
    fs.writeFileSync(absolutePath, content);
  }
}

function qualified(file: ExtractedFile, name: string): string {
  const symbol = file.symbols.find((entry) => entry.name === name);
  if (!symbol?.qualified) throw new Error(`Missing symbol ${name}`);
  return symbol.qualified;
}

afterEach(() => {
  while (roots.length > 0) {
    fs.rmSync(roots.pop()!, { recursive: true, force: true });
  }
  vi.restoreAllMocks();
  process.exitCode = 0;
});

describe("Tier C Swift and Kotlin extraction", () => {
  it("indexes Swift structs, return types, async and multiline signatures", () => {
    const file = extractFile(
      "Sources/Touch.swift",
      [
        "/// Payload docs log (ignored",
        "public struct TouchPayload: Sendable {",
        "    public let x: Double",
        "    public func encode(x: Double) -> Data {",
        "        return formatTouch(x)",
        "    }",
        "    public func fetch(",
        "        id: Int,",
        "        name: String",
        "    ) async throws -> String {",
        "        return loadRecord(id, name)",
        "    }",
        "}",
        "final class Helper {",
        "    static func transform(",
        "        value: Int",
        "    ) -> Int {",
        "        return value + 1",
        "    }",
        "    func run() {",
        "        _ = Self.transform(value: 1)",
        "    }",
        "}",
      ].join("\n")
    );

    const payload = file.symbols.find((symbol) => symbol.name === "TouchPayload");
    expect(payload).toMatchObject({ kind: "struct", startLine: 2, endLine: 13 });
    const encode = file.symbols.find((symbol) => symbol.name === "encode");
    expect(encode).toMatchObject({
      kind: "method",
      parentName: "TouchPayload",
      startLine: 4,
      endLine: 6,
    });
    const fetch = file.symbols.find((symbol) => symbol.name === "fetch");
    expect(fetch).toMatchObject({
      kind: "method",
      parentName: "TouchPayload",
      startLine: 7,
      endLine: 12,
    });
    expect(fetch?.signature).toContain("func fetch");
    expect(fetch?.signature).toContain("async");
    const transform = file.symbols.find((symbol) => symbol.name === "transform");
    expect(transform).toMatchObject({
      parentName: "Helper",
      startLine: 15,
      endLine: 19,
    });

    const encodeQualified = qualified(file, "encode");
    expect(
      file.edges
        .filter((edge) => edge.kind === "calls" && edge.src === encodeQualified)
        .map((edge) => [edge.target, edge.line])
    ).toEqual([["formatTouch", 5]]);
    const fetchQualified = qualified(file, "fetch");
    expect(
      file.edges
        .filter((edge) => edge.kind === "calls" && edge.src === fetchQualified)
        .map((edge) => [edge.target, edge.line])
    ).toEqual([["loadRecord", 11]]);
  });

  it("indexes Kotlin multiline and expression-bodied functions", () => {
    const file = extractFile(
      "src/Codec.kt",
      [
        "package demo",
        "",
        "object Codec {",
        "    fun encodeTouch(",
        "        action: String,",
        "        x: Float,",
        "        y: Float,",
        "    ): String? {",
        "        return buildPayload(action.trim(), x)",
        "    }",
        "",
        "    fun contains(data: ByteArray): Boolean =",
        "        split(data).any { it == 1 }",
        "",
        "    fun split(data: ByteArray): List<Int> =",
        "        data.map { it.toInt() }",
        "}",
      ].join("\n")
    );

    const encode = file.symbols.find((symbol) => symbol.name === "encodeTouch");
    expect(encode).toMatchObject({
      kind: "method",
      parentName: "Codec",
      startLine: 4,
      endLine: 10,
    });
    expect(encode?.signature).toContain("fun encodeTouch");
    const contains = file.symbols.find((symbol) => symbol.name === "contains");
    expect(contains).toMatchObject({
      parentName: "Codec",
      startLine: 12,
      endLine: 13,
    });
    const split = file.symbols.find((symbol) => symbol.name === "split");
    expect(split).toMatchObject({
      parentName: "Codec",
      startLine: 15,
      endLine: 16,
    });

    const containsQualified = qualified(file, "contains");
    expect(
      file.edges
        .filter((edge) => edge.kind === "calls" && edge.src === containsQualified)
        .map((edge) => [edge.target, edge.line])
    ).toEqual([["split", 13]]);
  });
});

describe("receiver-aware, language-scoped edge resolution", () => {
  it("resolves receivers to the matching class and never across languages", async () => {
    const root = tempRoot("muninn-receiver-");
    writeTree(root, {
      "server/Sources/Annex.swift": [
        "struct SwiftAnnex {",
        "    func split(_ data: [UInt8]) -> [UInt8] {",
        "        return data",
        "    }",
        "    func caller(_ data: [UInt8]) -> [UInt8] {",
        "        return split(data)",
        "    }",
        "}",
      ].join("\n"),
      "client/Annex.kt": [
        "object KotlinAnnex {",
        "    fun split(data: ByteArray): List<Int> {",
        "        return emptyList()",
        "    }",
        "    fun selfCall(data: ByteArray): List<Int> =",
        "        split(data)",
        "    fun contains(data: ByteArray): Boolean =",
        "        KotlinAnnex.split(data).isNotEmpty()",
        "}",
        "class Reader {",
        "    fun read(value: String): List<String> =",
        "        value.split(\",\")",
        "}",
        "class Queue {",
        "    fun clear() {}",
        "}",
        "class Holder {",
        "    val queue: Queue = Queue()",
        "    fun reset() {",
        "        queue.clear()",
        "    }",
        "    fun wrong(xs: List<Int>) {",
        "        xs.clear()",
        "    }",
        "}",
        "class Alpha {",
        "    fun ping(): Int { return 1 }",
        "}",
        "class Beta {",
        "    fun ping(): Int { return 2 }",
        "}",
        "class Dispatch {",
        "    fun run(): Int = Alpha.ping() + Beta.ping()",
        "}",
      ].join("\n"),
      "licensing/parts.py": [
        "def split(items):",
        "    return items",
        "",
        "def caller(values):",
        "    return split(values)",
      ].join("\n"),
    });
    const service = new MemoryService({ dbPath: ":memory:", projectRoot: root });
    try {
      await indexProject(service, { mode: "full" });
      const projectId = service.currentProject.id;
      const db = service.db;

      const kotlinSplit = findSymbol(db, projectId, "KotlinAnnex.split")!;
      const kotlinCallers = getEdges(db, projectId, kotlinSplit.id, "incoming", {
        kinds: ["calls"],
      });
      expect(
        kotlinCallers.map((edge) => edge.symbol?.qualified_name).sort()
      ).toEqual([
        "client/Annex.kt::KotlinAnnex.contains",
        "client/Annex.kt::KotlinAnnex.selfCall",
      ]);

      const reader = findSymbol(db, projectId, "Reader.read")!;
      const readerCalls = getEdges(db, projectId, reader.id, "outgoing", {
        kinds: ["calls"],
      });
      const readerSplit = readerCalls.find((edge) => edge.target_name === "split");
      expect(readerSplit?.symbol).toBeNull();
      expect(readerSplit?.resolution).toBe("unresolved");

      const swiftSplit = findSymbol(db, projectId, "SwiftAnnex.split")!;
      expect(
        getEdges(db, projectId, swiftSplit.id, "incoming", {
          kinds: ["calls"],
        }).map((edge) => edge.symbol?.name)
      ).toEqual(["caller"]);

      const pythonSplit = findSymbol(db, projectId, "licensing/parts.py::split")!;
      expect(
        getEdges(db, projectId, pythonSplit.id, "incoming", {
          kinds: ["calls"],
        }).map((edge) => edge.symbol?.name)
      ).toEqual(["caller"]);

      const queueClear = findSymbol(db, projectId, "Queue.clear")!;
      expect(
        getEdges(db, projectId, queueClear.id, "incoming", {
          kinds: ["calls"],
        }).map((edge) => edge.symbol?.qualified_name)
      ).toEqual(["client/Annex.kt::Holder.reset"]);

      const alphaPing = findSymbol(db, projectId, "Alpha.ping")!;
      const betaPing = findSymbol(db, projectId, "Beta.ping")!;
      expect(
        getEdges(db, projectId, alphaPing.id, "incoming", {
          kinds: ["calls"],
        }).map((edge) => edge.symbol?.qualified_name)
      ).toEqual(["client/Annex.kt::Dispatch.run"]);
      expect(
        getEdges(db, projectId, betaPing.id, "incoming", {
          kinds: ["calls"],
        }).map((edge) => edge.symbol?.qualified_name)
      ).toEqual(["client/Annex.kt::Dispatch.run"]);
    } finally {
      service.close(true);
    }
  });
});

describe("comments and strings in heuristic extraction", () => {
  it("ignores Swift/Kotlin comments and strings when collecting calls", () => {
    const swift = extractFile(
      "Sources/Logger.swift",
      [
        "struct Logger {",
        "    func log(_ message: String) {}",
        "    func run() {",
        "        // log(\"commented\")",
        "        /// doc log (",
        "        let text = \"log(inside string)\"",
        "        log(text)",
        "    }",
        "}",
      ].join("\n")
    );
    const runQualified = qualified(swift, "run");
    expect(
      swift.edges
        .filter((edge) => edge.kind === "calls" && edge.target === "log")
        .map((edge) => [edge.src, edge.line])
    ).toEqual([[runQualified, 7]]);

    const kotlin = extractFile(
      "src/Logger.kt",
      [
        "object Logger {",
        "    fun log(message: String) {}",
        "    fun run() {",
        "        // log(\"commented\")",
        "        val text = \"log(inside string)\"",
        "        log(text)",
        "    }",
        "}",
      ].join("\n")
    );
    const ktRun = qualified(kotlin, "run");
    expect(
      kotlin.edges
        .filter((edge) => edge.kind === "calls" && edge.target === "log")
        .map((edge) => [edge.src, edge.line])
    ).toEqual([[ktRun, 6]]);
  });

  it("does not resolve console.log in JavaScript to a Swift log method", async () => {
    const root = tempRoot("muninn-console-log-");
    writeTree(root, {
      "Sources/Logger.swift": [
        "struct Logger {",
        "    func log(_ message: String) {}",
        "    func run() {",
        "        log(\"hello\")",
        "    }",
        "}",
      ].join("\n"),
      "scripts/tool.js": "console.log('hello');\n",
    });
    const service = new MemoryService({ dbPath: ":memory:", projectRoot: root });
    try {
      await indexProject(service, { mode: "full" });
      const projectId = service.currentProject.id;
      const logSymbol = findSymbol(service.db, projectId, "log")!;
      const callers = getEdges(service.db, projectId, logSymbol.id, "incoming", {
        kinds: ["calls"],
      });
      expect(callers.map((edge) => edge.symbol?.name)).toEqual(["run"]);
      const jsEdges = service.db
        .prepare<[string], { resolution: string; dst_id: string | null }>(
          `SELECT e.resolution, e.dst_id
           FROM code_edges e
           JOIN code_files f ON f.id = e.src_id
           WHERE e.project_id = ? AND f.path = 'scripts/tool.js' AND e.kind = 'calls'`
        )
        .all(projectId);
      expect(jsEdges.length).toBeGreaterThan(0);
      expect(jsEdges.every((edge) => edge.dst_id === null && edge.resolution !== "resolved")).toBe(
        true
      );
    } finally {
      service.close(true);
    }
  });
});

describe("exact symbol lookup and graph CLI errors", () => {
  it("returns exact matches, reports ambiguity and suggests close names", async () => {
    const root = tempRoot("muninn-symbol-lookup-");
    writeTree(root, {
      "src/one.ts": "export function shared(): number { return 1; }\n",
      "src/two.ts": "export function shared(): number { return 2; }\n",
      "src/input.ts": "export function postKeyboardShortcut(): number { return 3; }\n",
    });
    const service = new MemoryService({ dbPath: ":memory:", projectRoot: root });
    let projectId: string;
    try {
      await indexProject(service, { mode: "full" });
      projectId = service.currentProject.id;
      const lookup = lookupSymbol(service.db, projectId, "shared");
      expect(lookup.symbol).toBeNull();
      expect(
        lookup.ambiguous.map((row) => row.qualified_name).sort()
      ).toEqual(["src/one.ts::shared", "src/two.ts::shared"]);
      expect(findSymbol(service.db, projectId, "shared")).toBeNull();

      const exact = lookupSymbol(service.db, projectId, "src/two.ts::shared");
      expect(exact.symbol?.qualified_name).toBe("src/two.ts::shared");

      const missing = lookupSymbol(service.db, projectId, "shortcut");
      expect(missing.symbol).toBeNull();
      expect(missing.ambiguous).toHaveLength(0);
      expect(missing.suggestions.map((row) => row.name)).toContain(
        "postKeyboardShortcut"
      );
      expect(findSymbol(service.db, projectId, "shortcut")).toBeNull();
    } finally {
      service.close(true);
    }

    const dbPath = path.join(root, "cli-graph.db");
    const cliService = new MemoryService({ dbPath, projectRoot: root });
    await indexProject(cliService, { mode: "full" });
    cliService.close(true);

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const output = (): string =>
      logSpy.mock.calls.map((call) => call.join(" ")).join("\n");

    process.exitCode = 0;
    await handleGraphCommand(["callers", "shortcut"], {
      "--db": dbPath,
      "--project": root,
    });
    expect(output()).toContain("not found");
    expect(output()).toContain("postKeyboardShortcut");
    expect(process.exitCode).toBe(1);

    logSpy.mockClear();
    process.exitCode = 0;
    await handleGraphCommand(["callers", "shared"], {
      "--db": dbPath,
      "--project": root,
    });
    expect(output()).toContain("ambiguous");
    expect(output()).toContain("src/one.ts::shared");
    expect(output()).toContain("src/two.ts::shared");
    expect(process.exitCode).toBe(1);

    logSpy.mockClear();
    process.exitCode = 0;
    await handleGraphCommand(["callers", "src/two.ts::shared"], {
      "--db": dbPath,
      "--project": root,
    });
    expect(output()).not.toContain("not found");
    expect(output()).toContain("src/two.ts::shared");
    expect(process.exitCode).toBe(0);
  });
});

describe("caller attribution by line range", () => {
  it("attributes calls inside multiline functions to the enclosing symbol and impact", async () => {
    const root = tempRoot("muninn-caller-range-");
    writeTree(root, {
      "Sources/Service.swift": [
        "final class Service {",
        "    func appendLog(_ message: String) {}",
        "    func outer(",
        "        _ flag: Bool",
        "    ) -> Bool {",
        "        if flag {",
        "            appendLog(\"hello\")",
        "        }",
        "        return true",
        "    }",
        "}",
      ].join("\n"),
    });
    const service = new MemoryService({ dbPath: ":memory:", projectRoot: root });
    try {
      await indexProject(service, { mode: "full" });
      const projectId = service.currentProject.id;
      const appendLog = findSymbol(service.db, projectId, "appendLog")!;
      const callers = getEdges(service.db, projectId, appendLog.id, "incoming", {
        kinds: ["calls"],
      });
      expect(callers).toHaveLength(1);
      expect(callers[0]?.symbol?.name).toBe("outer");
      expect(callers[0]?.resolution).toBe("resolved");

      const impact = getImpact(service.db, projectId, appendLog.id, { depth: 2 });
      expect(
        impact.map((entry) => [entry.depth, entry.symbol.name])
      ).toEqual([[1, "outer"]]);
    } finally {
      service.close(true);
    }
  });
});
