import { describe, it, expect, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  HOOK_END_COMMAND,
  HOOK_START_COMMAND,
  getHooksStatus,
  setupHooks,
  uninstallHooks,
} from "../src/setup/hooks-target.js";
import { handleHooksCommand } from "../src/commands/hooks.js";

const roots: string[] = [];

function tempSettings(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "muninn-hooks-")));
  roots.push(dir);
  return path.join(dir, "settings.json");
}

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = 0;
  while (roots.length > 0) {
    fs.rmSync(roots.pop()!, { recursive: true, force: true });
  }
});

function tempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `muninn-${prefix}-`)));
  roots.push(dir);
  return dir;
}

function hookCommands(value: unknown): string[] {
  const commands: string[] = [];
  if (typeof value !== "object" || value === null) return commands;
  if (Array.isArray(value)) {
    for (const item of value) commands.push(...hookCommands(item));
    return commands;
  }
  const record = value as Record<string, unknown>;
  if (record.type === "command" && typeof record.command === "string") {
    commands.push(record.command.trim());
  }
  for (const child of Object.values(record)) commands.push(...hookCommands(child));
  return commands;
}

function readJson(file: string): any {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

describe("Claude Code session hooks", () => {
  it("installs both hooks, preserves unrelated settings, and is idempotent", () => {
    const file = tempSettings();
    fs.writeFileSync(
      file,
      JSON.stringify(
        {
          model: "sonnet",
          hooks: { Stop: [{ hooks: [{ type: "command", command: "echo done" }] }] },
        },
        null,
        2
      )
    );

    const report = setupHooks({ path: file });
    expect(report.outcome).toBe("written");
    expect(report.changed).toBe(true);
    expect(report.state).toBe("present");

    const parsed = readJson(file);
    expect(parsed.model).toBe("sonnet");
    expect(parsed.hooks.Stop[0].hooks[0].command).toBe("echo done");
    expect(parsed.hooks.SessionStart[0].hooks[0]).toEqual({
      type: "command",
      command: HOOK_START_COMMAND,
    });
    expect(parsed.hooks.SessionEnd[0].hooks[0].command).toBe(HOOK_END_COMMAND);

    const before = fs.readFileSync(file, "utf8");
    const second = setupHooks({ path: file });
    expect(second.outcome).toBe("present");
    expect(second.changed).toBe(false);
    expect(fs.readFileSync(file, "utf8")).toBe(before);
    expect(getHooksStatus({ path: file }).state).toBe("present");
  });

  it("creates a private settings file when none exists", () => {
    const file = tempSettings();
    const report = setupHooks({ path: file });
    expect(report.outcome).toBe("written");
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(readJson(file).hooks.SessionStart).toBeDefined();
  });

  it("does not write in a dry run", () => {
    const file = tempSettings();
    const report = setupHooks({ path: file, dryRun: true });
    expect(report.outcome).toBe("written");
    expect(report.dryRun).toBe(true);
    expect(fs.existsSync(file)).toBe(false);
  });

  it("reports a malformed settings file instead of overwriting it", () => {
    const file = tempSettings();
    fs.writeFileSync(file, "{not json", "utf8");
    const report = setupHooks({ path: file });
    expect(report.outcome).toBe("failed");
    expect(report.state).toBe("malformed");
    expect(fs.readFileSync(file, "utf8")).toBe("{not json");
  });

  it("fills a partial installation", () => {
    const file = tempSettings();
    fs.writeFileSync(
      file,
      JSON.stringify({
        hooks: {
          SessionStart: [{ hooks: [{ type: "command", command: HOOK_START_COMMAND }] }],
        },
      })
    );
    expect(getHooksStatus({ path: file }).state).toBe("partial");
    const report = setupHooks({ path: file });
    expect(report.outcome).toBe("written");
    expect(getHooksStatus({ path: file }).missing).toEqual([]);
  });

  it("skips a conflicting hooks shape without --force", () => {
    const file = tempSettings();
    fs.writeFileSync(file, JSON.stringify({ hooks: [] }));
    const report = setupHooks({ path: file });
    expect(report.outcome).toBe("skipped");
    expect(fs.readFileSync(file, "utf8")).toBe(JSON.stringify({ hooks: [] }));
  });

  it("removes only the Muninn hooks on uninstall", () => {
    const file = tempSettings();
    fs.writeFileSync(
      file,
      JSON.stringify({
        model: "sonnet",
        hooks: { Stop: [{ hooks: [{ type: "command", command: "echo done" }] }] },
      })
    );
    setupHooks({ path: file });
    const report = uninstallHooks({ path: file });
    expect(report.outcome).toBe("written");

    const parsed = readJson(file);
    expect(parsed.model).toBe("sonnet");
    expect(parsed.hooks.Stop[0].hooks[0].command).toBe("echo done");
    expect(parsed.hooks.SessionStart).toBeUndefined();
    expect(parsed.hooks.SessionEnd).toBeUndefined();
    expect(getHooksStatus({ path: file }).state).toBe("absent");
  });

  it("installs the optional auto-handoff hook idempotently and reports present/outdated", async () => {
    const project = tempDir("hooks-auto");
    const settings = path.join(project, ".claude", "settings.json");
    fs.mkdirSync(path.dirname(settings), { recursive: true });
    fs.writeFileSync(
      settings,
      JSON.stringify(
        {
          model: "sonnet",
          hooks: {
            SessionEnd: [
              { hooks: [{ type: "command", command: "echo custom session end" }] },
            ],
          },
        },
        null,
        2
      )
    );

    const run = async (
      subcommand: string,
      extra: Record<string, string | boolean> = {}
    ): Promise<string> => {
      const lines: string[] = [];
      const spy = vi
        .spyOn(console, "log")
        .mockImplementation((...values: unknown[]) => {
          lines.push(values.map(String).join(" "));
        });
      try {
        await handleHooksCommand(subcommand, {
          "--agent": "claude",
          "--scope": "project",
          "--project": project,
          ...extra,
        });
      } finally {
        spy.mockRestore();
      }
      return lines.join("\n");
    };

    const first = JSON.parse(
      await run("install", { "--auto-handoff": true, "--json": true })
    ) as { outcome: string; changed: boolean; state: string };
    expect(first.outcome).toBe("written");
    expect(first.changed).toBe(true);
    expect(first.state).toBe("present");

    const parsed = readJson(settings);
    expect(parsed.model).toBe("sonnet");
    const commands = hookCommands(parsed.hooks);
    expect(commands).toContain("echo custom session end");
    expect(commands).toContain(HOOK_START_COMMAND);
    expect(commands).toContain(HOOK_END_COMMAND);
    expect(commands).toContain("muninn hook session-end");
    expect(commands).toContain("muninn hook after-edit --quiet");

    const before = fs.readFileSync(settings, "utf8");
    const second = JSON.parse(
      await run("install", { "--auto-handoff": true, "--json": true })
    ) as { outcome: string; changed: boolean };
    expect(second.outcome).toBe("present");
    expect(second.changed).toBe(false);
    expect(fs.readFileSync(settings, "utf8")).toBe(before);

    const status = JSON.parse(
      await run("status", { "--auto-handoff": true, "--json": true })
    ) as { state: string; autoHandoff: string; autoHandoffCommand: string };
    expect(status.state).toBe("present");
    expect(status.autoHandoff).toBe("present");
    expect(status.autoHandoffCommand).toBe("muninn hook session-end");

    const textStatus = await run("status", { "--auto-handoff": true });
    expect(textStatus).toContain("present");
    expect(textStatus).toContain("Auto-handoff");

    const outdatedSettings = readJson(settings);
    outdatedSettings.hooks.SessionEnd = outdatedSettings.hooks.SessionEnd.map(
      (item: any) => ({
        ...item,
        hooks: item.hooks.map((hook: any) =>
          hook.command === "muninn hook session-end"
            ? { ...hook, command: "muninn hook session-end --legacy" }
            : hook
        ),
      })
    );
    fs.writeFileSync(settings, JSON.stringify(outdatedSettings, null, 2));
    const outdated = JSON.parse(
      await run("status", { "--auto-handoff": true, "--json": true })
    ) as { state: string; autoHandoff: string; autoHandoffFound?: string };
    expect(outdated.state).toBe("outdated");
    expect(outdated.autoHandoff).toBe("outdated");
    expect(outdated.autoHandoffFound).toBe("muninn hook session-end --legacy");

    const repaired = JSON.parse(
      await run("install", { "--auto-handoff": true, "--json": true })
    ) as { outcome: string; state: string };
    expect(repaired.outcome).toBe("written");
    expect(repaired.state).toBe("present");
    expect(hookCommands(readJson(settings).hooks)).toContain("muninn hook session-end");
  });

  it("leaves the default install unchanged without --auto-handoff", async () => {
    const project = tempDir("hooks-default");
    await handleHooksCommand("install", {
      "--agent": "claude",
      "--scope": "project",
      "--project": project,
    });
    const settings = path.join(project, ".claude", "settings.json");
    const commands = hookCommands(readJson(settings).hooks);
    expect(commands).toContain(HOOK_END_COMMAND);
    expect(commands).not.toContain("muninn hook session-end");
  });
});
