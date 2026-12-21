import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  MUNINN_DEDICATED_HEADING,
  MUNINN_DEDICATED_RULES,
  MUNINN_RULES_BLOCK,
  MUNINN_RULES_BULLETS,
  MUNINN_RULES_END,
  MUNINN_RULES_START,
  buildFallbackServerInstructions,
  buildServerInstructionsFromRules,
} from "../src/agent-rules.js";
import {
  MUNINN_DEDICATED_RULES as REEXPORTED_DEDICATED,
  MUNINN_RULES_BLOCK as REEXPORTED_BLOCK,
  MUNINN_RULES_BULLETS as REEXPORTED_BULLETS,
  RULES_BULLETS,
} from "../src/setup/rules-target.js";
import { TOOL_REGISTRY, buildServerInstructions } from "../src/mcp/server.js";

describe("shared agent rules", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "muninn-agent-rules-"));
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("covers every registered MCP tool in the shared bullets", () => {
    const toolNames = Object.values(TOOL_REGISTRY).map((tool) => tool.name);
    expect(toolNames).toHaveLength(14);
    const text = MUNINN_RULES_BULLETS.join("\n");
    for (const name of toolNames) {
      expect(text, name).toContain(`\`${name}\``);
    }
  });

  it("builds the marked block and dedicated file from the same bullets", () => {
    expect(MUNINN_RULES_BLOCK.startsWith(MUNINN_RULES_START)).toBe(true);
    expect(MUNINN_RULES_BLOCK.endsWith(MUNINN_RULES_END)).toBe(true);
    expect(MUNINN_RULES_BLOCK).toContain("## Muninn project memory");
    expect(MUNINN_DEDICATED_RULES.startsWith(MUNINN_DEDICATED_HEADING)).toBe(
      true
    );
    expect(MUNINN_DEDICATED_RULES).not.toContain(MUNINN_RULES_START);
    expect(MUNINN_DEDICATED_RULES).toContain(MUNINN_RULES_BULLETS.join("\n"));
  });

  it("re-exports the same constants from the setup writer", () => {
    expect(REEXPORTED_BULLETS).toBe(MUNINN_RULES_BULLETS);
    expect(REEXPORTED_BLOCK).toBe(MUNINN_RULES_BLOCK);
    expect(REEXPORTED_DEDICATED).toBe(MUNINN_DEDICATED_RULES);
    expect(RULES_BULLETS).toBe(MUNINN_RULES_BULLETS);
  });

  it("derives the instructions helper exactly from the shared bullets", () => {
    expect(buildServerInstructionsFromRules("Header.")).toBe(
      ["Header.", "Rules:", ...MUNINN_RULES_BULLETS].join("\n")
    );
  });

  it("derives normal, session-aware and fallback instructions from the same text", () => {
    const bullets = MUNINN_RULES_BULLETS.join("\n");
    const normals = buildServerInstructions(tempDir);
    const sessionAware = buildServerInstructions(tempDir, true);
    const fallback = buildFallbackServerInstructions();

    for (const [label, instructions] of [
      ["normal", normals],
      ["session", sessionAware],
      ["fallback", fallback],
    ] as const) {
      expect(instructions, label).toContain(bullets);
      expect(instructions, label).toContain("muninn_explore");
      expect(instructions, label).toContain("muninn_graph");
      expect(instructions, label).toContain("muninn_code_search");
      expect(instructions, label).toContain("muninn_verify_contract");
      expect(instructions, label).toContain("supersedes");
      expect(instructions, label).toContain("includeSuperseded");
    }

    expect(normals).toContain(path.basename(tempDir));
    expect(normals).toContain('action `use`');
    expect(sessionAware).toContain("DSH");
    expect(fallback).toContain("persistent project memory");
  });
});
