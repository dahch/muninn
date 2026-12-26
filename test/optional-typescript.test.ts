import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  loadTypeScript,
  resetTypeScriptCacheForTests,
  TYPESCRIPT_REQUIRED_MESSAGE,
} from "../src/util/typescript.js";
import {
  extractFile,
  extractHeuristic,
  setTypeScriptModule,
} from "../src/graph/extractor.js";
import {
  extractAstData,
  indexFilesIntoMuninn,
} from "../src/indexer/ast-indexer.js";
import { verifyTypeScriptContracts } from "../src/contracts/compiler.js";
import { handleCheckCommand } from "../src/commands/check.js";
import { handleIndexCommand } from "../src/commands/graph.js";
import { indexProject } from "../src/graph/index.js";
import { MemoryService } from "../src/service/memory-service.js";

const originalEnv = process.env.MUNINN_TYPESCRIPT;

function restoreTypeScriptState(): void {
  if (originalEnv === undefined) delete process.env.MUNINN_TYPESCRIPT;
  else process.env.MUNINN_TYPESCRIPT = originalEnv;
  resetTypeScriptCacheForTests();
  const loaded = loadTypeScript();
  setTypeScriptModule(loaded?.ts ?? null);
}

function captureError(fn: () => unknown): Error {
  try {
    fn();
  } catch (error) {
    return error as Error;
  }
  throw new Error("expected function to throw");
}

afterEach(() => {
  restoreTypeScriptState();
  vi.restoreAllMocks();
  process.exitCode = 0;
});

describe("optional TypeScript loader", () => {
  it("returns null when MUNINN_TYPESCRIPT is 0 or off", () => {
    for (const value of ["0", "off"]) {
      process.env.MUNINN_TYPESCRIPT = value;
      resetTypeScriptCacheForTests();
      expect(loadTypeScript()).toBeNull();
    }
  });

  it("resolves TypeScript from the target project's node_modules", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "muninn-ts-project-"));
    try {
      fs.writeFileSync(
        path.join(tmp, "package.json"),
        JSON.stringify({ name: "fixture", version: "1.0.0" })
      );
      const tsDir = path.join(tmp, "node_modules", "typescript");
      fs.mkdirSync(path.join(tsDir, "lib"), { recursive: true });
      fs.writeFileSync(
        path.join(tsDir, "package.json"),
        JSON.stringify({
          name: "typescript",
          version: "5.9.0",
          main: "./lib/typescript.js",
        })
      );
      fs.writeFileSync(
        path.join(tsDir, "lib", "typescript.js"),
        'module.exports = { version: "5.9.0", marker: "project-fixture" };\n'
      );
      resetTypeScriptCacheForTests();

      const loaded = loadTypeScript(tmp);
      expect(loaded).not.toBeNull();
      expect(loaded?.source).toBe("project");
      expect(loaded?.version).toBe("5.9.0");
      expect(
        loaded?.resolvedPath.startsWith(path.join(tmp, "node_modules"))
      ).toBe(true);
      expect(
        (loaded?.ts as unknown as { marker?: string }).marker
      ).toBe("project-fixture");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("extractor fallback without TypeScript", () => {
  it("extractFile on a .ts file matches extractHeuristic and does not throw", () => {
    process.env.MUNINN_TYPESCRIPT = "0";
    resetTypeScriptCacheForTests();
    setTypeScriptModule(null);
    const filePath = "src/fallback-sample.ts";
    const source = `import { helper } from "./helper.js";

export function run(input: string): string {
  return helper(input);
}

export class Runner {
  execute(): string {
    return run("ok");
  }
}
`;
    const extracted = extractFile(filePath, source);
    expect(extracted).toEqual(extractHeuristic(filePath, source));
    expect(Array.isArray(extracted.symbols)).toBe(true);
    expect(Array.isArray(extracted.edges)).toBe(true);
  });
});

describe("ast-indexer without TypeScript", () => {
  it("throws the actionable message", () => {
    process.env.MUNINN_TYPESCRIPT = "0";
    resetTypeScriptCacheForTests();

    const astError = captureError(() =>
      extractAstData("src/a.ts", "export const x = 1;\n")
    );
    expect(astError.message.startsWith(TYPESCRIPT_REQUIRED_MESSAGE)).toBe(true);

    const fakeService = {
      db: {},
      currentProject: { root_path: "/tmp" },
    } as unknown as Parameters<typeof indexFilesIntoMuninn>[0];
    const indexError = captureError(() =>
      indexFilesIntoMuninn(fakeService, ["a.ts"], { projectRoot: "/tmp" })
    );
    expect(indexError.message.startsWith(TYPESCRIPT_REQUIRED_MESSAGE)).toBe(
      true
    );
  });
});

describe("compiler and check CLI without TypeScript", () => {
  it("verifyTypeScriptContracts throws the actionable message", () => {
    process.env.MUNINN_TYPESCRIPT = "0";
    resetTypeScriptCacheForTests();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "muninn-ts-compiler-"));
    try {
      fs.writeFileSync(path.join(tmp, "tsconfig.json"), "{}");
      fs.writeFileSync(path.join(tmp, "a.ts"), "export const x = 1;\n");
      const error = captureError(() =>
        verifyTypeScriptContracts(tmp, ["a.ts"])
      );
      expect(error.message.startsWith(TYPESCRIPT_REQUIRED_MESSAGE)).toBe(true);
      expect(error.message).not.toContain("\n");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("muninn check exits 1 with a clean actionable error", async () => {
    process.env.MUNINN_TYPESCRIPT = "0";
    resetTypeScriptCacheForTests();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "muninn-check-no-ts-"));
    const errorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      process.exitCode = 0;
      await handleCheckCommand([], { "--project": tmp });
      expect(process.exitCode).toBe(1);
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining(TYPESCRIPT_REQUIRED_MESSAGE)
      );
      const output = errorSpy.mock.calls
        .map((call) => call.join(" "))
        .join("\n");
      expect(output).not.toMatch(/\n\s+at\s/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("graph index TypeScript Tier A reporting", () => {
  it("reports heuristic and install guidance when TypeScript is unavailable", async () => {
    process.env.MUNINN_TYPESCRIPT = "0";
    resetTypeScriptCacheForTests();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "muninn-index-no-ts-"));
    fs.writeFileSync(
      path.join(tmp, "a.ts"),
      "export function alpha(): number { return 1; }\n"
    );
    const service = new MemoryService({ dbPath: ":memory:", projectRoot: tmp });
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      const summary = await indexProject(service, { mode: "full" });
      expect(summary.typescriptVersion).toBeNull();

      await handleIndexCommand({
        "--project": tmp,
        "--db": path.join(tmp, "cli.db"),
      });
      const output = logSpy.mock.calls.map((call) => call.join(" ")).join("\n");
      expect(output).toContain("heuristic");
      expect(output).toContain("npm install -D typescript");
      expect(output).not.toContain("Compiler API");
    } finally {
      service.close(true);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("reports the Compiler API when TypeScript is available", async () => {
    delete process.env.MUNINN_TYPESCRIPT;
    resetTypeScriptCacheForTests();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "muninn-index-ts-"));
    fs.writeFileSync(
      path.join(tmp, "a.ts"),
      "export function alpha(): number { return 1; }\n"
    );
    const service = new MemoryService({ dbPath: ":memory:", projectRoot: tmp });
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      const summary = await indexProject(service, { mode: "full" });
      expect(summary.typescriptVersion).toMatch(/^\d+\.\d+\./);

      await handleIndexCommand({
        "--project": tmp,
        "--db": path.join(tmp, "cli.db"),
      });
      const output = logSpy.mock.calls.map((call) => call.join(" ")).join("\n");
      expect(output).toContain("Compiler API");
      expect(output).not.toContain("npm install -D typescript");
    } finally {
      service.close(true);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
