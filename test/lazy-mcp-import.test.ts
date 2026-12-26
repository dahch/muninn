import { describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ loaded: false, started: false }));

vi.mock("../src/mcp/server.js", () => {
  state.loaded = true;
  return {
    startMcpServer: vi.fn(async () => {
      state.started = true;
      return { transport: null };
    }),
  };
});

describe("lazy MCP server import", () => {
  it("does not import mcp/server when memory command or CLI modules load", async () => {
    expect(state.loaded).toBe(false);
    await import("../src/commands/memory.js");
    await import("../src/cli.js");
    expect(state.loaded).toBe(false);
  });

  it("imports mcp/server only when handling mcp run", async () => {
    expect(state.loaded).toBe(false);
    const { handleMcpCommand } = await import("../src/commands/memory.js");
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      await handleMcpCommand("run", { "--help": true });
      expect(state.loaded).toBe(false);
      await handleMcpCommand("run", {});
      expect(state.loaded).toBe(true);
      expect(state.started).toBe(true);
    } finally {
      logSpy.mockRestore();
    }
  });
});
