/**
 * Claude Code session hooks.
 *
 * Hooks are the activation path for agents that do not consume MCP
 * `initialize.instructions` or a rules file: the agent runs a command at session
 * start and end, and Muninn prints the brief / writes the handoff. Only the
 * known-safe structure is merged: a missing or non-array `hooks` slot is never
 * replaced, and unrelated settings and hook entries are preserved byte-order
 * where feasible.
 */
import fs from "node:fs";
import path from "node:path";
import { checkDocPath, lstatOrUndefined } from "../util/path-safety.js";
import { renderConfig, safeWriteAtomic } from "./portable.js";
import { AGENT_REGISTRY, type AgentId } from "./registry.js";

export const HOOK_START_COMMAND = "muninn hook session-start";
export const HOOK_END_COMMAND = "muninn hook session-end --agent claude";
export const HOOK_INDEX_COMMAND = "muninn hook after-edit --quiet";
export const HOOK_AUTO_END_COMMAND =
  AGENT_REGISTRY.claude.hooks?.autoHandoff?.command ?? "muninn hook session-end";

export interface HookPlanEntry {
  event: "SessionStart" | "SessionEnd" | "Stop";
  command: string;
}

/**
 * Session start/end carry the memory across sessions; the Stop hook refreshes the
 * derived code graph once per turn, after the edits of that turn are done. One
 * process per turn is cheap; per-edit hooks would spawn on every write.
 */
export const CLAUDE_HOOK_PLAN: HookPlanEntry[] = [
  { event: "SessionStart", command: HOOK_START_COMMAND },
  { event: "SessionEnd", command: HOOK_END_COMMAND },
  { event: "Stop", command: HOOK_INDEX_COMMAND },
];

export const CLAUDE_AUTO_HANDOFF_PLAN: HookPlanEntry[] = [
  { event: "SessionEnd", command: HOOK_AUTO_END_COMMAND },
];

export type HooksState =
  | "absent"
  | "present"
  | "partial"
  | "conflict"
  | "outdated"
  | "malformed";

export type HooksAutoHandoffState = "absent" | "present" | "outdated";

export type HooksOutcome = "written" | "present" | "skipped" | "failed";

export interface HooksPlanOptions {
  autoHandoff?: boolean;
  autoHandoffPlan?: HookPlanEntry | null;
  agent?: AgentId;
}

export interface HooksOptions extends HooksPlanOptions {
  path: string;
  dryRun?: boolean;
  force?: boolean;
}

export interface HooksStatus {
  path: string;
  state: HooksState;
  present: string[];
  missing: string[];
  error?: string;
  autoHandoff?: HooksAutoHandoffState;
  autoHandoffCommand?: string;
  autoHandoffFound?: string;
}

export interface HooksReport extends HooksStatus {
  outcome: HooksOutcome;
  changed: boolean;
  dryRun: boolean;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function descriptorAutoPlan(agent?: AgentId): HookPlanEntry | null {
  const spec = AGENT_REGISTRY[agent ?? "claude"];
  const descriptor = spec.hooks?.autoHandoff;
  return descriptor ? { event: descriptor.event, command: descriptor.command } : null;
}

function autoPlanFor(options: HooksPlanOptions): HookPlanEntry | null {
  if (options.autoHandoffPlan) return options.autoHandoffPlan;
  if (options.autoHandoff === true) return descriptorAutoPlan(options.agent);
  return null;
}

function detailAutoPlanFor(options: HooksPlanOptions): HookPlanEntry | null {
  return autoPlanFor(options) ?? descriptorAutoPlan(options.agent);
}

function readSettings(file: string): {
  data?: Record<string, unknown>;
  raw?: string;
  error?: string;
} {
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { raw: undefined };
    return { error: (err as Error).message };
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!isPlainObject(parsed)) {
      return { raw, error: "the settings file is not a JSON object" };
    }
    return { data: parsed, raw };
  } catch (err) {
    return { raw, error: (err as Error).message };
  }
}

function eventEntries(
  data: Record<string, unknown>,
  event: string
): unknown[] | null {
  const hooks = data.hooks;
  if (hooks === undefined) return [];
  if (!isPlainObject(hooks)) return null;
  const list = hooks[event];
  if (list === undefined) return [];
  if (!Array.isArray(list)) return null;
  return list;
}

function commandsIn(list: unknown[]): string[] {
  const commands: string[] = [];
  for (const item of list) {
    if (!isPlainObject(item)) continue;
    const inner = item.hooks;
    if (!Array.isArray(inner)) continue;
    for (const hook of inner) {
      if (!isPlainObject(hook)) continue;
      if (hook.type !== "command") continue;
      if (typeof hook.command !== "string") continue;
      const command = hook.command.trim();
      if (command) commands.push(command);
    }
  }
  return commands;
}

function hasCommand(list: unknown[], command: string): boolean {
  return commandsIn(list).some((entry) => entry === command);
}

interface Inspection extends HooksStatus {
  data?: Record<string, unknown>;
  raw?: string;
}

function toPublicStatus(inspected: Inspection): HooksStatus {
  const status: HooksStatus = {
    path: inspected.path,
    state: inspected.state,
    present: inspected.present,
    missing: inspected.missing,
  };
  if (inspected.error !== undefined) status.error = inspected.error;
  if (inspected.autoHandoff !== undefined) status.autoHandoff = inspected.autoHandoff;
  if (inspected.autoHandoffCommand !== undefined) {
    status.autoHandoffCommand = inspected.autoHandoffCommand;
  }
  if (inspected.autoHandoffFound !== undefined) {
    status.autoHandoffFound = inspected.autoHandoffFound;
  }
  return status;
}

function inspect(
  pathname: string,
  options: HooksPlanOptions = {}
): Inspection {
  const read = readSettings(pathname);
  const awareTarget = autoPlanFor(options);
  const detailTarget = detailAutoPlanFor(options);
  const autoCommand = detailTarget?.command ?? HOOK_AUTO_END_COMMAND;
  if (read.error !== undefined) {
    return {
      path: pathname,
      state: "malformed",
      present: [],
      missing: [],
      error: read.error,
      raw: read.raw,
      autoHandoff: "absent",
      autoHandoffCommand: autoCommand,
    };
  }
  const data = read.data ?? {};
  const basePresent: string[] = [];
  const baseMissing: string[] = [];
  let conflict = false;
  for (const plan of CLAUDE_HOOK_PLAN) {
    const list = eventEntries(data, plan.event);
    if (list === null) {
      conflict = true;
      baseMissing.push(plan.command);
      continue;
    }
    if (hasCommand(list, plan.command)) basePresent.push(plan.command);
    else baseMissing.push(plan.command);
  }
  const baseState: HooksState = conflict
    ? "conflict"
    : basePresent.length === CLAUDE_HOOK_PLAN.length
      ? "present"
      : basePresent.length > 0
        ? "partial"
        : "absent";

  let autoHandoff: HooksAutoHandoffState = "absent";
  let autoFound: string | undefined;
  if (detailTarget) {
    const list = eventEntries(data, detailTarget.event);
    if (list !== null) {
      const commands = commandsIn(list);
      if (commands.some((command) => command === detailTarget.command)) {
        autoHandoff = "present";
      } else {
        const variants = commands.filter((command) =>
          command.startsWith("muninn hook session-end")
        );
        const nonBaseVariants = variants.filter(
          (command) => command !== HOOK_END_COMMAND
        );
        const candidates =
          nonBaseVariants.length > 0 ? nonBaseVariants : variants;
        if (candidates.length > 0) {
          autoHandoff = "outdated";
          autoFound = candidates[0];
        }
      }
    }
  }

  let state: HooksState;
  let present: string[];
  let missing: string[];
  if (awareTarget && detailTarget) {
    present = [...basePresent];
    missing = [...baseMissing];
    if (autoHandoff === "present") present.push(detailTarget.command);
    else missing.push(detailTarget.command);
    if (conflict) state = "conflict";
    else if (autoHandoff === "outdated") state = "outdated";
    else if (baseState === "present" && autoHandoff === "present") state = "present";
    else if (basePresent.length > 0 || autoHandoff === "present") state = "partial";
    else state = "absent";
  } else {
    present = basePresent;
    missing = baseMissing;
    if (conflict) state = "conflict";
    else if (
      autoHandoff === "outdated" &&
      (awareTarget !== null ||
        (autoFound !== undefined && autoFound !== HOOK_END_COMMAND))
    ) {
      state = "outdated";
    } else state = baseState;
  }

  return {
    path: pathname,
    state,
    present,
    missing,
    data,
    raw: read.raw,
    autoHandoff,
    autoHandoffCommand: detailTarget?.command ?? autoCommand,
    ...(autoFound ? { autoHandoffFound: autoFound } : {}),
  };
}

export function getHooksStatus(
  options: { path: string } & HooksPlanOptions
): HooksStatus {
  return toPublicStatus(inspect(options.path, options));
}

export function setupHooks(options: HooksOptions): HooksReport {
  const dryRun = options.dryRun === true;
  const autoTarget = autoPlanFor(options);
  const inspected = inspect(options.path, options);
  const base: HooksReport = {
    ...toPublicStatus(inspected),
    outcome: "failed",
    changed: false,
    dryRun,
  };

  if (inspected.state === "malformed") {
    return base;
  }
  if (inspected.state === "conflict" && options.force !== true) {
    return { ...base, outcome: "skipped" };
  }
  if (inspected.missing.length === 0) {
    return { ...base, state: "present", outcome: "present" };
  }

  const plan = autoTarget ? [...CLAUDE_HOOK_PLAN, autoTarget] : CLAUDE_HOOK_PLAN;
  const data = inspected.data ?? {};
  const hooks: Record<string, unknown> = isPlainObject(data.hooks)
    ? { ...(data.hooks as Record<string, unknown>) }
    : {};
  if (autoTarget) {
    const keepCommands = new Set(plan.map((entry) => entry.command));
    const current = hooks[autoTarget.event];
    if (Array.isArray(current)) {
      const cleaned = current.flatMap((item) => {
        if (!isPlainObject(item) || !Array.isArray(item.hooks)) return [item];
        const inner = item.hooks.filter((hook) => {
          if (
            !isPlainObject(hook) ||
            hook.type !== "command" ||
            typeof hook.command !== "string"
          ) {
            return true;
          }
          const command = hook.command.trim();
          if (!command.startsWith("muninn hook session-end")) return true;
          return keepCommands.has(command);
        });
        if (inner.length === 0) return [];
        return [{ ...item, hooks: inner }];
      });
      hooks[autoTarget.event] = cleaned;
    }
  }
  for (const entry of plan) {
    const current = hooks[entry.event];
    const list = Array.isArray(current) ? [...current] : [];
    if (hasCommand(list, entry.command)) continue;
    list.push({ hooks: [{ type: "command", command: entry.command }] });
    hooks[entry.event] = list;
  }
  data.hooks = hooks;

  const content = renderConfig(data, inspected.raw);
  const present = plan.map((entry) => entry.command);
  if (dryRun) {
    return {
      ...base,
      state: "present",
      missing: [],
      present,
      ...(autoTarget
        ? { autoHandoff: "present", autoHandoffCommand: autoTarget.command }
        : {}),
      outcome: "written",
      changed: true,
    };
  }

  try {
    const screen = checkDocPath(options.path, {
      label: "the Claude settings file",
      action: "write",
    });
    if (!screen.ok) return { ...base, outcome: "failed", error: screen.reason };
    fs.mkdirSync(path.dirname(options.path), { recursive: true, mode: 0o700 });
    const existing = lstatOrUndefined(options.path);
    const mode = existing ? existing.mode & 0o777 : 0o600;
    safeWriteAtomic(options.path, content, mode);
  } catch (err) {
    return { ...base, outcome: "failed", error: (err as Error).message };
  }

  const success: HooksReport = {
    ...base,
    state: "present",
    missing: [],
    present,
    ...(autoTarget
      ? { autoHandoff: "present", autoHandoffCommand: autoTarget.command }
      : {}),
    outcome: "written",
    changed: true,
  };
  delete success.autoHandoffFound;
  return success;
}

export function uninstallHooks(options: HooksOptions): HooksReport {
  const autoTarget = autoPlanFor(options) ?? descriptorAutoPlan(options.agent);
  const inspected = inspect(options.path, {
    ...options,
    autoHandoff: autoTarget !== null,
    autoHandoffPlan: autoTarget,
  });
  const base: HooksReport = {
    ...toPublicStatus(inspected),
    outcome: "present",
    changed: false,
    dryRun: options.dryRun === true,
  };
  if (inspected.state === "malformed") return { ...base, outcome: "failed" };
  if (inspected.present.length === 0) {
    return { ...base, state: "absent", outcome: "present" };
  }

  const plan = autoTarget ? [...CLAUDE_HOOK_PLAN, autoTarget] : CLAUDE_HOOK_PLAN;
  const data = inspected.data ?? {};
  const hooks = isPlainObject(data.hooks)
    ? { ...(data.hooks as Record<string, unknown>) }
    : {};
  for (const entry of plan) {
    const current = hooks[entry.event];
    if (!Array.isArray(current)) continue;
    const next = current.filter((item) => {
      if (!isPlainObject(item) || !Array.isArray(item.hooks)) return true;
      return !item.hooks.some(
        (hook) =>
          isPlainObject(hook) &&
          typeof hook.command === "string" &&
          hook.command.trim() === entry.command
      );
    });
    if (next.length > 0) hooks[entry.event] = next;
    else delete hooks[entry.event];
  }
  if (Object.keys(hooks).length > 0) data.hooks = hooks;
  else delete data.hooks;

  if (base.dryRun) {
    const dry: HooksReport = {
      ...base,
      state: "absent",
      present: [],
      missing: [],
      autoHandoff: autoTarget ? "absent" : base.autoHandoff,
      outcome: "written",
      changed: true,
    };
    delete dry.autoHandoffFound;
    return dry;
  }

  try {
    const screen = checkDocPath(options.path, {
      label: "the Claude settings file",
      action: "write",
    });
    if (!screen.ok) return { ...base, outcome: "failed", error: screen.reason };
    const existing = lstatOrUndefined(options.path);
    const mode = existing ? existing.mode & 0o777 : 0o600;
    safeWriteAtomic(options.path, renderConfig(data, inspected.raw), mode);
  } catch (err) {
    return { ...base, outcome: "failed", error: (err as Error).message };
  }

  const success: HooksReport = {
    ...base,
    state: "absent",
    present: [],
    missing: [],
    autoHandoff: autoTarget ? "absent" : base.autoHandoff,
    outcome: "written",
    changed: true,
  };
  delete success.autoHandoffFound;
  return success;
}
