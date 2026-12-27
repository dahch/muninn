import { describe, expect, it } from "vitest";
import { parseNdjson } from "../bench/value-ab/harness/lib.mjs";

describe("value-ab NDJSON Muninn metrics", () => {
  it("separates toolName/codemode attribution and counts codemode arg mentions (a toolName filter would report 0 for codemode)", () => {
    const ndjson = [
      JSON.stringify({
        type: "event",
        event: {
          type: "tool_call",
          id: "direct-search",
          toolName: "mcp__muninn__muninn_search",
          input: { query: "wal", maxTokens: 2000 },
        },
      }),
      JSON.stringify({
        type: "event",
        event: {
          type: "tool_call",
          id: "codemode-1",
          toolName: "codemode",
          input: {
            code: [
              'await tools.mcp__muninn__muninn_search({ query: "wal", maxTokens: 4000 });',
              'await tools.mcp__muninn__muninn_context({ query: "wal" });',
            ].join("\n"),
          },
        },
      }),
      JSON.stringify({
        type: "event",
        event: {
          type: "tool_call",
          id: "shell-1",
          toolName: "shell_command",
          input: { command: "muninn memory search --max-tokens 100" },
        },
      }),
      JSON.stringify({
        type: "result",
        result: { turnCount: 1 },
      }),
    ].join("\n");

    const parsed = parseNdjson(ndjson);
    const metrics = parsed.muninn;

    expect(metrics.mcpCalls).toBe(3);
    expect(metrics.mcpCallsFromToolName).toBe(1);
    expect(metrics.mcpCallsFromCodemode).toBe(2);
    expect(metrics.mcpCallsFromToolName + metrics.mcpCallsFromCodemode).toBe(
      metrics.mcpCalls
    );

    // A `toolName == "mcp__muninn__*"` filter would count only the direct call
    // and report 0 MCP calls for the codemode event (case b).
    const toolNameFilterCalls = Object.entries(parsed.toolCalls.byName)
      .filter(([name]) => name.startsWith("mcp__muninn__"))
      .reduce((sum, [, count]) => sum + Number(count), 0);
    expect(toolNameFilterCalls).toBe(1);
    expect(metrics.mcpCalls - toolNameFilterCalls).toBe(2);
    expect(metrics.mcpCallsFromCodemode).toBe(2);
    expect(metrics.mcpToolCallsByName).toMatchObject({
      "mcp__muninn__muninn_search": 2,
      "mcp__muninn__muninn_context": 1,
    });

    expect(metrics.maxTokensArgCalls).toBe(1);
    expect(metrics.maxTokensArgMentionsInCodemode).toBe(1);
    expect(metrics.budgetArgCalls).toBe(0);
    expect(metrics.budgetArgMentionsInCodemode).toBe(0);
    expect(metrics.cliMaxTokensCalls).toBe(1);
  });
});
