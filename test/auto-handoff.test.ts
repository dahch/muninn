import { describe, it, expect, afterEach, vi } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  extractNextSteps,
  handleAutoHandoffCommand,
  parseClaudeTranscript,
  truncateSummary,
} from "../src/commands/auto-handoff.js";
import { handleSessionEndHook } from "../src/commands/hook.js";
import { MemoryService } from "../src/service/memory-service.js";

const roots: string[] = [];

function tempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `muninn-${prefix}-`)));
  roots.push(dir);
  return dir;
}

function git(root: string, args: string[]): string {
  const result = spawnSync("git", args, { cwd: root, encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  }
  return (result.stdout ?? "").trim();
}

function makeRepo(): string {
  const repo = tempDir("auto-repo");
  git(repo, ["init", "-q"]);
  git(repo, ["config", "user.email", "test@example.com"]);
  git(repo, ["config", "user.name", "Muninn Test"]);
  git(repo, ["symbolic-ref", "HEAD", "refs/heads/main"]);
  fs.mkdirSync(path.join(repo, "src"), { recursive: true });
  fs.writeFileSync(path.join(repo, "README.md"), "# Fixture\n");
  fs.writeFileSync(path.join(repo, "src", "app.ts"), "export const version = 1;\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-q", "-m", "initial commit"]);
  fs.writeFileSync(path.join(repo, "src", "app.ts"), "export const version = 2;\n");
  fs.writeFileSync(path.join(repo, "new-file.txt"), "untracked fixture\n");
  return repo;
}

function makeTranscript(): string {
  const dir = tempDir("auto-transcript");
  const file = path.join(dir, "transcript.jsonl");
  const longFiller = "summary filler ".repeat(80);
  const lines = [
    JSON.stringify({
      type: "user",
      message: { role: "user", content: "Build the auto handoff feature" },
    }),
    JSON.stringify({
      type: "user",
      message: {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "tool-1", content: "SHOULD_NOT_APPEAR" },
        ],
      },
    }),
    JSON.stringify({
      type: "assistant",
      message: {
        role: "assistant",
        content: [
          {
            type: "text",
            text:
              "Implemented the heuristic handoff.\n" +
              "Next steps:\n" +
              "- [ ] Add integration tests\n" +
              "- [ ] Update documentation\n" +
              "TODO: remove temporary flag\n" +
              longFiller +
              "TAIL_MARKER",
          },
        ],
      },
    }),
  ];
  fs.writeFileSync(file, `${lines.join("\n")}\n`);
  return file;
}

function captureConsole(): {
  log: ReturnType<typeof vi.spyOn>;
  error: ReturnType<typeof vi.spyOn>;
  output: () => string;
  errors: () => string;
} {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  return {
    log,
    error,
    output: () => log.mock.calls.map((call) => call.join(" ")).join("\n"),
    errors: () => error.mock.calls.map((call) => call.join(" ")).join("\n"),
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = 0;
  while (roots.length > 0) {
    fs.rmSync(roots.pop()!, { recursive: true, force: true });
  }
});

describe("transcript heuristics", () => {
  it("parses string and block content while ignoring tool_result blocks", () => {
    const raw = [
      JSON.stringify({
        type: "user",
        message: { role: "user", content: "First user message" },
      }),
      JSON.stringify({
        type: "user",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "1", content: "ignore" }],
        },
      }),
      JSON.stringify({
        role: "assistant",
        content: [
          { type: "text", text: "First assistant paragraph" },
          { type: "tool_use", id: "2", name: "bash", input: { command: "ls" } },
          { type: "text", text: "Second assistant paragraph" },
        ],
      }),
    ].join("\n");
    expect(parseClaudeTranscript(raw)).toEqual([
      { role: "user", text: "First user message" },
      { role: "assistant", text: "First assistant paragraph\nSecond assistant paragraph" },
    ]);
  });

  it("extracts checkbox, TODO and Next steps section items without duplicates", () => {
    const steps = extractNextSteps(
      [
        "Some prose",
        "- [ ] Add integration tests",
        "- [x] Completed item",
        "TODO: remove temporary flag",
        "## Next steps",
        "- Ship the PR",
        "1. Update documentation",
        "2. Run the benchmark",
        "- [ ] Add integration tests",
      ].join("\n")
    );
    expect(steps).toEqual([
      "Add integration tests",
      "remove temporary flag",
      "Ship the PR",
      "Update documentation",
      "Run the benchmark",
    ]);
  });

  it("truncates summaries at the configured limit with an ellipsis", () => {
    const text = `${"word ".repeat(200)}TAIL_MARKER`;
    const truncated = truncateSummary(text, 600);
    expect(truncated.length).toBe(600);
    expect(truncated.endsWith("…")).toBe(true);
    expect(truncated).not.toContain("TAIL_MARKER");
  });
});

describe("muninn handoff auto", () => {
  it("builds and saves a handoff from a transcript and git changes", async () => {
    const repo = makeRepo();
    const transcript = makeTranscript();
    const captured = captureConsole();
    process.exitCode = 0;

    await handleAutoHandoffCommand({
      "--project": repo,
      "--transcript": transcript,
      "--json": true,
    });

    expect(process.exitCode ?? 0).toBe(0);
    const result = JSON.parse(captured.output()) as {
      created: boolean;
      id: string;
      goal: string;
      state: string;
      next: string[];
      files: string[];
      skipped: boolean;
      reason: string | null;
    };
    expect(Object.keys(result).sort()).toEqual([
      "created",
      "files",
      "goal",
      "id",
      "next",
      "reason",
      "skipped",
      "state",
    ]);
    expect(result.created).toBe(true);
    expect(result.skipped).toBe(false);
    expect(result.reason).toBeNull();
    expect(result.goal).toBe("Build the auto handoff feature");
    expect(result.goal).not.toContain("SHOULD_NOT_APPEAR");
    expect(result.state).toContain("Branch: main.");
    expect(result.state).toContain("src/app.ts");
    expect(result.state).toContain("new-file.txt");
    expect(result.state).toContain("Last assistant message:");
    expect(result.state).toContain("…");
    expect(result.state).not.toContain("TAIL_MARKER");
    expect(result.state).not.toContain("SHOULD_NOT_APPEAR");
    expect(result.state.length).toBeLessThan(1_000);
    expect(result.next).toEqual([
      "Add integration tests",
      "Update documentation",
      "remove temporary flag",
    ]);
    expect(result.files).toEqual(
      expect.arrayContaining(["src/app.ts", "new-file.txt"])
    );

    const service = new MemoryService({ projectRoot: repo });
    try {
      const handoff = service.getActiveHandoff();
      expect(handoff).not.toBeNull();
      expect(handoff!.id).toBe(result.id);
      expect(handoff!.agent).toBe("muninn-auto");
      expect(handoff!.tags).toEqual(["auto"]);
      expect(handoff!.branch).toBe("main");
      expect(handoff!.next_steps).toEqual(result.next);
      expect(handoff!.files_touched).toEqual(result.files);
    } finally {
      service.close(true);
    }
  });

  it("leaves an active handoff untouched unless --force is supplied", async () => {
    const repo = makeRepo();
    const transcript = makeTranscript();
    const captured = captureConsole();
    process.exitCode = 0;

    await handleAutoHandoffCommand({
      "--project": repo,
      "--transcript": transcript,
      "--json": true,
    });
    const first = JSON.parse(captured.output()) as { id: string };
    captured.log.mockClear();

    await handleAutoHandoffCommand({
      "--project": repo,
      "--transcript": transcript,
      "--json": true,
    });
    expect(process.exitCode ?? 0).toBe(0);
    const skipped = JSON.parse(captured.output()) as {
      created: boolean;
      id: string | null;
      skipped: boolean;
      reason: string;
    };
    expect(skipped.created).toBe(false);
    expect(skipped.skipped).toBe(true);
    expect(skipped.id).toBeNull();
    expect(skipped.reason).toMatch(/active handoff/i);
    expect(skipped.reason).toContain("--force");

    let service = new MemoryService({ projectRoot: repo });
    try {
      expect(service.getActiveHandoff()?.id).toBe(first.id);
    } finally {
      service.close(true);
    }

    captured.log.mockClear();
    await handleAutoHandoffCommand({
      "--project": repo,
      "--transcript": transcript,
      "--json": true,
      "--force": true,
    });
    const forced = JSON.parse(captured.output()) as {
      created: boolean;
      id: string;
      state: string;
      skipped: boolean;
    };
    expect(forced.created).toBe(true);
    expect(forced.id).not.toBe(first.id);
    expect(forced.skipped).toBe(false);
    expect(forced.state).toContain("Supersedes active handoff");
    expect(forced.state).toContain("--force");

    service = new MemoryService({ projectRoot: repo });
    try {
      const old = service.getHandoff(first.id);
      expect(old?.status).toBe("superseded");
      expect(old?.superseded_by).toBe(forced.id);
      expect(service.getActiveHandoff()?.id).toBe(forced.id);
    } finally {
      service.close(true);
    }
  });

  it("previews without saving with --dry-run", async () => {
    const repo = makeRepo();
    const transcript = makeTranscript();
    const captured = captureConsole();
    process.exitCode = 0;

    await handleAutoHandoffCommand({
      "--project": repo,
      "--transcript": transcript,
      "--dry-run": true,
      "--json": true,
    });
    expect(process.exitCode ?? 0).toBe(0);
    const result = JSON.parse(captured.output()) as {
      created: boolean;
      id: string | null;
      goal: string;
      state: string;
      skipped: boolean;
      reason: string;
      next: string[];
      files: string[];
    };
    expect(result.created).toBe(false);
    expect(result.id).toBeNull();
    expect(result.skipped).toBe(false);
    expect(result.reason).toMatch(/dry run/i);
    expect(result.goal).toBe("Build the auto handoff feature");
    expect(result.state).toContain("Branch: main.");
    expect(result.next.length).toBe(3);
    expect(result.files.length).toBeGreaterThan(0);

    const service = new MemoryService({ projectRoot: repo });
    try {
      expect(service.getActiveHandoff()).toBeNull();
    } finally {
      service.close(true);
    }
  });

  it("fails clearly without a transcript and without git changes", async () => {
    const dir = tempDir("auto-empty");
    const captured = captureConsole();
    process.exitCode = 0;

    await handleAutoHandoffCommand({
      "--project": dir,
      "--transcript": path.join(dir, "missing.jsonl"),
      "--json": true,
    });
    expect(process.exitCode).toBe(1);
    expect(captured.log).not.toHaveBeenCalled();
    expect(captured.errors()).toMatch(/transcript/i);
    expect(captured.errors()).toMatch(/changes/i);
  });
});

describe("muninn hook session-end", () => {
  it("creates a handoff from hook JSON on stdin and writes subtle stderr info", async () => {
    const repo = makeRepo();
    const transcript = makeTranscript();
    const captured = captureConsole();
    process.exitCode = 0;

    await handleSessionEndHook({}, async () =>
      JSON.stringify({
        session_id: "session-42",
        transcript_path: transcript,
        cwd: repo,
        hook_event_name: "SessionEnd",
      })
    );

    expect(process.exitCode ?? 0).toBe(0);
    expect(captured.log).not.toHaveBeenCalled();
    expect(captured.errors()).toContain("auto-handoff saved");

    const service = new MemoryService({ projectRoot: repo });
    try {
      const handoff = service.getActiveHandoff();
      expect(handoff).not.toBeNull();
      expect(handoff!.agent).toBe("muninn-auto");
      expect(handoff!.tags).toEqual(["auto"]);
      expect(handoff!.session_id).toBe("session-42");
      expect(handoff!.goal).toBe("Build the auto handoff feature");
    } finally {
      service.close(true);
    }
  });

  it("exits cleanly and logs invalid, empty and missing-transcript input", async () => {
    const cases: Array<{ name: string; input: (dir: string) => string }> = [
      { name: "invalid json", input: () => "{not valid json" },
      { name: "empty stdin", input: () => "" },
      {
        name: "missing transcript",
        input: (dir) =>
          JSON.stringify({
            session_id: "s",
            transcript_path: path.join(dir, "does-not-exist.jsonl"),
            cwd: dir,
            hook_event_name: "SessionEnd",
          }),
      },
    ];

    for (const entry of cases) {
      const dir = tempDir(`auto-hook-${entry.name.replace(/\s+/g, "-")}`);
      const captured = captureConsole();
      process.exitCode = 1;
      await expect(
        handleSessionEndHook({ "--project": dir }, async () => entry.input(dir))
      ).resolves.toBeUndefined();
      expect(process.exitCode, entry.name).toBe(0);
      expect(captured.log, entry.name).not.toHaveBeenCalled();
      const logPath = path.join(dir, ".muninn", "hook.log");
      expect(fs.existsSync(logPath), entry.name).toBe(true);
      expect(fs.readFileSync(logPath, "utf8"), entry.name).toMatch(/session-end error/);
      captured.log.mockRestore();
      captured.error.mockRestore();
    }
  });
});
