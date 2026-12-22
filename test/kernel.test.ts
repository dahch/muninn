import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { MemoryService } from "../src/service/memory-service.js";
import {
  DEFAULT_KERNEL_BUDGET_TOKENS,
  buildKernelResult,
  estimateKernelTokens,
  resolveKernelBudget,
  truncateKernelText,
} from "../src/service/kernel.js";
import { handleMemoryCommand } from "../src/commands/memory.js";
import {
  TOOL_REGISTRY,
  TOOL_NAMES,
  MuninnKernelSchema,
  createMcpServer,
} from "../src/mcp/server.js";
import { globalMemoryDbPath } from "../src/project/identity.js";

function removeGlobalStore(): void {
  const globalPath = globalMemoryDbPath();
  for (const suffix of ["", "-wal", "-shm"]) {
    fs.rmSync(`${globalPath}${suffix}`, { force: true });
  }
}

function tokenEstimate(text: string): number {
  return Math.ceil(text.length / 4);
}

describe("memory kernel", () => {
  let tempDir: string;
  let dbPath: string;
  let service: MemoryService;

  beforeEach(() => {
    removeGlobalStore();
    tempDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "muninn-kernel-"))
    );
    dbPath = path.join(tempDir, "memory.db");
    service = new MemoryService({ dbPath, projectRoot: tempDir });
  });

  afterEach(() => {
    service.close(true);
    removeGlobalStore();
    vi.restoreAllMocks();
    process.exitCode = 0;
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  function seedProject(): void {
    service.saveHandoff({
      goal: "Ship the memory kernel",
      state: "Implementation is in progress; tests come next.",
      nextSteps: ["Write the kernel tests", "Update the changelog", "Open the PR"],
      openQuestions: ["Should saved tokens use the full brief?"],
      branch: "feat/kernel",
    });
    service.saveObservation({
      category: "decision",
      title: "Choose SQLite for local memory",
      content:
        "SQLite keeps memory local and deterministic, with FTS5 for search and WAL for readers.",
      topicKey: "storage.choice",
    });
    service.saveObservation({
      category: "convention",
      title: "Prefer const for bindings",
      content: "Use const for bindings that are never reassigned; let only when reassigned.",
      topicKey: "style.const",
    });
    service.saveObservation({
      category: "discovery",
      title: "Unkeyed discovery",
      content: "The kernel is deterministic even without a query because ranking uses importance, recency and scope.",
      topicKey: null,
    });
    const old = service.saveObservation({
      category: "bugfix",
      title: "Old bug behavior",
      content: "This superseded body must never appear in the kernel.",
      topicKey: "chain.fix",
    });
    service.saveObservation({
      category: "bugfix",
      title: "New bug behavior",
      content: "The active chain head is the only version the kernel includes.",
      topicKey: "chain.fix",
      supersedes: "chain.fix",
    });
    expect(old.id).toBeTruthy();
  }

  it("renders the exact header, a summarized handoff and active entries", () => {
    seedProject();
    const result = service.getKernel({ budget: 2000 });
    const firstLine = result.markdown.split("\n")[0] ?? "";
    const expectedHeader = `<!-- muninn kernel v1 project=${service.currentProject.name} entries=${result.entries.length} tokens=${result.usedTokens}/${result.budget} -->`;
    expect(firstLine).toBe(expectedHeader);
    expect(firstLine).toMatch(
      /^<!-- muninn kernel v1 project=.+ entries=\d+ tokens=\d+\/\d+ -->$/
    );
    expect(result.budget).toBe(DEFAULT_KERNEL_BUDGET_TOKENS);
    expect(result.usedTokens).toBe(estimateKernelTokens(result.markdown));
    expect(result.usedTokens).toBe(tokenEstimate(result.markdown));
    expect(result.usedTokens).toBeLessThanOrEqual(result.budget);

    expect(result.markdown).toContain("## Handoff");
    expect(result.markdown).toContain("Goal: Ship the memory kernel");
    expect(result.markdown).toContain("Next steps: 1. Write the kernel tests");
    expect(result.markdown).toContain("Open questions:");

    expect(result.markdown).toContain("topicKey=storage.choice (project)");
    expect(result.markdown).toContain("[decision]");
    expect(result.markdown).toContain(
      "SQLite keeps memory local and deterministic"
    );
    expect(result.markdown).toContain(
      "The active chain head is the only version the kernel includes."
    );
    expect(result.markdown).not.toContain(
      "This superseded body must never appear in the kernel."
    );
    expect(result.entries.map((entry) => entry.topicKey)).toContain(
      "storage.choice"
    );
    expect(result.entries.some((entry) => entry.id === oldId(service))).toBe(
      false
    );
    for (const entry of result.entries) {
      expect(entry.tokens).toBe(tokenEstimate(entry.text));
      expect(result.markdown).toContain(entry.text);
    }
  });

  function oldId(serviceInstance: MemoryService): string {
    const row = serviceInstance.db
      .prepare<[], { id: string }>(
        "SELECT id FROM observations WHERE status = 'superseded' LIMIT 1"
      )
      .get();
    return row?.id ?? "missing";
  }

  it("never exceeds the budget and truncates the last entry at a word boundary", () => {
    service.saveObservation({
      category: "decision",
      title: "Hindi first entry",
      content:
        "primeira entrada com palavras suficientes para testar o limite de orçamento de tokens no kernel",
      topicKey: "budget.first",
    });
    service.saveObservation({
      category: "convention",
      title: "Second long entry",
      content: Array.from(
        { length: 80 },
        (_, index) => `palavra${index} conteudo variado`
      ).join(" "),
      topicKey: "budget.second",
    });
    service.saveObservation({
      category: "discovery",
      title: "Third entry",
      content: "terceira entrada curta ".repeat(20),
      topicKey: "budget.third",
    });
    const allCount = 3;

    for (const budget of [1, 5, 15, 30, 50, 120, 200, 1000, 4000]) {
      const result = service.getKernel({ budget });
      expect(result.budget).toBe(budget);
      expect(result.usedTokens).toBeLessThanOrEqual(budget);
      expect(result.usedTokens).toBe(estimateKernelTokens(result.markdown));
      expect(result.markdown.length).toBeLessThanOrEqual(budget * 4);
      expect(result.entries.length + result.omitted).toBe(allCount);
      for (const entry of result.entries) {
        expect(entry.tokens).toBe(estimateKernelTokens(entry.text));
      }
      if (budget >= 50) {
        const header = result.markdown.split("\n")[0] ?? "";
        expect(header).toContain(`entries=${result.entries.length}`);
        expect(header).toContain(`tokens=${result.usedTokens}/${budget}`);
      }
    }

    const tight = service.getKernel({ budget: 120 });
    expect(tight.truncated).toBe(true);
    expect(tight.omitted).toBeGreaterThan(0);
    const last = tight.entries[tight.entries.length - 1];
    expect(last).toBeDefined();
    expect(last!.text.endsWith("[truncated]")).toBe(true);
    const cut = last!.text.replace(/ \[truncated\]$/, "");
    expect(cut.length).toBeGreaterThan(0);
    const stored = service.db
      .prepare<[string], { content: string }>(
        "SELECT content FROM observations WHERE id = ?"
      )
      .get(last!.id)!.content;
    expect(stored.startsWith(cut)).toBe(true);
    expect(
      cut.length === stored.length || /\s/.test(stored[cut.length] ?? "")
    ).toBe(true);
    expect(tight.markdown).toContain("[truncated]");
    expect(tight.markdown).toContain("omitted=");
    expect(tight.markdown).toMatch(/savedTokens=\d+/);
  });

  it("is deterministic across repeated calls", () => {
    seedProject();
    const first = service.getKernel({ budget: 300 });
    const second = service.getKernel({ budget: 300 });
    expect(second).toEqual(first);
    expect(second.markdown).toBe(first.markdown);
    expect(second.entries).toEqual(first.entries);
  });

  it("respects project-over-global shadowing and --project-only", () => {
    service.saveObservation({
      category: "decision",
      title: "Project shared value",
      content: "PROJECT_SHARED_UNIQUE use the project value.",
      topicKey: "shared.scope",
    });
    service.saveObservation({
      category: "decision",
      title: "Global shared value",
      content: "GLOBAL_SHADOWED_UNIQUE never show this shadowed value.",
      topicKey: "shared.scope",
      scope: "global",
    });
    service.saveObservation({
      category: "convention",
      title: "Global free value",
      content: "GLOBAL_FREE_UNIQUE show this global convention.",
      topicKey: "global.free",
      scope: "global",
    });

    const all = service.getKernel({ budget: 2000 });
    expect(all.markdown).toContain("PROJECT_SHARED_UNIQUE");
    expect(all.markdown).toContain("GLOBAL_FREE_UNIQUE");
    expect(all.markdown).not.toContain("GLOBAL_SHADOWED_UNIQUE");
    expect(
      all.entries.find((entry) => entry.topicKey === "shared.scope")?.scope
    ).toBe("project");
    expect(all.entries.find((entry) => entry.topicKey === "global.free")?.scope).toBe(
      "global"
    );

    const projectOnly = service.getKernel({ budget: 2000, projectOnly: true });
    expect(projectOnly.markdown).toContain("PROJECT_SHARED_UNIQUE");
    expect(projectOnly.markdown).not.toContain("GLOBAL_FREE_UNIQUE");
    expect(projectOnly.entries.every((entry) => entry.scope === "project")).toBe(
      true
    );
  });

  it("applies --as-of to the active state, shadowing and ranking clock", () => {
    const v1 = service.saveObservation({
      category: "decision",
      title: "Kernel rollout v1",
      content: "kernelasof v1 content",
      topicKey: "kernel.rollout",
    });
    const v2 = service.saveObservation({
      category: "decision",
      title: "Kernel rollout v2",
      content: "kernelasof v2 content",
      supersedes: "kernel.rollout",
    });
    service.db
      .prepare("UPDATE observations SET created_at = ?, updated_at = ? WHERE id = ?")
      .run("2026-01-01 00:00:01", "2026-01-01 00:00:01", v1.id);
    service.db
      .prepare("UPDATE observations SET created_at = ?, updated_at = ? WHERE id = ?")
      .run("2026-02-01 00:00:00", "2026-02-01 00:00:00", v2.id);

    const early = service.getKernel({
      budget: 2000,
      asOf: "2026-01-15T00:00:00Z",
    });
    expect(early.asOf).toBe("2026-01-15T00:00:00Z");
    expect(early.markdown).toContain("kernelasof v1 content");
    expect(early.markdown).not.toContain("kernelasof v2 content");
    expect(early.markdown).toContain("asOf=2026-01-15T00:00:00Z");

    const late = service.getKernel({
      budget: 2000,
      asOf: "2026-03-01T00:00:00Z",
    });
    expect(late.markdown).toContain("kernelasof v2 content");
    expect(late.markdown).not.toContain("kernelasof v1 content");

    expect(() =>
      service.getKernel({ budget: 2000, asOf: "2026-02-30" })
    ).toThrow(/Invalid asOf value/);
  });

  it("rejects invalid budgets with clear errors at the unit and CLI layers", async () => {
    expect(() => resolveKernelBudget(0)).toThrow(/positive integer/);
    expect(() => resolveKernelBudget(-5)).toThrow(/positive integer/);
    expect(() => resolveKernelBudget(1.5)).toThrow(/positive integer/);
    expect(() => resolveKernelBudget(Number.NaN)).toThrow(/positive integer/);
    expect(() => resolveKernelBudget("2000" as unknown as number)).toThrow(
      /positive integer/
    );
    expect(resolveKernelBudget(undefined)).toBe(DEFAULT_KERNEL_BUDGET_TOKENS);

    const logs: string[] = [];
    const errors: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    });
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errors.push(args.map(String).join(" "));
    });

    for (const budget of ["0", "-1", "abc", "", "1.5"]) {
      process.exitCode = 0;
      errors.length = 0;
      await handleMemoryCommand("kernel", {
        "--db": dbPath,
        "--project": tempDir,
        "--budget": budget,
      });
      expect(process.exitCode, `budget=${JSON.stringify(budget)}`).toBe(1);
      expect(errors.join("\n")).toMatch(/positive integer/i);
    }

    process.exitCode = 0;
    errors.length = 0;
    await handleMemoryCommand("kernel", {
      "--db": dbPath,
      "--project": tempDir,
      "--budget": true,
    });
    expect(process.exitCode).toBe(1);
    expect(errors.join("\n")).toContain("--budget requires a value");

    process.exitCode = 0;
    errors.length = 0;
    await handleMemoryCommand("kernel", {
      "--db": dbPath,
      "--project": tempDir,
      "--as-of": "2026-02-30",
    });
    expect(process.exitCode).toBe(1);
    expect(errors.join("\n")).toMatch(/Invalid/);

    expect(logs).toEqual([]);
  });

  it("keeps CLI --json and Markdown coherent in tokens and reports stats", async () => {
    seedProject();
    const logs: string[] = [];
    const errors: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    });
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errors.push(args.map(String).join(" "));
    });

    await handleMemoryCommand("kernel", {
      "--db": dbPath,
      "--project": tempDir,
      "--budget": "200",
    });
    const markdown = logs.join("\n");
    expect(markdown.startsWith("<!-- muninn kernel v1 ")).toBe(true);
    expect(markdown).toContain("omitted=");
    expect(markdown).toMatch(/savedTokens=\d+/);
    expect(errors).toEqual([]);

    logs.length = 0;
    await handleMemoryCommand("kernel", {
      "--db": dbPath,
      "--project": tempDir,
      "--budget": "200",
      "--json": true,
      "--stats": true,
    });
    const json = JSON.parse(logs[logs.length - 1]!) as {
      budget: number;
      usedTokens: number;
      entries: Array<{
        id: string;
        topicKey: string | null;
        category: string;
        scope: string;
        text: string;
        tokens: number;
      }>;
      truncated: boolean;
      omitted: number;
      fullTokens: number;
      savedTokens: number;
    };
    expect(json.budget).toBe(200);
    expect(json.usedTokens).toBeLessThanOrEqual(200);
    expect(json.usedTokens).toBe(tokenEstimate(markdown));
    expect(json.usedTokens).toBe(estimateKernelTokens(markdown));
    for (const entry of json.entries) {
      expect(entry.tokens).toBe(tokenEstimate(entry.text));
    }
    expect(Object.keys(json)).toEqual(
      expect.arrayContaining([
        "budget",
        "usedTokens",
        "entries",
        "truncated",
        "omitted",
      ])
    );
    expect(typeof json.truncated).toBe("boolean");
    expect(typeof json.omitted).toBe("number");
    const fullBrief = service.getSessionBrief({
      budgetChars: "all",
      detail: "full",
    });
    expect(json.fullTokens).toBe(estimateKernelTokens(fullBrief.markdown));
    expect(json.savedTokens).toBe(
      Math.max(0, json.fullTokens - json.usedTokens)
    );

    logs.length = 0;
    await handleMemoryCommand("kernel", {
      "--db": dbPath,
      "--project": tempDir,
      "--json": true,
    });
    const defaultBudget = JSON.parse(logs[logs.length - 1]!) as {
      budget: number;
    };
    expect(defaultBudget.budget).toBe(DEFAULT_KERNEL_BUDGET_TOKENS);

    logs.length = 0;
    await handleMemoryCommand("kernel", {
      "--db": dbPath,
      "--project": tempDir,
      "--help": true,
    });
    expect(logs.join("\n")).toContain("muninn memory kernel");
  });

  it("exposes muninn_kernel over MCP with budget and asOf arguments", async () => {
    seedProject();
    expect(TOOL_NAMES).toContain("muninn_kernel");
    expect(TOOL_REGISTRY.muninn_kernel).toBeDefined();
    expect(MuninnKernelSchema.safeParse({ budget: 200 }).success).toBe(true);
    expect(MuninnKernelSchema.safeParse({ budget: 0 }).success).toBe(false);
    expect(MuninnKernelSchema.safeParse({ budget: "bad" }).success).toBe(false);

    const server = createMcpServer(service);
    const [serverTransport, clientTransport] =
      InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client(
      { name: "kernel-test-client", version: "1.0.0" },
      { capabilities: {} }
    );
    await client.connect(clientTransport);

    try {
      const listed = await client.listTools();
      const tool = listed.tools.find((entry) => entry.name === "muninn_kernel");
      expect(tool).toBeDefined();
      expect(tool!.inputSchema.properties).toHaveProperty("budget");
      expect(tool!.inputSchema.properties).toHaveProperty("asOf");

      const result = await client.callTool({
        name: "muninn_kernel",
        arguments: { budget: 200 },
      });
      const text = (
        result as { content: Array<{ type: string; text: string }> }
      ).content[0]!.text;
      expect(text).toBe(service.getKernel({ budget: 200 }).markdown);
      expect(text.startsWith("<!-- muninn kernel v1 ")).toBe(true);
      expect(text.startsWith("{")).toBe(false);

      const invalid = await client.callTool({
        name: "muninn_kernel",
        arguments: { budget: 0 },
      });
      expect((invalid as { isError?: boolean }).isError).toBe(true);
      expect(
        (invalid as { content: Array<{ text: string }> }).content[0]!.text
      ).toMatch(/Budget must be a positive integer/);

      const asOfResult = await client.callTool({
        name: "muninn_kernel",
        arguments: { budget: 300, as_of: "2026-01-01T00:00:00Z" },
      });
      expect((asOfResult as { isError?: boolean }).isError).toBeUndefined();
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("estimates tokens and truncates at word boundaries deterministically", () => {
    expect(estimateKernelTokens("")).toBe(0);
    expect(estimateKernelTokens("abcd")).toBe(1);
    expect(estimateKernelTokens("abcde")).toBe(2);
    expect(tokenEstimate("abcde")).toBe(2);

    const truncated = truncateKernelText("one two three four five", 20);
    expect(truncated).toBe("one two [truncated]");
    expect(truncated!.length).toBeLessThanOrEqual(20);

    const built = buildKernelResult({
      projectName: "demo",
      budget: 100,
      candidates: [
        {
          id: "b",
          category: "decision",
          title: "B",
          content: "second entry content",
          topic_key: "b.key",
          scope: "project",
          created_at: "2026-01-01 00:00:00",
          updated_at: "2026-01-01 00:00:00",
        },
        {
          id: "a",
          category: "decision",
          title: "A",
          content: "first entry content",
          topic_key: "a.key",
          scope: "project",
          created_at: "2026-01-01 00:00:00",
          updated_at: "2026-01-01 00:00:00",
        },
      ],
    });
    expect(built.entries.map((entry) => entry.id)).toEqual(["a", "b"]);
    expect(built.usedTokens).toBe(estimateKernelTokens(built.markdown));
    expect(built.usedTokens).toBeLessThanOrEqual(100);
  });
});
