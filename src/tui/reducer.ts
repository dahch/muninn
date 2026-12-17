/**
 * Pure TUI reducer.
 *
 * `reduce(state, key)` returns the next state plus the IO effects the runner
 * must execute. The input state is never mutated: the draft is a shallow clone
 * with cloned overlay/search/form objects.
 */
import type { ObservationCategory } from "../db/client.js";
import type {
  ObservationHistory,
  ObservationWithEntities,
  SaveObservationInput,
} from "../service/memory-service.js";
import {
  MEMORY_SCOPES,
  SCREENS,
  TIMELINE_ORDERS,
  TIMELINE_SCOPES,
  TIMELINE_TYPES,
  TUI_CATEGORIES,
  categoryFilterLabel,
  clampSelection,
  cycle,
  emptyForm,
  formValidation,
  historyKeys,
  nextFormField,
  selectedHistory,
  selectedMemory,
  visibleMemory,
  visibleTimeline,
  type FormKind,
  type Screen,
  type TuiState,
} from "./model.js";

export type TuiEffect =
  | { type: "quit" }
  | { type: "refresh"; reason: "manual" | "screen" }
  | { type: "loadHistory"; key: string }
  | { type: "save"; input: SaveObservationInput; kind: FormKind };

export interface ReduceResult {
  state: TuiState;
  effects: TuiEffect[];
}

const CATEGORY_FILTERS: Array<ObservationCategory | null> = [
  null,
  ...TUI_CATEGORIES,
];

const PAGE = 10;

function isEnter(key: string): boolean {
  return key === "enter" || key === "\n";
}

function isPrintable(key: string): boolean {
  return Array.from(key).length === 1 && key !== "\n" && key !== "\t";
}

function cloneState(state: TuiState): TuiState {
  return {
    ...state,
    data: { ...state.data },
    search: { ...state.search },
    overlay: cloneOverlay(state.overlay),
  };
}

function cloneOverlay(overlay: TuiState["overlay"]): TuiState["overlay"] {
  if (!overlay) return null;
  if (overlay.type === "form") {
    return { type: "form", form: { ...overlay.form } };
  }
  if (overlay.type === "detail") {
    return { ...overlay, entry: { ...overlay.entry } };
  }
  if (overlay.type === "history-prompt") {
    return { type: "history-prompt", input: overlay.input };
  }
  return { type: "help" };
}

function switchScreen(state: TuiState, screen: Screen): TuiEffect[] {
  if (screen === state.screen) return [];
  state.previousScreen = state.screen;
  state.screen = screen;
  state.overlay = null;
  state.notice = null;
  if (screen === "help") state.helpScroll = 0;
  if (screen !== "history") return [];

  const keys = historyKeys(state);
  if (keys.length === 0) {
    state.notice = {
      kind: "info",
      text: "No keys yet. Create a keyed entry with n.",
    };
    state.historyKey = null;
    state.historySelected = 0;
    return [];
  }
  const key =
    state.historyKey && keys.includes(state.historyKey)
      ? state.historyKey
      : keys[0]!;
  state.historyKey = key;
  state.historySelected = 0;
  return [{ type: "loadHistory", key }];
}

function openHistoryPrompt(state: TuiState, prefill = ""): void {
  state.overlay = { type: "history-prompt", input: prefill };
  if (!prefill) {
    state.notice = { kind: "info", text: "Type a key to inspect its history." };
  }
}

function openSupersede(
  state: TuiState,
  entry: {
    id: string;
    title: string;
    category: ObservationCategory;
    topic_key: string | null;
    scope?: string | null;
    status?: string;
    is_current?: boolean;
  }
): void {
  if (!entry.topic_key) {
    state.notice = {
      kind: "error",
      text: "This entry has no key; only keyed entries can be superseded.",
    };
    return;
  }
  if (entry.status === "superseded" || entry.is_current === false) {
    state.notice = {
      kind: "error",
      text: "Only the current entry can be superseded.",
    };
    return;
  }
  state.overlay = {
    type: "form",
    form: emptyForm("supersede", {
      category: entry.category,
      key: entry.topic_key,
      scope: entry.scope === "global" ? "global" : "project",
      sourceId: entry.id,
      sourceTitle: entry.title,
    }),
  };
  state.notice = null;
}

function applyFormKey(state: TuiState, key: string): TuiEffect[] {
  if (!state.overlay || state.overlay.type !== "form") return [];
  const form = state.overlay.form;

  if (key === "esc") {
    state.overlay = null;
    return [];
  }
  if (key === "tab" || key === "shift+tab") {
    form.field = nextFormField(form, key === "tab" ? 1 : -1);
    return [];
  }
  if (key === "ctrl+s") {
    const validation = formValidation(form);
    if (validation) {
      state.notice = { kind: "error", text: validation };
      return [];
    }
    const input: SaveObservationInput = {
      category: form.category,
      title: form.title.trim(),
      content: form.content,
      topicKey: form.key.trim() || null,
      supersedes: form.kind === "supersede" ? form.key.trim() : null,
      scope: form.scope,
    };
    return [{ type: "save", input, kind: form.kind }];
  }
  if (isEnter(key)) {
    if (form.field === "content") form.content += "\n";
    else form.field = nextFormField(form, 1);
    return [];
  }
  if (key === "backspace") {
    if (form.field === "title") form.title = form.title.slice(0, -1);
    else if (form.field === "key" && form.kind === "create") {
      form.key = form.key.slice(0, -1);
    } else if (form.field === "content") {
      form.content = form.content.slice(0, -1);
    }
    return [];
  }
  if (key === "left" || key === "right") {
    if (form.field === "category" && form.kind === "create") {
      form.category = cycle(
        TUI_CATEGORIES,
        form.category,
        key === "right" ? 1 : -1
      );
    }
    return [];
  }
  if (key === "up" || key === "down") {
    if (form.field === "category" && form.kind === "create") {
      form.category = cycle(
        TUI_CATEGORIES,
        form.category,
        key === "down" ? 1 : -1
      );
    }
    return [];
  }
  if (!isPrintable(key)) return [];

  if (form.field === "title") form.title += key;
  else if (form.field === "key" && form.kind === "create") form.key += key;
  else if (form.field === "content") form.content += key;
  return [];
}

function applyHistoryPromptKey(state: TuiState, key: string): TuiEffect[] {
  if (!state.overlay || state.overlay.type !== "history-prompt") return [];
  const prompt = state.overlay;
  if (key === "esc") {
    state.overlay = null;
    return [];
  }
  if (isEnter(key)) {
    const value = prompt.input.trim();
    if (!value) {
      state.notice = { kind: "error", text: "A key is required." };
      return [];
    }
    state.historyKey = value;
    state.historySelected = 0;
    state.screen = "history";
    state.overlay = null;
    return [{ type: "loadHistory", key: value }];
  }
  if (key === "backspace") {
    prompt.input = prompt.input.slice(0, -1);
    return [];
  }
  if (isPrintable(key)) prompt.input += key;
  return [];
}

function applyDetailKey(state: TuiState, key: string): TuiEffect[] {
  if (!state.overlay || state.overlay.type !== "detail") return [];
  const detail = state.overlay;
  if (key === "q") return [{ type: "quit" }];
  if (key === "esc" || isEnter(key)) {
    state.overlay = null;
    return [];
  }
  if (key === "j" || key === "down") detail.scroll += 1;
  else if (key === "k" || key === "up") {
    detail.scroll = Math.max(0, detail.scroll - 1);
  } else if (key === "pgdn") detail.scroll += PAGE;
  else if (key === "pgup") detail.scroll = Math.max(0, detail.scroll - PAGE);
  else if (key === "home") detail.scroll = 0;
  else if (key === "end") detail.scroll = Number.MAX_SAFE_INTEGER;
  else if (key === "h") openHistoryPrompt(state, detail.entry.topic_key ?? "");
  else if (key === "s") openSupersede(state, detail.entry);
  return [];
}

function applyHelpKey(state: TuiState, key: string): TuiEffect[] {
  if (!state.overlay || state.overlay.type !== "help") return [];
  if (key === "q") return [{ type: "quit" }];
  if (key === "esc" || key === "?") {
    state.overlay = null;
    return [];
  }
  if (key === "j" || key === "down") state.helpScroll += 1;
  else if (key === "k" || key === "up") {
    state.helpScroll = Math.max(0, state.helpScroll - 1);
  } else if (key === "pgdn") state.helpScroll += PAGE;
  else if (key === "pgup") state.helpScroll = Math.max(0, state.helpScroll - PAGE);
  else if (key === "home") state.helpScroll = 0;
  else if (key === "end") state.helpScroll = Number.MAX_SAFE_INTEGER;
  return [];
}

function applySearchKey(state: TuiState, key: string): TuiEffect[] {
  if (!state.search.active) return [];
  if (key === "esc") {
    state.search = { active: false, query: "" };
    state.memorySelected = 0;
    return [];
  }
  if (isEnter(key)) {
    state.search.active = false;
    return [];
  }
  if (key === "backspace") {
    state.search.query = state.search.query.slice(0, -1);
    state.memorySelected = 0;
    return [];
  }
  if (isPrintable(key)) {
    state.search.query += key;
    state.memorySelected = 0;
    return [];
  }
  const length = visibleMemory(state).length;
  if (key === "j" || key === "down") {
    state.memorySelected = clampSelection(state.memorySelected + 1, length);
  } else if (key === "k" || key === "up") {
    state.memorySelected = clampSelection(state.memorySelected - 1, length);
  } else if (key === "pgdn") {
    state.memorySelected = clampSelection(state.memorySelected + PAGE, length);
  } else if (key === "pgup") {
    state.memorySelected = clampSelection(state.memorySelected - PAGE, length);
  }
  return [];
}

function moveSelection(
  state: TuiState,
  key: string,
  length: number,
  current: number,
  set: (value: number) => void
): void {
  if (key === "j" || key === "down") {
    set(clampSelection(current + 1, length));
  } else if (key === "k" || key === "up") {
    set(clampSelection(current - 1, length));
  } else if (key === "pgdn") {
    set(clampSelection(current + PAGE, length));
  } else if (key === "pgup") {
    set(clampSelection(current - PAGE, length));
  } else if (key === "home" || key === "g") {
    set(0);
  } else if (key === "end" || key === "G") {
    set(clampSelection(Number.MAX_SAFE_INTEGER, length));
  }
}

function memoryKey(state: TuiState, key: string): TuiEffect[] {
  const length = visibleMemory(state).length;
  moveSelection(state, key, length, state.memorySelected, (value) => {
    state.memorySelected = value;
  });
  if (key === "/") {
    state.search = { active: true, query: state.search.query };
  } else if (key === "c") {
    state.memoryCategory = cycle(CATEGORY_FILTERS, state.memoryCategory, 1);
    state.memorySelected = 0;
    state.notice = {
      kind: "info",
      text: `Category filter: ${categoryFilterLabel(state.memoryCategory)}`,
    };
  } else if (key === "o") {
    state.memoryScope = cycle(MEMORY_SCOPES, state.memoryScope, 1);
    state.memorySelected = 0;
    state.notice = { kind: "info", text: `Scope filter: ${state.memoryScope}` };
  } else if (key === "n") {
    state.overlay = { type: "form", form: emptyForm("create") };
  } else if (key === "s") {
    const entry = selectedMemory(state);
    if (!entry) state.notice = { kind: "error", text: "No entry selected." };
    else openSupersede(state, entry);
  } else if (key === "h") {
    const entry = selectedMemory(state);
    openHistoryPrompt(state, entry?.topic_key ?? "");
  } else if (isEnter(key)) {
    const entry = selectedMemory(state);
    if (entry) state.overlay = { type: "detail", entry, scroll: 0 };
  }
  return [];
}

function historyScreenKey(state: TuiState, key: string): TuiEffect[] {
  const entries = state.data.history?.entries ?? [];
  moveSelection(state, key, entries.length, state.historySelected, (value) => {
    state.historySelected = value;
  });
  if (key === "[" || key === "]") {
    const keys = historyKeys(state);
    if (keys.length === 0) {
      state.notice = { kind: "error", text: "No keys available." };
      return [];
    }
    const base = state.historyKey ? keys.indexOf(state.historyKey) : 0;
    const index = clampSelection(base + (key === "]" ? 1 : -1), keys.length);
    const nextKey = keys[index]!;
    state.historyKey = nextKey;
    state.historySelected = 0;
    return [{ type: "loadHistory", key: nextKey }];
  }
  if (key === "h") {
    openHistoryPrompt(state, state.historyKey ?? "");
  } else if (isEnter(key)) {
    const entry = selectedHistory(state);
    if (entry) state.overlay = { type: "detail", entry, scroll: 0 };
  }
  return [];
}

function timelineKey(state: TuiState, key: string): TuiEffect[] {
  const length = visibleTimeline(state).length;
  moveSelection(state, key, length, state.timelineSelected, (value) => {
    state.timelineSelected = value;
  });
  if (key === "t") {
    state.timelineType = cycle(TIMELINE_TYPES, state.timelineType, 1);
    state.timelineSelected = 0;
    state.notice = {
      kind: "info",
      text: `Timeline type: ${state.timelineType}`,
    };
  } else if (key === "o") {
    state.timelineScope = cycle(TIMELINE_SCOPES, state.timelineScope, 1);
    state.timelineSelected = 0;
    state.notice = {
      kind: "info",
      text: `Timeline scope: ${state.timelineScope}`,
    };
  } else if (key === "a") {
    state.timelineOrder = cycle(TIMELINE_ORDERS, state.timelineOrder, 1);
    state.timelineSelected = 0;
    state.notice = {
      kind: "info",
      text: `Timeline order: ${
        state.timelineOrder === "asc" ? "oldest first" : "newest first"
      }`,
    };
  }
  return [];
}

function helpScreenKey(state: TuiState, key: string): TuiEffect[] {
  if (key === "esc" || key === "?") {
    state.screen =
      state.previousScreen === "help" ? "memory" : state.previousScreen;
  } else if (key === "j" || key === "down") state.helpScroll += 1;
  else if (key === "k" || key === "up") {
    state.helpScroll = Math.max(0, state.helpScroll - 1);
  } else if (key === "pgdn") state.helpScroll += PAGE;
  else if (key === "pgup") state.helpScroll = Math.max(0, state.helpScroll - PAGE);
  else if (key === "home") state.helpScroll = 0;
  else if (key === "end") state.helpScroll = Number.MAX_SAFE_INTEGER;
  return [];
}

export function reduce(state: TuiState, key: string): ReduceResult {
  const next = cloneState(state);
  next.notice = null;

  if (key === "ctrl+c") return { state: next, effects: [{ type: "quit" }] };

  if (next.overlay) {
    let effects: TuiEffect[];
    if (next.overlay.type === "form") effects = applyFormKey(next, key);
    else if (next.overlay.type === "history-prompt") {
      effects = applyHistoryPromptKey(next, key);
    } else if (next.overlay.type === "detail") {
      effects = applyDetailKey(next, key);
    } else {
      effects = applyHelpKey(next, key);
    }
    return { state: next, effects };
  }

  if (next.search.active) {
    const effects = applySearchKey(next, key);
    return { state: next, effects };
  }

  if (key === "q") return { state: next, effects: [{ type: "quit" }] };
  if (key === "?") {
    next.overlay = { type: "help" };
    next.helpScroll = 0;
    return { state: next, effects: [] };
  }
  if (key === "tab" || key === "shift+tab") {
    const index = SCREENS.indexOf(next.screen);
    const step = key === "tab" ? 1 : -1;
    const target = SCREENS[(index + step + SCREENS.length) % SCREENS.length]!;
    return { state: next, effects: switchScreen(next, target) };
  }
  if (key >= "1" && key <= "4") {
    return {
      state: next,
      effects: switchScreen(next, SCREENS[Number(key) - 1]!),
    };
  }
  if (key === "r") {
    next.notice = { kind: "info", text: "Refreshed" };
    return { state: next, effects: [{ type: "refresh", reason: "manual" }] };
  }

  let effects: TuiEffect[] = [];
  if (next.screen === "memory") effects = memoryKey(next, key);
  else if (next.screen === "history") effects = historyScreenKey(next, key);
  else if (next.screen === "timeline") effects = timelineKey(next, key);
  else effects = helpScreenKey(next, key);

  return { state: clampState(next), effects };
}

function clampState(state: TuiState): TuiState {
  const memoryLength = visibleMemory(state).length;
  const historyLength = state.data.history?.entries.length ?? 0;
  const timelineLength = visibleTimeline(state).length;
  return {
    ...state,
    memorySelected: clampSelection(state.memorySelected, memoryLength),
    historySelected: clampSelection(state.historySelected, historyLength),
    timelineSelected: clampSelection(state.timelineSelected, timelineLength),
  };
}

export function applyData(
  state: TuiState,
  data: {
    memory?: TuiState["data"]["memory"];
    history?: ObservationHistory | null;
    timeline?: TuiState["data"]["timeline"];
  },
  nowMs?: number
): TuiState {
  const next: TuiState = {
    ...state,
    data: { ...state.data, ...data },
    nowMs: nowMs ?? state.nowMs,
  };
  if (data.history) next.historyKey = data.history.key;
  return clampState(next);
}

export function applySaveSuccess(
  state: TuiState,
  observation: ObservationWithEntities,
  kind: FormKind
): TuiState {
  const id = observation.id.slice(0, 8);
  return {
    ...state,
    overlay: null,
    memorySelected: 0,
    notice: {
      kind: "success",
      text:
        kind === "supersede"
          ? `Superseded. New current entry: "${observation.title}" (${id}). The previous entry is kept in History.`
          : `Saved "${observation.title}" (${id}).`,
    },
  };
}

export function applySaveError(state: TuiState, message: string): TuiState {
  return { ...state, notice: { kind: "error", text: message } };
}

export function applyHistoryLoaded(
  state: TuiState,
  history: ObservationHistory
): TuiState {
  return clampState({
    ...state,
    data: { ...state.data, history },
    historyKey: history.key,
    historySelected: 0,
    screen: "history",
    overlay: null,
    notice:
      history.entries.length === 0
        ? { kind: "info", text: `No history found for key "${history.key}".` }
        : state.notice,
  });
}
