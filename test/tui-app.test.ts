import { describe, expect, it, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MemoryService } from "../src/service/memory-service.js";
import { parseInput, resolveProjectBranch, runTui } from "../src/tui/app.js";
import type { TuiWriteStream } from "../src/tui/app.js";

const FIXED_NOW = Date.parse("2026-01-01T00:05:00Z");

describe("TUI runner (script mode)", () => {
  let tempDir: string;
  let service: MemoryService;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "muninn-tui-app-"));
    service = new MemoryService({ dbPath: ":memory:", projectRoot: tempDir });
  });

  afterEach(() => {
    service.close(true);
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  function project() {
    return { name: "TUI test", root: tempDir, branch: null };
  }

  function capture(): {
    output: TuiWriteStream;
    read: () => string;
  } {
    let text = "";
    return {
      output: {
        write(chunk: string) {
          text += chunk;
          return true;
        },
        columns: 100,
        rows: 30,
        isTTY: false,
      },
      read: () => text,
    };
  }

  it("creates an observation through the real runner", async () => {
    const sink = capture();
    const result = await runTui({
      service,
      project: project(),
      script: "n,type:App entry,tab,type:app-key,tab,type:Body text,ctrl+s,q",
      output: sink.output,
      width: 100,
      height: 20,
      now: () => FIXED_NOW,
    });

    expect(result.quit).toBe(true);
    expect(result.frames).toBeGreaterThan(2);
    expect(sink.read()).toContain("App entry");
    expect(sink.read()).toContain('Saved "App entry"');
    const current = service.listObservations({ key: "app-key" });
    expect(current).toHaveLength(1);
    expect(current[0].title).toBe("App entry");
    expect(current[0].is_current).toBe(true);
  });

  it("shows a duplicate error, then supersedes and renders history and timeline", async () => {
    const sink = capture();
    const script = [
      "n",
      "type:Audit entry",
      "tab",
      "type:audit-key",
      "tab",
      "type:First body.",
      "ctrl+s",
      "n",
      "type:Duplicate",
      "tab",
      "type:audit-key",
      "tab",
      "type:Second body.",
      "ctrl+s",
      "esc",
      "s",
      "type:Audit replacement",
      "tab",
      "type:Replacement body.",
      "ctrl+s",
      "h",
      "enter",
      "3",
      "q",
    ].join(",");

    const result = await runTui({
      service,
      project: project(),
      script,
      output: sink.output,
      width: 100,
      height: 20,
      now: () => FIXED_NOW,
    });

    const text = sink.read();
    expect(result.quit).toBe(true);
    expect(text).toContain("already exists");
    expect(text).toContain("--supersedes audit-key");
    expect(text).toContain("Superseded. New current entry");
    expect(text).toContain("x superseded");
    expect(text).toContain("● current");
    expect(text).toContain("supersedes:");
    expect(text).toContain("supersession");
    expect(text).toContain("replaces:");

    const current = service.listObservations({ key: "audit-key" });
    expect(current).toHaveLength(1);
    expect(current[0].title).toBe("Audit replacement");

    const history = service.getObservationHistory("audit-key");
    expect(history.entries.map((entry) => entry.title)).toEqual([
      "Audit entry",
      "Audit replacement",
    ]);
    expect(history.entries[0].status).toBe("superseded");
    expect(history.entries[0].superseded_by).toBe(history.entries[1].id);
    expect(history.entries[1].supersedes).toBe(history.entries[0].id);
    expect(history.entries[1].is_current).toBe(true);

    const timeline = service.getTimeline({ scope: "project" });
    expect(
      timeline.some(
        (event) =>
          event.type === "supersession" &&
          event.replaces_id === history.entries[1].id
      )
    ).toBe(true);
  });

  it("renders plain frames without entering the alternate screen", async () => {
    const sink = capture();
    await runTui({
      service,
      project: project(),
      scriptKeys: [],
      output: sink.output,
      width: 80,
      height: 20,
      now: () => FIXED_NOW,
    });
    const text = sink.read();
    expect(text).toContain("No active entries");
    expect(text).not.toContain("\x1b[?1049h");
    expect(text).not.toContain("\x1b[?25l");
    expect(text).not.toContain("\x1b[");
  });

  it("accepts scriptKeys arrays and exits without a q key", async () => {
    const sink = capture();
    const result = await runTui({
      service,
      project: project(),
      scriptKeys: ["3"],
      output: sink.output,
      width: 80,
      height: 20,
      now: () => FIXED_NOW,
    });
    expect(result.quit).toBe(false);
    expect(result.state.screen).toBe("timeline");
    expect(sink.read()).toContain("Timeline");
  });

  it("requires a TTY for interactive mode", async () => {
    const sink = capture();
    await expect(
      runTui({
        service,
        project: project(),
        input: { isTTY: false },
        output: sink.output,
        width: 80,
        height: 20,
      })
    ).rejects.toThrow(/TTY/);
  });

  it("resolves a null branch outside a git worktree", () => {
    expect(resolveProjectBranch(tempDir)).toBeNull();
  });

  it("parses terminal escape sequences and control keys", () => {
    expect(parseInput("\x1b[A\x1b[B\x1b[C\x1b[D")).toEqual([
      "up",
      "down",
      "right",
      "left",
    ]);
    expect(parseInput("\x1b[5~\x1b[6~\x1b[Z")).toEqual([
      "pgup",
      "pgdn",
      "shift+tab",
    ]);
    expect(parseInput("\r\t\x7f\x13\x03\x1b")).toEqual([
      "enter",
      "tab",
      "backspace",
      "ctrl+s",
      "ctrl+c",
      "esc",
    ]);
    expect(parseInput("a数据库")).toEqual(["a", "数", "据", "库"]);
    expect(parseInput("\x1b[1;5A")).toEqual([]);
    expect(parseInput("\x1bOP")).toEqual([]);
  });
});
