import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  MUNINN_DEDICATED_RULES,
  MUNINN_RULES_BLOCK,
  MUNINN_RULES_END,
  MUNINN_RULES_START,
  getRulesTargetStatus,
  setupRulesTarget,
} from "../src/setup/rules-target.js";
import {
  MUNINN_DEDICATED_RULES as SHARED_DEDICATED,
  MUNINN_RULES_BLOCK as SHARED_BLOCK,
} from "../src/agent-rules.js";
import { handleSetupCommand } from "../src/commands/setup.js";

describe("managed rules freshness", () => {
  let project: string;
  let home: string;
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    project = fs.mkdtempSync(path.join(os.tmpdir(), "muninn-rules-project-"));
    home = fs.mkdtempSync(path.join(os.tmpdir(), "muninn-rules-home-"));
    logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    process.exitCode = 0;
  });

  afterEach(() => {
    logSpy.mockRestore();
    errorSpy.mockRestore();
    process.exitCode = 0;
    fs.rmSync(project, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  });

  function loggedText(): string {
    return [
      ...logSpy.mock.calls.map((call: unknown[]) => call.join(" ")),
      ...errorSpy.mock.calls.map((call: unknown[]) => call.join(" ")),
    ].join("\n");
  }

  it("uses the shared block and dedicated file as the source of truth", () => {
    expect(MUNINN_RULES_BLOCK).toBe(SHARED_BLOCK);
    expect(MUNINN_DEDICATED_RULES).toBe(SHARED_DEDICATED);
  });

  it("reports an outdated marked block without writing, refreshes it, and is then present", async () => {
    const rulesPath = path.join(project, ".cursorrules");
    const prefix = "# Project\n\nKeep me.\n\n";
    const outdated =
      `${prefix}${MUNINN_RULES_START}\n## Muninn project memory\n\n` +
      `- old rule\n${MUNINN_RULES_END}\n`;
    fs.writeFileSync(rulesPath, outdated);

    const status = getRulesTargetStatus({
      path: rulesPath,
      agents: ["cursor"],
      projectPath: project,
    });
    expect(status.state).toBe("outdated");
    expect(fs.readFileSync(rulesPath, "utf8")).toBe(outdated);

    await handleSetupCommand({
      "--home": home,
      "--project": project,
      "--agent": "cursor",
      "--components": "rules",
      "--status": true,
    });
    expect(process.exitCode).toBe(0);
    expect(loggedText()).toContain("State:   outdated");
    expect(loggedText()).toContain("run setup without --status to refresh");
    expect(fs.readFileSync(rulesPath, "utf8")).toBe(outdated);

    logSpy.mockClear();
    errorSpy.mockClear();
    await handleSetupCommand({
      "--home": home,
      "--project": project,
      "--agent": "cursor",
      "--components": "rules",
      "--dry-run": true,
    });
    expect(process.exitCode).toBe(0);
    expect(loggedText()).toContain("Outcome: written");
    expect(loggedText()).toContain("Dry run: no files were written");
    expect(fs.readFileSync(rulesPath, "utf8")).toBe(outdated);

    logSpy.mockClear();
    errorSpy.mockClear();
    await handleSetupCommand({
      "--home": home,
      "--project": project,
      "--agent": "cursor",
      "--components": "rules",
    });
    expect(process.exitCode).toBe(0);
    expect(loggedText()).toContain("Outcome: written");
    const refreshed = fs.readFileSync(rulesPath, "utf8");
    expect(refreshed.startsWith(prefix)).toBe(true);
    expect(refreshed).toContain(MUNINN_RULES_BLOCK);
    expect(refreshed).not.toContain("- old rule");

    logSpy.mockClear();
    await handleSetupCommand({
      "--home": home,
      "--project": project,
      "--agent": "cursor",
      "--components": "rules",
    });
    expect(process.exitCode).toBe(0);
    expect(loggedText()).toContain("Outcome: present");
    expect(fs.readFileSync(rulesPath, "utf8")).toBe(refreshed);
  });

  it("refreshes a drifted dedicated file and refuses a file it does not own", () => {
    const rulesPath = path.join(project, ".claude", "rules", "muninn.md");
    fs.mkdirSync(path.dirname(rulesPath), { recursive: true });
    const drifted = "# Muninn project memory\n\nold rules\n";
    fs.writeFileSync(rulesPath, drifted);

    const status = getRulesTargetStatus({
      path: rulesPath,
      agents: ["claude"],
      projectPath: project,
      strategy: "dedicated",
    });
    expect(status.state).toBe("outdated");
    expect(fs.readFileSync(rulesPath, "utf8")).toBe(drifted);

    const dryRun = setupRulesTarget({
      path: rulesPath,
      agents: ["claude"],
      projectPath: project,
      strategy: "dedicated",
      dryRun: true,
    });
    expect(dryRun.outcome).toBe("written");
    expect(dryRun.changed).toBe(true);
    expect(fs.readFileSync(rulesPath, "utf8")).toBe(drifted);

    const report = setupRulesTarget({
      path: rulesPath,
      agents: ["claude"],
      projectPath: project,
      strategy: "dedicated",
    });
    expect(report.outcome).toBe("written");
    expect(fs.readFileSync(rulesPath, "utf8")).toBe(MUNINN_DEDICATED_RULES);

    const second = setupRulesTarget({
      path: rulesPath,
      agents: ["claude"],
      projectPath: project,
      strategy: "dedicated",
    });
    expect(second.outcome).toBe("present");

    const own = "# My own notes\n\nkeep me\n";
    fs.writeFileSync(rulesPath, own);
    const malformed = getRulesTargetStatus({
      path: rulesPath,
      agents: ["claude"],
      projectPath: project,
      strategy: "dedicated",
    });
    expect(malformed.state).toBe("malformed");
    setupRulesTarget({
      path: rulesPath,
      agents: ["claude"],
      projectPath: project,
      strategy: "dedicated",
    });
    expect(fs.readFileSync(rulesPath, "utf8")).toBe(own);
  });
});
