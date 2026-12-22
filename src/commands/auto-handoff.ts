import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import chalk from "chalk";
import { MemoryService } from "../service/memory-service.js";
import { resolveProjectContext } from "../project/identity.js";
import { plural } from "../util/plural.js";

export const AUTO_HANDOFF_AGENT = "muninn-auto";
export const AUTO_HANDOFF_TAGS = ["auto"] as const;
export const AUTO_HANDOFF_SUMMARY_LIMIT = 600;
export const AUTO_HANDOFF_GOAL_LIMIT = 300;

const MAX_FILES = 200;
const MAX_NEXT_STEPS = 20;
const MAX_NEXT_STEP_CHARS = 240;
const MAX_STATE_FILES = 20;

export interface TranscriptMessage {
  role: "user" | "assistant";
  text: string;
}

export interface AutoHandoffDraft {
  goal: string;
  state: string;
  nextSteps: string[];
  files: string[];
  branch: string | null;
}

export interface AutoHandoffResult {
  created: boolean;
  id: string | null;
  goal: string | null;
  state: string | null;
  next: string[];
  files: string[];
  skipped: boolean;
  reason: string | null;
}

export interface BuildAutoHandoffOptions {
  root: string;
  projectName: string;
  transcriptPath?: string;
  forceNote?: string;
}

export interface RunAutoHandoffOptions {
  projectRoot?: string;
  cwd?: string;
  dbPath?: string;
  transcriptPath?: string;
  dryRun?: boolean;
  force?: boolean;
  sessionId?: string | null;
  env?: NodeJS.ProcessEnv;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function collapseSpaces(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

export function truncateSummary(text: string, limit: number): string {
  const flat = collapseSpaces(text);
  if (flat.length <= limit) return flat;
  if (limit <= 1) return flat.slice(0, Math.max(0, limit));
  return `${flat.slice(0, limit - 1).trimEnd()}…`;
}

function stripNoise(text: string): string {
  return text
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, " ")
    .replace(/<local-command-caveat>[\s\S]*?<\/local-command-caveat>/gi, " ")
    .replace(/<local-command-stdout>[\s\S]*?<\/local-command-stdout>/gi, " ")
    .replace(/<command-name>[\s\S]*?<\/command-name>/gi, " ")
    .replace(/<command-message>[\s\S]*?<\/command-message>/gi, " ")
    .replace(/<command-args>[\s\S]*?<\/command-args>/gi, " ")
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t]+/g, " ").trimEnd())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function extractContentText(content: unknown): string {
  if (typeof content === "string") return stripNoise(content);
  if (!Array.isArray(content)) return "";
  const pieces: string[] = [];
  for (const block of content) {
    if (typeof block === "string") {
      const text = stripNoise(block);
      if (text) pieces.push(text);
      continue;
    }
    if (!isRecord(block)) continue;
    const type = typeof block.type === "string" ? block.type : "";
    if (type === "tool_result") continue;
    if (typeof block.text === "string") {
      const text = stripNoise(block.text);
      if (text) pieces.push(text);
    }
  }
  return pieces.join("\n").trim();
}

function extractMessage(entry: unknown): TranscriptMessage | null {
  if (!isRecord(entry)) return null;
  const message = isRecord(entry.message) ? entry.message : entry;
  const roleValue =
    typeof message.role === "string"
      ? message.role
      : typeof entry.role === "string"
        ? entry.role
        : entry.type === "user" || entry.type === "assistant"
          ? entry.type
          : undefined;
  if (roleValue !== "user" && roleValue !== "assistant") return null;
  const content = message.content !== undefined ? message.content : entry.content;
  const text = extractContentText(content);
  if (!text) return null;
  return { role: roleValue, text };
}

export function parseClaudeTranscript(raw: string): TranscriptMessage[] {
  const messages: TranscriptMessage[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    const items = Array.isArray(parsed) ? parsed : [parsed];
    for (const item of items) {
      const message = extractMessage(item);
      if (message) messages.push(message);
    }
  }
  return messages;
}

function matchNextStepsHeader(line: string): string | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  const heading = trimmed.match(/^#{1,6}\s+next\s+steps?\s*:?\s*(.*)$/i);
  if (heading) return heading[1]?.trim() ?? "";
  const bold = trimmed.match(/^(?:\*\*|__)\s*next\s+steps?\s*(?::\s*(.*?))?\s*(?:\*\*|__)\s*:?\s*(.*)$/i);
  if (bold) return (bold[2] || bold[1] || "").trim();
  const plain = trimmed.match(/^next\s+steps?\s*:\s*(.*)$/i);
  if (plain) return plain[1]?.trim() ?? "";
  if (/^next\s+steps?$/i.test(trimmed)) return "";
  return null;
}

export function extractNextSteps(text: string): string[] {
  const items: string[] = [];
  const seen = new Set<string>();
  let inNextSection = false;
  let sectionItems = 0;

  const pushItem = (raw: string): void => {
    let value = collapseSpaces(raw);
    value = value.replace(/^[-*+]\s+/, "").replace(/^\d+[.)]\s+/, "");
    value = value.replace(/^\[\s\]\s+/, "");
    value = value.replace(/^TODO\b\s*[:\-–—]\s*/i, "");
    value = collapseSpaces(value);
    if (!value) return;
    if (/^(?:none|n\/a|nothing|no next steps)$/i.test(value)) return;
    if (value.length > MAX_NEXT_STEP_CHARS) {
      value = truncateSummary(value, MAX_NEXT_STEP_CHARS);
    }
    const key = value.toLowerCase();
    if (seen.has(key)) return;
    if (items.length >= MAX_NEXT_STEPS) return;
    seen.add(key);
    items.push(value);
  };

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/[ \t]+$/g, "").trim();
    if (!line) {
      if (inNextSection && sectionItems > 0) inNextSection = false;
      continue;
    }

    const headerRest = matchNextStepsHeader(line);
    if (headerRest !== null) {
      inNextSection = true;
      sectionItems = 0;
      if (headerRest) {
        pushItem(headerRest);
        sectionItems += 1;
      }
      continue;
    }

    const checkbox = line.match(/^(?:[-*+]|\d+[.)])\s+\[\s\]\s+(.+)$/);
    if (checkbox) {
      pushItem(checkbox[1] ?? "");
      if (inNextSection) sectionItems += 1;
      continue;
    }
    if (/^(?:[-*+]|\d+[.)])\s+\[\s*[xX]\s*\]\s+/.test(line)) {
      continue;
    }

    const todo = line.match(/\bTODO\b\s*[:\-–—]?\s*(.+)$/);
    if (todo && todo[1]?.trim()) {
      pushItem(todo[1]);
      if (inNextSection) sectionItems += 1;
      continue;
    }

    if (!inNextSection) continue;

    if (/^#{1,6}\s+/.test(line) || /^(?:\*\*|__).*(?:\*\*|__)\s*:?\s*$/.test(line)) {
      inNextSection = false;
      continue;
    }
    if (/^```/.test(line)) {
      inNextSection = false;
      continue;
    }
    const bullet = line.match(/^(?:[-*+]|\d+[.)])\s+(.+)$/);
    if (bullet) {
      pushItem(bullet[1] ?? "");
      sectionItems += 1;
      continue;
    }
    if (line.length <= 300) {
      pushItem(line);
      sectionItems += 1;
    }
  }

  return items;
}

function git(root: string, args: string[]): string {
  const result = spawnSync("git", args, {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  return result.status === 0 ? (result.stdout ?? "").trim() : "";
}

export function parseGitStatusFiles(porcelain: string): string[] {
  const files: string[] = [];
  const seen = new Set<string>();
  for (const line of porcelain.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let entry = line;
    const longStatus = line.match(/^([ MADRCU?!]{2})\s+(.*)$/);
    if (longStatus) {
      entry = longStatus[2] ?? "";
    } else {
      const shortStatus = line.match(/^[MADRCU?!]\s+(.*)$/);
      if (shortStatus) entry = shortStatus[1] ?? "";
      else if (line.length > 3) entry = line.slice(3).trim();
    }
    entry = entry.trim();
    if (entry.includes(" -> ")) {
      const parts = entry.split(" -> ");
      entry = parts[parts.length - 1]?.trim() ?? "";
    }
    entry = entry.replace(/^"(.*)"$/, "$1");
    if (!entry || seen.has(entry)) continue;
    seen.add(entry);
    files.push(entry);
    if (files.length >= MAX_FILES) break;
  }
  return files;
}

export function buildAutoHandoff(options: BuildAutoHandoffOptions): AutoHandoffDraft {
  const branchRaw = git(options.root, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const branch = branchRaw ? branchRaw : null;
  const statusResult = spawnSync("git", ["status", "--porcelain"], {
    cwd: options.root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  const files = parseGitStatusFiles(
    statusResult.status === 0 ? (statusResult.stdout ?? "") : ""
  );
  const recentCommit = collapseSpaces(git(options.root, ["log", "-1", "--format=%s"]));

  let messages: TranscriptMessage[] = [];
  let transcriptError: string | undefined;
  if (options.transcriptPath) {
    try {
      const raw = fs.readFileSync(options.transcriptPath, "utf8");
      messages = parseClaudeTranscript(raw);
      if (raw.trim() && messages.length === 0) {
        transcriptError = `Transcript ${options.transcriptPath} contains no user or assistant text`;
      }
    } catch (err) {
      transcriptError = `Cannot read transcript ${options.transcriptPath}: ${
        err instanceof Error ? err.message : String(err)
      }`;
    }
  }

  const hasTranscriptContent = messages.length > 0;
  if (!hasTranscriptContent && files.length === 0) {
    const detail =
      transcriptError ??
      (options.transcriptPath
        ? `Transcript ${options.transcriptPath} contains no user or assistant text`
        : "No transcript was provided");
    throw new Error(
      `${detail} and no uncommitted git changes were found. Provide --transcript <path> or make changes in the repository.`
    );
  }

  const firstUser = messages.find((message) => message.role === "user");
  const lastAssistant = [...messages].reverse().find((message) => message.role === "assistant");
  const fallbackGoal = `Continue work in ${options.projectName || path.basename(options.root)}`;
  const goal = truncateSummary(
    collapseSpaces(firstUser?.text ?? "") || recentCommit || fallbackGoal,
    AUTO_HANDOFF_GOAL_LIMIT
  );
  const summary = lastAssistant
    ? truncateSummary(lastAssistant.text, AUTO_HANDOFF_SUMMARY_LIMIT)
    : "";
  const nextSteps = extractNextSteps(messages.map((message) => message.text).join("\n"));

  const stateParts: string[] = [];
  stateParts.push(branch ? `Branch: ${branch}.` : "Branch: unknown.");
  if (files.length > 0) {
    const shown = files.slice(0, MAX_STATE_FILES).join(", ");
    stateParts.push(
      `Uncommitted changes (${plural(files.length, "file")}): ${shown}${
        files.length > MAX_STATE_FILES ? ", …" : ""
      }.`
    );
  } else {
    stateParts.push("No uncommitted changes.");
  }
  if (summary) stateParts.push(`Last assistant message: ${summary}`);
  if (options.forceNote) stateParts.push(options.forceNote);

  return {
    goal,
    state: stateParts.join(" "),
    nextSteps,
    files,
    branch,
  };
}

function resolveContext(options: RunAutoHandoffOptions) {
  const startDir = options.cwd ?? options.projectRoot ?? process.cwd();
  return resolveProjectContext({
    startDir,
    explicitRoot: options.projectRoot,
    env: options.env,
  });
}

export function resolveAutoHandoffRoot(options: RunAutoHandoffOptions): string {
  return resolveContext(options).rootPath;
}

export function runAutoHandoff(options: RunAutoHandoffOptions = {}): AutoHandoffResult {
  const context = resolveContext(options);
  const root = context.rootPath;
  const transcriptPath = options.transcriptPath
    ? path.resolve(options.cwd ?? process.cwd(), options.transcriptPath)
    : undefined;
  const draft = buildAutoHandoff({
    root,
    projectName: context.name,
    transcriptPath,
  });

  const service = new MemoryService({
    dbPath: options.dbPath,
    projectRoot: root,
    env: options.env,
  });
  try {
    const active = service.getActiveHandoff();
    if (active && options.force !== true) {
      const reason = `An active handoff already exists (${active.id}); use --force to replace it.`;
      return {
        created: false,
        id: null,
        goal: draft.goal,
        state: draft.state,
        next: draft.nextSteps,
        files: draft.files,
        skipped: true,
        reason,
      };
    }

    const state =
      active && options.force === true
        ? `${draft.state} Supersedes active handoff ${active.id} (--force).`
        : draft.state;

    if (options.dryRun === true) {
      return {
        created: false,
        id: null,
        goal: draft.goal,
        state,
        next: draft.nextSteps,
        files: draft.files,
        skipped: false,
        reason: "dry run: handoff was not saved",
      };
    }

    const saved = service.saveHandoff({
      goal: draft.goal,
      state,
      agent: AUTO_HANDOFF_AGENT,
      sessionId: options.sessionId ?? null,
      branch: draft.branch,
      filesTouched: draft.files,
      nextSteps: draft.nextSteps,
      tags: [...AUTO_HANDOFF_TAGS],
    });

    return {
      created: true,
      id: saved.id,
      goal: saved.goal,
      state: saved.state,
      next: saved.next_steps,
      files: saved.files_touched,
      skipped: false,
      reason: null,
    };
  } finally {
    service.close?.();
  }
}

export function printAutoHandoffUsage(): void {
  console.log(`muninn handoff auto — heuristic session handoff (no LLM)

Usage:
  muninn handoff auto [--transcript <path>] [--dry-run] [--json] [--force]
        [--project <path>] [--cwd <path>] [--db <path>]

Builds a handoff from a Claude Code JSONL transcript and/or the Git working
tree: goal from the first user message or latest commit, state from the branch,
uncommitted files and last assistant message (trimmed), and next steps from
checkbox/TODO/'Next steps' patterns. An active handoff is left untouched unless
--force is supplied. --dry-run previews the result without saving it.
`);
}

function printDraft(result: AutoHandoffResult, dryRun: boolean): void {
  if (result.skipped) {
    console.log(result.reason ?? "Auto handoff skipped.");
    return;
  }
  if (dryRun) {
    console.log(chalk.yellow("Dry run — auto handoff not saved"));
  } else {
    console.log(chalk.green("✔ Auto handoff saved"), chalk.dim(result.id ?? ""));
  }
  console.log(`  Goal:  ${result.goal ?? ""}`);
  console.log(`  State: ${result.state ?? ""}`);
  if (result.files.length > 0) {
    console.log(`  Files: ${result.files.join(", ")}`);
  }
  if (result.next.length > 0) {
    console.log("  Next steps:");
    result.next.forEach((step, index) => {
      console.log(`    ${index + 1}. ${step}`);
    });
  }
}

export async function handleAutoHandoffCommand(
  args: Record<string, string | boolean | undefined>
): Promise<void> {
  if (args["--help"] || args["-h"]) {
    printAutoHandoffUsage();
    return;
  }
  try {
    if (args["--transcript"] === true) {
      throw new Error("--transcript requires a path");
    }
    const transcript =
      typeof args["--transcript"] === "string" ? args["--transcript"] : undefined;
    const projectRoot =
      typeof args["--project"] === "string" ? args["--project"] : undefined;
    const cwd =
      typeof args["--cwd"] === "string" ? args["--cwd"] : process.cwd();
    const dbPath = typeof args["--db"] === "string" ? args["--db"] : undefined;
    const sessionId =
      typeof args["--session"] === "string" ? args["--session"] : undefined;
    const dryRun = args["--dry-run"] === true;
    const result = runAutoHandoff({
      projectRoot,
      cwd,
      dbPath,
      transcriptPath: transcript,
      dryRun,
      force: args["--force"] === true,
      sessionId,
    });

    if (args["--json"]) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    printDraft(result, dryRun);
  } catch (err: unknown) {
    console.error(
      chalk.red(`Error: ${err instanceof Error ? err.message : String(err)}`)
    );
    process.exitCode = 1;
  }
}
