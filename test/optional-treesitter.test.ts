import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { main } from "../src/cli.js";
import { MemoryService } from "../src/service/memory-service.js";
import { indexProject } from "../src/graph/index.js";
import {
  extractWithTreeSitter,
  treeSitterAvailable,
} from "../src/graph/treesitter.js";

const originalTreesitter = process.env.MUNINN_TREESITTER;

afterEach(() => {
  if (originalTreesitter === undefined) delete process.env.MUNINN_TREESITTER;
  else process.env.MUNINN_TREESITTER = originalTreesitter;
  vi.restoreAllMocks();
  process.exitCode = 0;
});

function tempProject(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "muninn-treesitter-"));
  fs.writeFileSync(
    path.join(dir, "sample.ts"),
    "export function alpha(): number { return 1; }\n"
  );
  fs.writeFileSync(
    path.join(dir, "sample.py"),
    "def beta():\n    return 1\n"
  );
  return dir;
}

describe("optional tree-sitter pack", () => {
  it("is unavailable when MUNINN_TREESITTER=0 and falls back to heuristic", async () => {
    process.env.MUNINN_TREESITTER = "0";
    const root = tempProject();
    try {
      expect(await treeSitterAvailable(root)).toBe(false);
      expect(
        await extractWithTreeSitter(
          "sample.py",
          "def beta():\n    return 1\n",
          root
        )
      ).toBeNull();

      const service = new MemoryService({
        dbPath: ":memory:",
        projectRoot: root,
      });
      try {
        const summary = await indexProject(service, {
          mode: "full",
          projectRoot: root,
        });
        expect(summary.preciseFiles).toBe(0);
        expect(summary.indexedFiles).toBe(2);
        expect(summary.symbols).toBeGreaterThanOrEqual(2);
      } finally {
        service.close(true);
      }

      const dbPath = path.join(root, "cli.db");
      const logSpy = vi
        .spyOn(console, "log")
        .mockImplementation(() => undefined);
      const errorSpy = vi
        .spyOn(console, "error")
        .mockImplementation(() => undefined);
      process.exitCode = 0;
      await main(["index", "--project", root, "--db", dbPath]);
      expect(process.exitCode).toBe(0);
      expect(errorSpy).not.toHaveBeenCalled();
      const output = logSpy.mock.calls
        .map((call) => call.join(" "))
        .join("\n");
      expect(output).toContain("Indexed");
      expect(output).toContain("web-tree-sitter");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps Tier B active when both packages are resolvable", async () => {
    delete process.env.MUNINN_TREESITTER;
    expect(await treeSitterAvailable()).toBe(true);

    const root = tempProject();
    try {
      const extracted = await extractWithTreeSitter(
        "sample.py",
        "def beta():\n    return 1\n",
        root
      );
      expect(extracted).not.toBeNull();
      expect(extracted?.symbols.some((symbol) => symbol.name === "beta")).toBe(
        true
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
