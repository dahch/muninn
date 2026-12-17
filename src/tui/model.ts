/**
 * Pure TUI state and view-model selectors. No IO, no clocks, no databases.
 *
 * The runner supplies the project, a fixed `nowMs` per frame and the loaded
 * service records; the renderer only reads these structures.
 */
import type { ObservationCategory } from "../db/client.js";
import type {
  ObservationHistory,
  ObservationHistoryEntry,
  ObservationListItem,
  TimelineEvent,
  TimelineEventType,
  TimelineOrder,
} from "../service/memory-service.js";

export const SCREENS = ["memory", "history", "timeline", "help"] as const;
export type Screen = (typeof SCREENS)[number];

export const SCREEN_LABELS: Record<Screen, string> = {
  memory: "Memory",
  history: "History",
  timeline: "Timeline",
  help: "Help",
};

export const TUI_CATEGORIES: ReadonlyArray<ObservationCategory> = [
  "decision",
  "convention",
  "discovery",
  "bugfix",
  "architecture",
] as const;

export const MEMORY_SCOPES = ["project", "global", "all"] as const;
export const TIMELINE_TYPES = [
  "all",
  "observation",
  "handoff",
  "supersession",
] as const;
export const TIMELINE_SCOPES = ["project", "global", "all"] as const;
export const TIMELINE_ORDERS = ["desc", "asc"] as const;

export type TuiScope = (typeof MEMORY_SCOPES)[number];
export type TuiTimelineType = (typeof TIMELINE_TYPES)[number];
export type TuiTimelineScope = (typeof TIMELINE_SCOPES)[number];
export type TuiTimelineOrder = (typeof TIMELINE_ORDERS)[number];

export interface TuiProject {
  name: string;
  root: string;
  branch: string | null;
}

export interface TuiNotice {
  kind: "info" | "error" | "success";
  text: string;
}

export interface TuiData {
  memory: ObservationListItem[];
  history: ObservationHistory | null;
  timeline: TimelineEvent[];
}

export type FormKind = "create" | "supersede";
export type FormField = "category" | "title" | "key" | "content";

export interface TuiForm {
  kind: FormKind;
  category: ObservationCategory;
  title: string;
  key: string;
  content: string;
  scope: "project" | "global";
  field: FormField;
  sourceId: string | null;
  sourceTitle: string | null;
}

export type TuiOverlay =
  | { type: "help" }
  | {
      type: "detail";
      entry: ObservationListItem | ObservationHistoryEntry;
      scroll: number;
    }
  | { type: "form"; form: TuiForm }
  | { type: "history-prompt"; input: string }
  | null;

export interface TuiState {
  screen: Screen;
  previousScreen: Screen;
  project: TuiProject;
  nowMs: number;
  data: TuiData;
  overlay: TuiOverlay;
  notice: TuiNotice | null;
  search: { active: boolean; query: string };
  memoryCategory: ObservationCategory | null;
  memoryScope: TuiScope;
  memorySelected: number;
  historyKey: string | null;
  historySelected: number;
  timelineType: TuiTimelineType;
  timelineScope: TuiTimelineScope;
  timelineOrder: TuiTimelineOrder;
  timelineSelected: number;
  helpScroll: number;
}

export function createInitialState(
  project: TuiProject,
  nowMs: number
): TuiState {
  return {
    screen: "memory",
    previousScreen: "memory",
    project,
    nowMs,
    data: { memory: [], history: null, timeline: [] },
    overlay: null,
    notice: null,
    search: { active: false, query: "" },
    memoryCategory: null,
    memoryScope: "project",
    memorySelected: 0,
    historyKey: null,
    historySelected: 0,
    timelineType: "all",
    timelineScope: "project",
    timelineOrder: "desc",
    timelineSelected: 0,
    helpScroll: 0,
  };
}

/** SQLite/ISO timestamp to a stable, compact display form. */
export function displayTimestamp(value: string | null | undefined): string {
  if (!value) return "—";
  const text = String(value).trim();
  if (!text) return "—";
  return text.replace("T", " ").replace(/Z$/, "").slice(0, 19);
}

function timestampMs(value: string | null | undefined): number {
  if (!value) return 0;
  const text = String(value).trim();
  if (!text) return 0;
  const withT = text.includes("T") ? text : text.replace(" ", "T");
  const withZone = /[zZ]|[+-]\d{2}:?\d{2}$/.test(withT) ? withT : `${withT}Z`;
  const parsed = Date.parse(withZone);
  return Number.isFinite(parsed) ? parsed : 0;
}

/** Human age for dense list rows, computed from the runner-supplied clock. */
export function formatAge(
  value: string | null | undefined,
  nowMs: number
): string {
  const then = timestampMs(value);
  if (then === 0) return "—";
  const seconds = Math.max(0, Math.floor((nowMs - then) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d`;
  const weeks = Math.floor(days / 7);
  if (weeks < 5) return `${weeks}w`;
  const months = Math.floor(days / 30);
  if (months < 12) return `${months}mo`;
  return `${Math.floor(days / 365)}y`;
}

export function scopeLabel(scope: string | null | undefined): string {
  return scope === "global" ? "global" : "project";
}

export function matchesMemoryQuery(
  entry: ObservationListItem,
  query: string
): boolean {
  const needle = query.trim().toLocaleLowerCase();
  if (!needle) return true;
  return [
    entry.title,
    entry.content,
    entry.topic_key ?? "",
    entry.category,
    scopeLabel(entry.scope),
  ].some((value) => value.toLocaleLowerCase().includes(needle));
}

/** Active, scoped and incrementally filtered memory rows. */
export function visibleMemory(state: TuiState): ObservationListItem[] {
  return state.data.memory.filter((entry) => {
    if (entry.status !== "active" || entry.is_current === false) return false;
    if (
      state.memoryScope !== "all" &&
      scopeLabel(entry.scope) !== state.memoryScope
    ) {
      return false;
    }
    if (state.memoryCategory && entry.category !== state.memoryCategory) {
      return false;
    }
    return matchesMemoryQuery(entry, state.search.query);
  });
}

export function visibleHistory(state: TuiState): ObservationHistoryEntry[] {
  return state.data.history?.entries ?? [];
}

/** Timeline rows filtered by type/scope and ordered by the selected direction. */
export function visibleTimeline(state: TuiState): TimelineEvent[] {
  const rows = state.data.timeline.filter((event) => {
    if (state.timelineType !== "all" && event.type !== state.timelineType) {
      return false;
    }
    if (
      state.timelineScope !== "all" &&
      scopeLabel(event.scope) !== state.timelineScope
    ) {
      return false;
    }
    return true;
  });
  const direction = state.timelineOrder === "asc" ? 1 : -1;
  return [...rows].sort((left, right) => {
    const delta = timestampMs(left.timestamp) - timestampMs(right.timestamp);
    if (delta !== 0) return delta * direction;
    const leftKey = `${left.timestamp}\u0000${left.id}\u0000${left.type}`;
    const rightKey = `${right.timestamp}\u0000${right.id}\u0000${right.type}`;
    if (leftKey === rightKey) return 0;
    return (leftKey < rightKey ? -1 : 1) * direction;
  });
}

/** Keys available for History cycling, derived from the loaded memory rows. */
export function historyKeys(state: TuiState): string[] {
  const keys = new Set<string>();
  for (const entry of state.data.memory) {
    if (entry.topic_key) keys.add(entry.topic_key);
  }
  if (state.historyKey) keys.add(state.historyKey);
  return [...keys].sort((left, right) => left.localeCompare(right));
}

export function selectedMemory(
  state: TuiState
): ObservationListItem | null {
  const rows = visibleMemory(state);
  if (rows.length === 0) return null;
  return rows[Math.min(Math.max(state.memorySelected, 0), rows.length - 1)] ?? null;
}

export function selectedHistory(
  state: TuiState
): ObservationHistoryEntry | null {
  const rows = visibleHistory(state);
  if (rows.length === 0) return null;
  return (
    rows[Math.min(Math.max(state.historySelected, 0), rows.length - 1)] ?? null
  );
}

export function selectedTimeline(state: TuiState): TimelineEvent | null {
  const rows = visibleTimeline(state);
  if (rows.length === 0) return null;
  return (
    rows[Math.min(Math.max(state.timelineSelected, 0), rows.length - 1)] ?? null
  );
}

export function clampSelection(index: number, length: number): number {
  if (length <= 0) return 0;
  return Math.min(Math.max(index, 0), length - 1);
}

export function clampMemorySelection(state: TuiState): TuiState {
  const selected = clampSelection(
    state.memorySelected,
    visibleMemory(state).length
  );
  return selected === state.memorySelected
    ? state
    : { ...state, memorySelected: selected };
}

export function clampHistorySelection(state: TuiState): TuiState {
  const selected = clampSelection(
    state.historySelected,
    visibleHistory(state).length
  );
  return selected === state.historySelected
    ? state
    : { ...state, historySelected: selected };
}

export function clampTimelineSelection(state: TuiState): TuiState {
  const selected = clampSelection(
    state.timelineSelected,
    visibleTimeline(state).length
  );
  return selected === state.timelineSelected
    ? state
    : { ...state, timelineSelected: selected };
}

export function cycle<T>(values: readonly T[], current: T, step = 1): T {
  if (values.length === 0) return current;
  const index = values.indexOf(current);
  const base = index === -1 ? 0 : index;
  const next = (base + step + values.length) % values.length;
  return values[next] as T;
}

export function categoryFilterLabel(
  category: ObservationCategory | null
): string {
  return category ?? "all";
}

export function formFields(form: TuiForm): FormField[] {
  return form.kind === "supersede"
    ? ["title", "content"]
    : ["title", "key", "content", "category"];
}

export function nextFormField(form: TuiForm, step: 1 | -1): FormField {
  const fields = formFields(form);
  const index = fields.indexOf(form.field);
  const base = index === -1 ? 0 : index;
  return fields[(base + step + fields.length) % fields.length] as FormField;
}

export function formTitle(form: TuiForm): string {
  return form.kind === "supersede"
    ? `Supersede ${form.key ? `"${form.key}"` : "entry"}`
    : "New observation";
}

/** Validation shared by the reducer and the renderer's status line. */
export function formValidation(form: TuiForm): string | null {
  if (!form.title.trim()) return "Title is required";
  if (!form.content.trim()) return "Content is required";
  if (form.kind === "supersede" && !form.key.trim()) {
    return "A supersession needs the key of the active entry";
  }
  return null;
}

export function emptyForm(
  kind: FormKind,
  options: {
    category?: ObservationCategory;
    key?: string;
    scope?: "project" | "global";
    sourceId?: string;
    sourceTitle?: string;
  } = {}
): TuiForm {
  return {
    kind,
    category: options.category ?? "decision",
    title: "",
    key: options.key ?? "",
    content: "",
    scope: options.scope ?? "project",
    field: "title",
    sourceId: options.sourceId ?? null,
    sourceTitle: options.sourceTitle ?? null,
  };
}

/** Split a `--script` value on unescaped commas. */
function splitScriptTokens(script: string): string[] {
  const tokens: string[] = [];
  let current = "";
  for (let index = 0; index < script.length; index++) {
    const char = script[index];
    if (char === "\\" && script[index + 1] === ",") {
      current += ",";
      index += 1;
      continue;
    }
    if (char === ",") {
      tokens.push(current);
      current = "";
      continue;
    }
    current += char;
  }
  tokens.push(current);
  return tokens.map((token) => token.trim()).filter(Boolean);
}

const NAMED_KEYS: Record<string, string> = {
  enter: "enter",
  return: "enter",
  tab: "tab",
  "shift+tab": "shift+tab",
  backtab: "shift+tab",
  esc: "esc",
  escape: "esc",
  up: "up",
  down: "down",
  left: "left",
  right: "right",
  pgup: "pgup",
  pageup: "pgup",
  pgdn: "pgdn",
  pagedown: "pgdn",
  home: "home",
  end: "end",
  backspace: "backspace",
  delete: "backspace",
  space: " ",
  "ctrl+s": "ctrl+s",
  "ctrl+c": "ctrl+c",
};

/**
 * Convert `j,enter,type:Hello world,q` into reducer keys.
 * `\\n` and `\\t` inside a `type:` payload become literal newline/tab input;
 * `\\,` keeps a comma inside the payload.
 */
export function parseScriptKeys(script: string | string[]): string[] {
  if (Array.isArray(script)) return script;
  const keys: string[] = [];
  for (const token of splitScriptTokens(script)) {
    const lower = token.toLocaleLowerCase();
    if (lower.startsWith("type:")) {
      const payload = token
        .slice(5)
        .replace(/\\n/g, "\n")
        .replace(/\\t/g, "\t")
        .replace(/\\\\/g, "\\");
      keys.push(...Array.from(payload));
      continue;
    }
    if (NAMED_KEYS[lower]) {
      keys.push(NAMED_KEYS[lower]);
      continue;
    }
    if (Array.from(token).length === 1) {
      keys.push(token);
      continue;
    }
    throw new Error(`Unknown script key "${token}"`);
  }
  return keys;
}
