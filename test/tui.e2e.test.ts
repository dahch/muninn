import { beforeAll, describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";

const root = process.cwd();
const npm = process.platform === "win32" ? "npm.cmd" : "npm";
const cli = path.join(root, "dist", "cli.js");

describe("muninn tui end-to-end", () => {
  beforeAll(() => {
    // The test drives the real published entry point. Build once for this file;
    // npm test normally runs before npm run build, so dist may not exist yet.
    execFileSync(npm, ["run", "build"], {
      cwd: root,
      encoding: "utf8",
      timeout: 120_000,
      stdio: "pipe",
    });
  }, 120_000);

  it("runs a scripted audit flow, persists the chain and exits cleanly", () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "muninn-tui-e2e-"));
    const projectDir = path.join(tempDir, "project");
    const home = path.join(tempDir, "home");
    const dbPath = path.join(tempDir, "memory.db");
    fs.mkdirSync(projectDir, { recursive: true });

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

    const result = spawnSync(
      process.execPath,
      [
        cli,
        "tui",
        "--db",
        dbPath,
        "--project",
        projectDir,
        "--script",
        script,
      ],
      {
        cwd: root,
        env: {
          ...process.env,
          MUNINN_HOME: home,
          NO_COLOR: "1",
          TERM: "dumb",
        },
        encoding: "utf8",
        timeout: 60_000,
      }
    );

    try {
      expect(result.status).toBe(0);
      expect(result.stderr).toBe("");
      const stdout = result.stdout;
      expect(stdout).toContain("Audit entry");
      expect(stdout).toContain("already exists");
      expect(stdout).toContain("--supersedes audit-key");
      expect(stdout).toContain("Audit replacement");
      expect(stdout).toContain("x superseded");
      expect(stdout).toContain("● current");
      expect(stdout).toContain("supersedes:");
      expect(stdout).toContain("superseded_by:");
      expect(stdout).toContain("supersession");
      expect(stdout).toContain("replaces:");

      const db = new Database(dbPath, { readonly: true });
      try {
        const rows = db
          .prepare<
            [],
            {
              id: string;
              title: string;
              status: string;
              topic_key: string;
              supersedes: string | null;
              superseded_by: string | null;
              content: string;
            }
          >(
            `SELECT id, title, status, topic_key, supersedes, superseded_by, content
             FROM observations ORDER BY created_at ASC, rowid ASC`
          )
          .all();
        expect(rows).toHaveLength(2);
        const oldRow = rows.find((row) => row.title === "Audit entry")!;
        const newRow = rows.find((row) => row.title === "Audit replacement")!;
        expect(oldRow).toMatchObject({
          status: "superseded",
          topic_key: "audit-key",
          supersedes: null,
          superseded_by: newRow.id,
          content: "First body.",
        });
        expect(newRow).toMatchObject({
          status: "active",
          topic_key: "audit-key",
          supersedes: oldRow.id,
          superseded_by: null,
          content: "Replacement body.",
        });
      } finally {
        db.close();
      }
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  }, 120_000);
});
