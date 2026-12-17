import { describe, expect, it } from "vitest";
import { render } from "../src/tui/render.js";
import { emptyForm, type TuiState } from "../src/tui/model.js";
import { ansi256Theme, plainTheme, truecolorTheme } from "../src/tui/theme.js";
import { displayWidth, stripAnsi } from "../src/tui/text.js";
import {
  baseState,
  makeHistoryEntry,
  makeObservation,
  makeTimelineEvent,
} from "./tui-helpers.js";

function expectFrame(
  frame: string[],
  width: number,
  height: number
): void {
  expect(frame).toHaveLength(height);
  for (const line of frame) {
    expect(displayWidth(line)).toBe(width);
  }
}

function populated(overrides: Partial<TuiState> = {}): TuiState {
  return baseState({
    data: {
      memory: [
        makeObservation({
          id: "current-auth",
          title: "Auth is a port",
          topic_key: "auth",
          category: "decision",
          content: "Tokens are validated behind an AuthPort.",
        }),
        makeObservation({
          id: "global-style",
          title: "Prefer small modules",
          topic_key: "style",
          category: "convention",
          scope: "global",
          updated_at: "2026-01-01 00:04:00",
        }),
      ],
      history: {
        key: "auth",
        category: null,
        entries: [
          makeHistoryEntry({
            id: "old-auth",
            title: "Auth in middleware",
            status: "superseded",
            is_current: false,
            superseded_by: "current-auth",
            updated_at: "2026-01-01 00:01:00",
          }),
          makeHistoryEntry({
            id: "current-auth",
            title: "Auth is a port",
            status: "active",
            is_current: true,
            supersedes: "old-auth",
            updated_at: "2026-01-01 00:02:00",
          }),
        ],
      },
      timeline: [
        makeTimelineEvent({
          id: "evt-1",
          type: "supersession",
          source_type: "observation",
          summary: "Auth in middleware -> Auth is a port",
          replaces_id: "current-auth",
          timestamp: "2026-01-01 00:03:00",
        }),
        makeTimelineEvent({
          id: "evt-2",
          type: "handoff",
          source_type: "handoff",
          scope: "project",
          summary: "Handoff: finish the audit",
          timestamp: "2026-01-01 00:04:00",
        }),
      ],
    },
    ...overrides,
  });
}

describe("TUI renderer", () => {
  it("always returns an exact width and height", () => {
    const states = [
      populated(),
      populated({ screen: "history", historyKey: "auth" }),
      populated({ screen: "timeline" }),
      populated({ screen: "help" }),
      populated({ overlay: { type: "form", form: emptyForm("create") } }),
      populated({
        overlay: {
          type: "detail",
          entry: makeObservation({ id: "detail", title: "Detail frame" }),
          scroll: 0,
        },
      }),
    ];
    for (const width of [40, 80, 120]) {
      for (const height of [5, 12, 20, 30]) {
        for (const state of states) {
          expectFrame(render(state, width, height, plainTheme), width, height);
        }
      }
    }
  });

  it("renders a useful empty state", () => {
    const frame = render(baseState(), 80, 20, plainTheme).join("\n");
    expect(frame).toContain("No active entries. Press n to create one.");
    expect(frame).toContain("superseded entries stay in History");
  });

  it("renders current memory rows with marker, category, key and age", () => {
    const frame = render(populated(), 120, 20, plainTheme).join("\n");
    expect(frame).toContain("● current");
    expect(frame).toContain("[decision]");
    expect(frame).toContain("auth@project");
    expect(frame).toContain("Auth is a port");
    expect(frame).toContain("5m");
    expect(frame).toContain("> ● current");
  });

  it("drops columns and truncates responsibly below 60 columns", () => {
    const frame = render(populated(), 40, 20, plainTheme);
    expectFrame(frame, 40, 20);
    const text = frame.join("\n");
    expect(text).toContain("● current");
    expect(text).toContain("…");
    expect(text).not.toContain("auth@project");
  });

  it("uses no escape sequences in the plain or NO_COLOR theme", () => {
    const frame = render(populated(), 80, 20, plainTheme);
    for (const line of frame) {
      expect(line).not.toContain("\x1b");
    }
  });

  it("keeps colored frames exactly aligned when ANSI and wide glyphs are present", () => {
    const state = populated({
      data: {
        ...populated().data,
        memory: [
          makeObservation({
            id: "wide",
            title: "数据库更新 🚀 release",
            topic_key: "wide-key",
            category: "architecture",
          }),
        ],
      },
    });
    for (const theme of [ansi256Theme, truecolorTheme]) {
      const frame = render(state, 80, 20, theme);
      expectFrame(frame, 80, 20);
      expect(frame.some((line) => line.includes("\x1b["))).toBe(true);
      expect(stripAnsi(frame.join("\n"))).toContain("数据库更新 🚀");
    }
  });

  it("renders history with superseded/current markers and version links", () => {
    const frame = render(
      populated({ screen: "history", historyKey: "auth" }),
      120,
      20,
      plainTheme
    ).join("\n");
    expect(frame).toContain("x superseded");
    expect(frame).toContain("(superseded)");
    expect(frame).toContain("● current");
    expect(frame).toContain("(current)");
    expect(frame).toContain("supersedes:");
    expect(frame).toContain("superseded_by:");
    expect(frame).toContain("> x superseded");
  });

  it("renders timeline events with type, scope, summary, id and replaces", () => {
    const frame = render(
      populated({ screen: "timeline" }),
      120,
      20,
      plainTheme
    ).join("\n");
    expect(frame).toContain("supersession");
    expect(frame).toContain("handoff");
    expect(frame).toContain("Auth in middleware -> Auth is a port");
    expect(frame).toContain("replaces:");
    expect(frame).toContain("id:");
  });

  it("renders the detail overlay with content, metadata and links", () => {
    const entry = makeObservation({
      id: "detail-1",
      title: "Detailed decision",
      content: "The complete body is visible in the detail panel.",
      supersedes: "previous-id",
      superseded_by: null,
    });
    const frame = render(
      populated({
        overlay: { type: "detail", entry, scroll: 0 },
      }),
      100,
      24,
      plainTheme
    ).join("\n");
    expect(frame).toContain("Detailed decision");
    expect(frame).toContain("The complete body is visible");
    expect(frame).toContain("Supersedes: previous-id");
    expect(frame).toContain("Status: active (current)");
    expect(frame).toContain("Esc close");
  });

  it("renders the create and supersede form notes", () => {
    const create = render(
      populated({ overlay: { type: "form", form: emptyForm("create") } }),
      100,
      24,
      plainTheme
    ).join("\n");
    expect(create).toContain("New observation");
    expect(create).toContain("Category: [decision]");
    expect(create).toContain("Title:");
    expect(create).toContain("Content:");

    const supersede = render(
      populated({
        overlay: {
          type: "form",
          form: emptyForm("supersede", {
            category: "decision",
            key: "auth",
            scope: "project",
            sourceId: "current-auth",
            sourceTitle: "Auth is a port",
          }),
        },
      }),
      100,
      24,
      plainTheme
    ).join("\n");
    expect(supersede).toContain("Supersede \"auth\"");
    expect(supersede).toContain("The previous entry is kept in History");
    expect(supersede).toContain("Key: auth");
  });

  it("renders the history prompt and help overlay", () => {
    const prompt = render(
      populated({ overlay: { type: "history-prompt", input: "auth" } }),
      100,
      20,
      plainTheme
    ).join("\n");
    expect(prompt).toContain("History by key");
    expect(prompt).toContain("> Key: auth_");

    const help = render(
      populated({ overlay: { type: "help" } }),
      100,
      30,
      plainTheme
    ).join("\n");
    expect(help).toContain("Append-only memory");
    expect(help).toContain("never deleted or overwritten");
    expect(help).toContain("supersedes");
  });

  it("survives very small terminals without overflowing", () => {
    for (const [width, height] of [
      [20, 5],
      [30, 6],
      [40, 4],
      [1, 1],
    ] as const) {
      const frame = render(populated(), width, height, plainTheme);
      expect(frame).toHaveLength(height);
      for (const line of frame) expect(displayWidth(line)).toBe(width);
    }
  });

  it("matches the reference populated frame snapshot", () => {
    expect(
      render(populated(), 80, 20, plainTheme).join("\n")
    ).toMatchSnapshot();
  });
});
