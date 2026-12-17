import { describe, expect, it } from "vitest";
import {
  applyData,
  applyHistoryLoaded,
  applySaveError,
  applySaveSuccess,
  reduce,
  type TuiEffect,
} from "../src/tui/reducer.js";
import {
  parseScriptKeys,
  visibleMemory,
  visibleTimeline,
  type TuiState,
} from "../src/tui/model.js";
import {
  baseState,
  makeHistoryEntry,
  makeObservation,
  makeTimelineEvent,
} from "./tui-helpers.js";

function stateWithMemory(overrides: Partial<TuiState> = {}): TuiState {
  return baseState({
    data: {
      memory: [
        makeObservation({ id: "a", title: "Auth decision", topic_key: "auth" }),
        makeObservation({
          id: "b",
          title: "Database convention",
          category: "convention",
          topic_key: "db",
          scope: "global",
        }),
        makeObservation({
          id: "c",
          title: "Unkeyed discovery",
          category: "discovery",
          topic_key: null,
        }),
      ],
      history: null,
      timeline: [],
    },
    memoryScope: "all",
    ...overrides,
  });
}

describe("TUI reducer", () => {
  it("switches screens with numbers, Tab and Shift+Tab", () => {
    const state = stateWithMemory();
    const history = reduce(state, "2");
    expect(history.state.screen).toBe("history");
    expect(history.state.historyKey).toBe("auth");
    expect(history.effects).toEqual([{ type: "loadHistory", key: "auth" }]);

    expect(reduce(history.state, "3").state.screen).toBe("timeline");
    expect(reduce(history.state, "4").state.screen).toBe("help");
    expect(reduce(history.state, "1").state.screen).toBe("memory");

    const tabbed = reduce(state, "tab");
    expect(tabbed.state.screen).toBe("history");
    expect(tabbed.effects).toEqual([{ type: "loadHistory", key: "auth" }]);
    expect(reduce(state, "shift+tab").state.screen).toBe("help");
  });

  it("moves through memory rows and clamps at both ends", () => {
    let state = stateWithMemory();
    expect(reduce(state, "j").state.memorySelected).toBe(1);
    expect(reduce(state, "down").state.memorySelected).toBe(1);
    state = reduce(state, "j").state;
    expect(reduce(state, "j").state.memorySelected).toBe(2);
    state = reduce(state, "end").state;
    expect(state.memorySelected).toBe(2);
    expect(reduce(state, "j").state.memorySelected).toBe(2);
    expect(reduce(state, "k").state.memorySelected).toBe(1);
    expect(reduce(state, "home").state.memorySelected).toBe(0);
    expect(reduce(reduce(state, "pgup").state, "pgup").state.memorySelected).toBe(
      0
    );
    expect(reduce(state, "pgdn").state.memorySelected).toBe(2);
  });

  it("cycles category and scope filters and resets the selection", () => {
    let state = stateWithMemory({ memorySelected: 2 });
    const category = reduce(state, "c");
    expect(category.state.memoryCategory).toBe("decision");
    expect(category.state.memorySelected).toBe(0);
    state = category.state;
    for (const expected of [
      "convention",
      "discovery",
      "bugfix",
      "architecture",
      null,
    ]) {
      state = reduce(state, "c").state;
      expect(state.memoryCategory).toBe(expected);
    }

    const scope = reduce(state, "o");
    expect(scope.state.memoryScope).toBe("project");
    expect(scope.state.memorySelected).toBe(0);
    expect(reduce(scope.state, "o").state.memoryScope).toBe("global");
    expect(reduce(reduce(scope.state, "o").state, "o").state.memoryScope).toBe(
      "all"
    );
  });

  it("filters memory incrementally and closes the search line", () => {
    let state = reduce(stateWithMemory(), "/").state;
    expect(state.search.active).toBe(true);
    for (const key of ["d", "a", "t", "a"]) state = reduce(state, key).state;
    expect(state.search.query).toBe("data");
    expect(visibleMemory(state).map((entry) => entry.id)).toEqual(["b"]);

    state = reduce(state, "backspace").state;
    expect(state.search.query).toBe("dat");
    state = reduce(state, "enter").state;
    expect(state.search.active).toBe(false);
    expect(state.search.query).toBe("dat");

    state = reduce(state, "/").state;
    state = reduce(state, "esc").state;
    expect(state.search).toEqual({ active: false, query: "" });
  });

  it("opens details, help and the history prompt from memory", () => {
    const state = stateWithMemory();
    const detail = reduce(state, "enter");
    expect(detail.state.overlay?.type).toBe("detail");
    expect(reduce(detail.state, "esc").state.overlay).toBeNull();

    const help = reduce(state, "?");
    expect(help.state.overlay?.type).toBe("help");
    expect(reduce(help.state, "?").state.overlay).toBeNull();

    const prompt = reduce(state, "h");
    expect(prompt.state.overlay).toEqual({
      type: "history-prompt",
      input: "auth",
    });
    expect(reduce(prompt.state, "esc").state.overlay).toBeNull();
  });

  it("creates a new observation through the form", () => {
    let state = reduce(stateWithMemory(), "n").state;
    expect(state.overlay?.type).toBe("form");
    if (state.overlay?.type !== "form") throw new Error("form missing");
    expect(state.overlay.form.field).toBe("title");
    expect(state.overlay.form.category).toBe("decision");

    for (const key of ["N", "e", "w"]) state = reduce(state, key).state;
    state = reduce(state, "tab").state;
    for (const key of ["n", "e", "w", "-", "k", "e", "y"]) {
      state = reduce(state, key).state;
    }
    state = reduce(state, "tab").state;
    for (const key of ["B", "o", "d", "y"]) state = reduce(state, key).state;

    const submit = reduce(state, "ctrl+s");
    expect(submit.effects).toEqual([
      {
        type: "save",
        kind: "create",
        input: {
          category: "decision",
          title: "New",
          content: "Body",
          topicKey: "new-key",
          supersedes: null,
          scope: "project",
        },
      },
    ]);
    expect(submit.state.overlay?.type).toBe("form");
  });

  it("validates an empty form and supports cancel", () => {
    const opened = reduce(stateWithMemory(), "n").state;
    const submit = reduce(opened, "ctrl+s");
    expect(submit.effects).toEqual([]);
    expect(submit.state.notice?.kind).toBe("error");
    expect(submit.state.notice?.text).toMatch(/Title is required/i);
    expect(reduce(opened, "esc").state.overlay).toBeNull();
  });

  it("cycles the category field and adds newlines to content", () => {
    let state = reduce(stateWithMemory(), "n").state;
    // title -> key -> content -> category
    state = reduce(state, "tab").state;
    state = reduce(state, "tab").state;
    state = reduce(state, "tab").state;
    if (state.overlay?.type !== "form") throw new Error("form missing");
    expect(state.overlay.form.field).toBe("category");
    state = reduce(state, "right").state;
    if (state.overlay?.type !== "form") throw new Error("form missing");
    expect(state.overlay.form.category).toBe("convention");

    state = reduce(state, "tab").state;
    if (state.overlay?.type !== "form") throw new Error("form missing");
    expect(state.overlay.form.field).toBe("title");
    for (const key of ["T"]) state = reduce(state, key).state;
    state = reduce(state, "tab").state;
    state = reduce(state, "tab").state;
    state = reduce(state, "enter").state;
    state = reduce(state, "x").state;
    if (state.overlay?.type !== "form") throw new Error("form missing");
    expect(state.overlay.form.content).toBe("\nx");
    expect(state.overlay.form.category).toBe("convention");
  });

  it("opens a supersede form with the key, category and scope prefilled", () => {
    let state = stateWithMemory();
    state = reduce(state, "j").state; // global convention with key db
    const opened = reduce(state, "s").state;
    if (opened.overlay?.type !== "form") throw new Error("form missing");
    expect(opened.overlay.form.kind).toBe("supersede");
    expect(opened.overlay.form.key).toBe("db");
    expect(opened.overlay.form.category).toBe("convention");
    expect(opened.overlay.form.scope).toBe("global");
    expect(opened.overlay.form.field).toBe("title");

    for (const key of ["R"]) state = reduce(opened, key).state;
    state = reduce(state, "tab").state;
    for (const key of ["B"]) state = reduce(state, key).state;
    const submit = reduce(state, "ctrl+s");
    expect(submit.effects).toEqual([
      {
        type: "save",
        kind: "supersede",
        input: {
          category: "convention",
          title: "R",
          content: "B",
          topicKey: "db",
          supersedes: "db",
          scope: "global",
        },
      },
    ]);
  });

  it("refuses to supersede an unkeyed entry", () => {
    let state = stateWithMemory({ memorySelected: 2 });
    const result = reduce(state, "s");
    expect(result.effects).toEqual([]);
    expect(result.state.overlay).toBeNull();
    expect(result.state.notice?.kind).toBe("error");
    expect(result.state.notice?.text).toMatch(/no key/i);
    void state;
  });

  it("loads history from the key prompt and rejects an empty key", () => {
    let state = reduce(stateWithMemory(), "h").state;
    if (state.overlay?.type !== "history-prompt") throw new Error("prompt missing");
    state = reduce(state, "backspace").state;
    state = reduce(state, "backspace").state;
    state = reduce(state, "backspace").state;
    state = reduce(state, "backspace").state;
    expect(state.overlay).toEqual({ type: "history-prompt", input: "" });
    const empty = reduce(state, "enter");
    expect(empty.effects).toEqual([]);
    expect(empty.state.notice?.kind).toBe("error");

    for (const key of ["a", "u", "t", "h"]) state = reduce(state, key).state;
    const loaded = reduce(state, "enter");
    expect(loaded.state.screen).toBe("history");
    expect(loaded.state.historyKey).toBe("auth");
    expect(loaded.effects).toEqual([{ type: "loadHistory", key: "auth" }]);
  });

  it("navigates the history chain and cycles keys", () => {
    const history = {
      key: "auth",
      category: null,
      entries: [
        makeHistoryEntry({
          id: "old",
          title: "Old auth",
          status: "superseded",
          is_current: false,
          superseded_by: "new",
        }),
        makeHistoryEntry({
          id: "new",
          title: "New auth",
          status: "active",
          is_current: true,
          supersedes: "old",
        }),
      ],
    };
    let state = stateWithMemory({
      screen: "history",
      historyKey: "auth",
      data: {
        memory: stateWithMemory().data.memory,
        history,
        timeline: [],
      },
    });
    state = reduce(state, "j").state;
    expect(state.historySelected).toBe(1);
    const detail = reduce(state, "enter");
    expect(detail.state.overlay?.type).toBe("detail");

    state = { ...state, historySelected: 0 };
    const next = reduce(state, "]");
    expect(next.effects[0]).toEqual({ type: "loadHistory", key: "db" });
    expect(next.state.historyKey).toBe("db");
    const previous = reduce(next.state, "[");
    expect(previous.effects[0]).toEqual({ type: "loadHistory", key: "auth" });
  });

  it("cycles timeline type, scope and order filters", () => {
    let state = baseState({
      screen: "timeline",
      data: {
        memory: [],
        history: null,
        timeline: [
          makeTimelineEvent({ id: "o1", timestamp: "2026-01-01 00:00:01" }),
          makeTimelineEvent({
            id: "s1",
            type: "supersession",
            source_type: "observation",
            timestamp: "2026-01-01 00:00:02",
          }),
          makeTimelineEvent({
            id: "h1",
            type: "handoff",
            source_type: "handoff",
            scope: "project",
            timestamp: "2026-01-01 00:00:03",
          }),
        ],
      },
    });
    expect(visibleTimeline(state).map((event) => event.id)).toEqual([
      "h1",
      "s1",
      "o1",
    ]);
    state = reduce(state, "t").state;
    expect(state.timelineType).toBe("observation");
    expect(visibleTimeline(state).map((event) => event.id)).toEqual(["o1"]);
    state = reduce(state, "o").state;
    expect(state.timelineScope).toBe("global");
    state = reduce(state, "a").state;
    expect(state.timelineOrder).toBe("asc");
  });

  it("quits with q or Ctrl+C and does not mutate the input state", () => {
    const state = stateWithMemory();
    const snapshot = structuredClone(state);
    expect(reduce(state, "q").effects).toEqual([{ type: "quit" }]);
    expect(reduce(state, "ctrl+c").effects).toEqual([{ type: "quit" }]);
    reduce(state, "j");
    expect(state).toEqual(snapshot);

    const opened = reduce(state, "n").state;
    const formSnapshot = structuredClone(opened);
    for (const key of ["x", "tab", "y", "esc"]) reduce(opened, key);
    expect(opened).toEqual(formSnapshot);
  });

  it("applies data, save results and history results", () => {
    const state = stateWithMemory({ memorySelected: 2 });
    const data = applyData(
      state,
      {
        memory: [makeObservation({ id: "only" })],
        timeline: [makeTimelineEvent({ id: "only-event" })],
      },
      123
    );
    expect(data.nowMs).toBe(123);
    expect(data.memorySelected).toBe(0);

    const saved = applySaveSuccess(
      state,
      {
        ...makeObservation({ id: "new-id", title: "Saved title" }),
        entities: [],
      },
      "supersede"
    );
    expect(saved.overlay).toBeNull();
    expect(saved.notice?.kind).toBe("success");
    expect(saved.notice?.text).toContain("Saved title");
    expect(saved.notice?.text).toContain("kept in History");

    const failed = applySaveError(state, "duplicate key");
    expect(failed.notice).toEqual({ kind: "error", text: "duplicate key" });

    const historyResult = applyHistoryLoaded(state, {
      key: "auth",
      category: null,
      entries: [makeHistoryEntry({ id: "one", is_current: true })],
    });
    expect(historyResult.screen).toBe("history");
    expect(historyResult.historyKey).toBe("auth");
    expect(historyResult.historySelected).toBe(0);
  });

  it("parses script keys and rejects unknown tokens", () => {
    expect(parseScriptKeys("j,enter,h,q")).toEqual(["j", "enter", "h", "q"]);
    expect(parseScriptKeys("type:Hello world")).toEqual(
      Array.from("Hello world")
    );
    expect(parseScriptKeys("type:a\\,b")).toEqual(["a", ",", "b"]);
    expect(parseScriptKeys("type:one\\ntwo")).toEqual([
      "o",
      "n",
      "e",
      "\n",
      "t",
      "w",
      "o",
    ]);
    expect(parseScriptKeys("ctrl+s,pgup,shift+tab")).toEqual([
      "ctrl+s",
      "pgup",
      "shift+tab",
    ]);
    expect(() => parseScriptKeys("nope")).toThrow(/Unknown script key/);
  });

  it("exposes effects as a serializable value", () => {
    const result = reduce(stateWithMemory(), "r");
    expect(JSON.parse(JSON.stringify(result.effects))).toEqual([
      { type: "refresh", reason: "manual" },
    ]);
    const effect: TuiEffect = result.effects[0]!;
    expect(effect.type).toBe("refresh");
  });
});
