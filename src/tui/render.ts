/**
 * Pure frame renderer: `(state, width, height, theme) => string[]`.
 *
 * Every returned line is exactly `width` display columns and the array length
 * is exactly `height`. Content is sanitized before styling, so terminal-control
 * injection cannot reach the screen. Narrow widths progressively drop columns
 * instead of breaking the layout.
 */
import { displayWidth, fitText, sanitizeTuiText, shortId, wrapText } from "./text.js";
import type { Theme, ThemeRole, TextStyle } from "./theme.js";
import {
  SCREENS,
  SCREEN_LABELS,
  categoryFilterLabel,
  displayTimestamp,
  formatAge,
  formTitle,
  visibleHistory,
  visibleMemory,
  visibleTimeline,
  type TuiForm,
  type TuiState,
} from "./model.js";

export interface ContentLine {
  text: string;
  role?: ThemeRole;
  style?: TextStyle;
}

interface Cell {
  text: string;
  width: number;
  role?: ThemeRole;
  style?: TextStyle;
  align?: "left" | "right" | "center";
}

const BLANK: ContentLine = { text: "" };

function joinCells(cells: Cell[], width: number, theme: Theme): string {
  let out = "";
  let used = 0;
  for (const cell of cells) {
    if (used >= width) break;
    const cellWidth = Math.max(0, Math.min(cell.width, width - used));
    if (cellWidth <= 0) continue;
    const fitted = fitText(cell.text, cellWidth, cell.align ?? "left");
    out += cell.role ? theme.paint(cell.role, fitted, cell.style) : fitted;
    used += cellWidth;
  }
  if (used < width) out += " ".repeat(width - used);
  return out;
}

function paintLine(
  line: ContentLine,
  width: number,
  theme: Theme
): string {
  const fitted = fitText(line.text, width);
  return line.role ? theme.paint(line.role, fitted, line.style) : fitted;
}

function padContent(lines: ContentLine[], height: number): ContentLine[] {
  const out = lines.slice(0, height);
  while (out.length < height) out.push(BLANK);
  return out;
}

function windowStart(selected: number, total: number, height: number): number {
  if (total <= height) return 0;
  return Math.max(
    0,
    Math.min(selected - Math.floor(height / 2), total - height)
  );
}

interface Group {
  lines: ContentLine[];
}

function scrolledWindow(
  lines: ContentLine[],
  scroll: number,
  height: number
): ContentLine[] {
  if (lines.length <= height) return lines;
  const start = Math.min(
    Math.max(0, Math.floor(scroll)),
    Math.max(0, lines.length - height)
  );
  return lines.slice(start, start + height);
}

function headerCount(state: TuiState): string {
  if (state.screen === "memory") {
    const total = state.data.memory.length;
    const shown = visibleMemory(state).length;
    return `${shown}/${total} active`;
  }
  if (state.screen === "history") {
    const entries = visibleHistory(state).length;
    return `${state.historyKey ?? "no key"} · ${entries}`;
  }
  if (state.screen === "timeline") {
    return `${visibleTimeline(state).length} events`;
  }
  return "append-only memory";
}

function renderHeader(
  state: TuiState,
  width: number,
  theme: Theme
): string {
  const compact = width < 54;
  const branch = state.project.branch ? `  (${state.project.branch})` : "";
  const left = compact
    ? `MUNINN  ${state.project.name}`
    : `MUNINN  ${state.project.name}${branch}`;
  const right = headerCount(state);
  const rightWidth = Math.min(
    displayWidth(right),
    Math.max(0, Math.floor(width / 2) - 1)
  );
  const leftWidth = Math.max(0, width - rightWidth - (rightWidth > 0 ? 1 : 0));
  const cells: Cell[] = [
    {
      text: left,
      width: leftWidth,
      role: "text",
      style: { bold: true },
    },
  ];
  if (rightWidth > 0) {
    cells.push(
      { text: " ", width: 1 },
      { text: right, width: rightWidth, role: "muted", align: "right" }
    );
  }
  return joinCells(cells, width, theme);
}

function renderTabs(
  state: TuiState,
  width: number,
  theme: Theme
): string {
  const compact = width < 56;
  const cells: Cell[] = [];
  for (const screen of SCREENS) {
    const index = SCREENS.indexOf(screen) + 1;
    const label = compact
      ? SCREEN_LABELS[screen].slice(0, screen === "history" ? 4 : 4)
      : SCREEN_LABELS[screen];
    const active = screen === state.screen;
    const text = active ? `[${index} ${label}]` : ` ${index} ${label} `;
    cells.push({
      text,
      width: displayWidth(text),
      role: active ? "tabActive" : "tab",
      style: active ? { bold: true } : undefined,
    });
    cells.push({ text: " ", width: 1 });
  }
  return joinCells(cells, width, theme);
}

function memoryLines(state: TuiState, width: number, height: number): ContentLine[] {
  const rows = visibleMemory(state);
  if (rows.length === 0) {
    const filtered =
      state.data.memory.length > 0 ||
      state.search.query.length > 0 ||
      state.memoryCategory !== null ||
      state.memoryScope !== "project";
    const messages = filtered
      ? [
          "No entries match the current filters.",
          "Press c for category, o for scope, Esc to clear search, or n to create one.",
        ]
      : [
          "No active entries. Press n to create one.",
          "Every keyed entry is a version chain; superseded entries stay in History.",
        ];
    return padContent(
      [{ text: "" }, ...messages.map((text) => ({ text, role: "muted" as const }))],
      height
    );
  }
  const start = windowStart(state.memorySelected, rows.length, height);
  const slice = rows.slice(start, start + height);
  const lines: ContentLine[] = [];
  for (let offset = 0; offset < slice.length; offset++) {
    const index = start + offset;
    const row = slice[offset]!;
    const selected = index === state.memorySelected;
    const prefix = selected ? "> " : "  ";
    const marker = row.is_current ? "● current" : `(${row.status})`;
    const age = formatAge(row.updated_at, state.nowMs);
    const category = `[${row.category}]`;
    const key = row.topic_key
      ? `${row.topic_key}@${row.scope === "global" ? "global" : "project"}`
      : "—";
    let line: string;
    if (width >= 110) {
      const left =
        `${prefix}${fitText(marker, 9)} ${fitText(category, 14)} ` +
        `${fitText(key, 18)} `;
      const remaining = Math.max(0, width - displayWidth(left) - 5);
      line =
        left +
        fitText(row.title, remaining) +
        " " +
        fitText(age, 4, "right");
    } else if (width >= 90) {
      const left =
        `${prefix}${fitText(marker, 9)} ${fitText(category, 14)} ` +
        `${fitText(key, 18)} `;
      const remaining = Math.max(0, width - displayWidth(left) - 5);
      line =
        left +
        fitText(row.title, remaining) +
        " " +
        fitText(age, 4, "right");
    } else if (width >= 70) {
      const left =
        `${prefix}${fitText(marker, 9)} ${fitText(category, 14)} `;
      const remaining = Math.max(0, width - displayWidth(left) - 5);
      line =
        left +
        fitText(row.title, remaining) +
        " " +
        fitText(age, 4, "right");
    } else if (width >= 60) {
      const left = `${prefix}${fitText(marker, 9)} `;
      const remaining = Math.max(0, width - displayWidth(left) - 5);
      line =
        left + fitText(row.title, remaining) + " " + fitText(age, 4, "right");
    } else if (width >= 40) {
      const left = `${prefix}${fitText(marker, 9)} `;
      line = left + fitText(row.title, Math.max(0, width - displayWidth(left)));
    } else {
      const compactMarker = row.is_current ? "●" : "x";
      const left = `${prefix}${compactMarker} `;
      line = left + fitText(row.title, Math.max(0, width - displayWidth(left)));
    }
    lines.push({
      text: line,
      role: selected ? "accent" : "text",
      style: selected ? { bold: true } : undefined,
    });
  }
  return padContent(lines, height);
}

function historyLines(state: TuiState, width: number, height: number): ContentLine[] {
  const entries = visibleHistory(state);
  if (!state.historyKey) {
    return padContent(
      [
        { text: "" },
        { text: "No history key selected.", role: "muted" },
        {
          text: "Press h to type a key, or pick a keyed entry in Memory and press h.",
          role: "muted",
        },
      ],
      height
    );
  }
  if (entries.length === 0) {
    return padContent(
      [
        { text: "" },
        {
          text: `No entries found for key "${state.historyKey}".`,
          role: "muted",
        },
        { text: "Press [ or ] to choose another key, or h to type one.", role: "muted" },
      ],
      height
    );
  }
  const groups: Group[] = entries.map((entry) => {
    const current = entry.is_current === true;
    const marker = current ? "● current" : "x superseded";
    const status = current ? "(current)" : "(superseded)";
    const timestamp = displayTimestamp(entry.created_at);
    const line1 = `${fitText(marker, 13)} ${timestamp} [${entry.category}] ${entry.title} ${status}`;
    const links = `id:${shortId(entry.id)} · supersedes:${entry.supersedes ? shortId(entry.supersedes) : "—"} · superseded_by:${entry.superseded_by ? shortId(entry.superseded_by) : "—"} · created:${timestamp} · updated:${displayTimestamp(entry.updated_at)}`;
    const lines: ContentLine[] = [];
    for (const [index, wrapped] of wrapText(line1, width).entries()) {
      lines.push({
        text: wrapped,
        role: current ? "current" : "superseded",
        style: current
          ? { bold: true }
          : { dim: true, strike: index === 0 },
      });
    }
    for (const wrapped of wrapText(links, width)) {
      lines.push({
        text: wrapped,
        role: current ? "muted" : "superseded",
        style: { dim: true },
      });
    }
    return { lines };
  });
  return padContent(
    windowGroupsWithSelection(groups, state.historySelected, height),
    height
  );
}

function windowGroupsWithSelection(
  groups: Group[],
  selected: number,
  height: number
): ContentLine[] {
  if (groups.length === 0 || height <= 0) return [];
  const index = Math.min(Math.max(selected, 0), groups.length - 1);
  const heights = groups.map((group) => group.lines.length);
  let start = index;
  let used = heights[index] ?? 0;
  while (start > 0 && used + (heights[start - 1] ?? 0) <= height) {
    start -= 1;
    used += heights[start] ?? 0;
  }
  if (heights[index]! > height) {
    return groups[index]!.lines.slice(0, height).map((line, lineIndex) => ({
      ...line,
      text: lineIndex === 0 ? `> ${line.text.replace(/^ /, "")}` : line.text,
      role: "accent",
      style: { bold: true },
    }));
  }
  const out: ContentLine[] = [];
  for (let cursor = start; cursor < groups.length; cursor++) {
    const group = groups[cursor]!;
    if (out.length + group.lines.length > height) break;
    for (let lineIndex = 0; lineIndex < group.lines.length; lineIndex++) {
      const line = group.lines[lineIndex]!;
      if (cursor === index && lineIndex === 0) {
        out.push({
          ...line,
          text: `> ${line.text}`,
          role: "accent",
          style: { bold: true },
        });
      } else {
        out.push(cursor === index ? { ...line, role: "accent" } : line);
      }
    }
  }
  return out;
}

function timelineLines(state: TuiState, width: number, height: number): ContentLine[] {
  const events = visibleTimeline(state);
  if (events.length === 0) {
    return padContent(
      [
        { text: "" },
        { text: "No timeline events for these filters.", role: "muted" },
        { text: "Press t for type, o for scope, a for order, or r to refresh.", role: "muted" },
      ],
      height
    );
  }
  const groups: Group[] = events.map((event) => {
    const role: ThemeRole =
      event.type === "handoff"
        ? "ok"
        : event.type === "supersession"
          ? "warn"
          : "text";
    const timestamp = displayTimestamp(event.timestamp);
    const header = `${timestamp}  ${event.type.padEnd(12)} ${event.scope.padEnd(7)}`;
    const lines: ContentLine[] = [];
    const summary = sanitizeTuiText(event.summary);
    if (width >= 100) {
      const left = `${header}  `;
      lines.push({
        text: left + fitText(summary, Math.max(0, width - displayWidth(left))),
        role,
      });
    } else {
      for (const wrapped of wrapText(`${header}  ${summary}`, width)) {
        lines.push({ text: wrapped, role });
      }
    }
    const meta = `id:${shortId(event.id)}${event.replaces_id ? ` · replaces:${shortId(event.replaces_id)}` : ""}${event.key ? ` · key:${event.key}` : ""}`;
    for (const wrapped of wrapText(meta, width)) {
      lines.push({ text: wrapped, role: "muted", style: { dim: true } });
    }
    return { lines };
  });
  return padContent(
    windowGroupsWithSelection(groups, state.timelineSelected, height),
    height
  );
}

function helpContent(width: number): ContentLine[] {
  const sections: Array<{ title: string; body: string[] }> = [
    {
      title: "Append-only memory",
      body: [
        "Entries are never deleted or overwritten. Superseding a key adds a new current entry and keeps the previous one as superseded, with supersedes / superseded_by links in History and a supersession event in Timeline.",
        "A second active entry with the same key is rejected until you supersede it explicitly.",
      ],
    },
    {
      title: "Navigation",
      body: [
        "Tab / Shift+Tab or 1..4 switch Memory, History, Timeline and Help. j/k or arrows move; PgUp/PgDn page; g/G jump; r refreshes; ? opens help; q quits.",
      ],
    },
    {
      title: "Memory",
      body: [
        "/ incremental search over title, key and content. c cycles category filter, o cycles scope. Enter opens details. n creates a new observation. s supersedes the selected keyed entry. h opens history for the selected key.",
      ],
    },
    {
      title: "History",
      body: [
        "The complete chain for one key, oldest first. Superseded rows are marked x superseded and current rows ● current. [ and ] change key; h types a key; Enter opens details.",
      ],
    },
    {
      title: "Timeline",
      body: [
        "Derived from observations, handoffs and supersession links; no table is created. t cycles type, o cycles scope, a toggles ascending/descending order, j/k scrolls.",
      ],
    },
    {
      title: "Forms",
      body: [
        "Tab / Shift+Tab move between fields; ←/→ cycle category; Enter adds a newline in content; Ctrl+S saves; Esc cancels. The previous entry is kept when superseding.",
      ],
    },
    {
      title: "Script mode",
      body: [
        'muninn tui --script "j,enter,h,q" renders frames without a TTY. Named keys: enter, tab, esc, up, down, left, right, pgup, pgdn, home, end, backspace, ctrl+s, ctrl+c. Use type:text to type literal text.',
      ],
    },
  ];
  const lines: ContentLine[] = [];
  for (const section of sections) {
    lines.push({ text: section.title, role: "accent", style: { bold: true } });
    for (const paragraph of section.body) {
      for (const wrapped of wrapText(paragraph, Math.max(1, width - 2))) {
        lines.push({ text: `  ${wrapped}`, role: "text" });
      }
    }
    lines.push(BLANK);
  }
  return lines;
}

function detailLines(state: TuiState, width: number): ContentLine[] {
  if (!state.overlay || state.overlay.type !== "detail") return [];
  const entry = state.overlay.entry;
  const lines: ContentLine[] = [];
  for (const wrapped of wrapText(entry.title, width)) {
    lines.push({ text: wrapped, role: "accent", style: { bold: true } });
  }
  lines.push(BLANK);
  const meta: Array<[string, string]> = [
    ["Category", entry.category],
    ["Key", entry.topic_key ?? "—"],
    ["Scope", entry.scope === "global" ? "global" : "project"],
    ["Status", entry.is_current === false || entry.status === "superseded"
      ? "superseded"
      : "active (current)"],
    ["ID", entry.id],
    ["Created", displayTimestamp(entry.created_at)],
    ["Updated", displayTimestamp(entry.updated_at)],
    ["Supersedes", entry.supersedes ?? "—"],
    ["Superseded by", entry.superseded_by ?? "—"],
  ];
  for (const [label, value] of meta) {
    for (const wrapped of wrapText(`${label}: ${value}`, width)) {
      lines.push({ text: wrapped, role: "muted" });
    }
  }
  lines.push(BLANK);
  lines.push({ text: "Content", role: "accent", style: { bold: true } });
  for (const wrapped of wrapText(entry.content, width)) {
    lines.push({ text: wrapped, role: "text" });
  }
  return lines;
}

function formLines(
  state: TuiState,
  width: number,
  height: number
): ContentLine[] {
  if (!state.overlay || state.overlay.type !== "form") return [];
  const form: TuiForm = state.overlay.form;
  const lines: ContentLine[] = [];
  lines.push({
    text: formTitle(form),
    role: "accent",
    style: { bold: true },
  });
  if (form.kind === "supersede") {
    for (const wrapped of wrapText(
      "The previous entry is kept in History. Nothing is deleted.",
      width
    )) {
      lines.push({ text: wrapped, role: "warn" });
    }
  }
  lines.push(BLANK);
  const fieldLine = (
    field: TuiForm["field"],
    label: string,
    value: string,
    suffix = ""
  ): ContentLine => {
    const focused = form.field === field;
    const prefix = focused ? "> " : "  ";
    const cursor = focused ? "_" : "";
    return {
      text: `${prefix}${label}: ${value}${cursor}${suffix}`,
      role: focused ? "accent" : "text",
      style: focused ? { bold: true } : undefined,
    };
  };
  const categorySuffix =
    form.kind === "create" ? "  (←/→)" : "  (fixed)";
  const keyValue = form.key || (form.kind === "create" ? "" : "—");
  const keySuffix = form.kind === "create" ? "  (optional)" : "  (fixed)";

  const fixedLines: ContentLine[] = [
    fieldLine("category", "Category", `[${form.category}]`, categorySuffix),
  ];
  // Title and key are single-line fields; keep them visible at narrow widths.
  fixedLines.push({
    text:
      (form.field === "title" ? "> " : "  ") +
      `Title: ${form.title}${form.field === "title" ? "_" : ""}`,
    role: form.field === "title" ? "accent" : "text",
    style: form.field === "title" ? { bold: true } : undefined,
  });
  fixedLines.push({
    text:
      (form.field === "key" ? "> " : "  ") +
      `Key: ${keyValue}${form.field === "key" ? "_" : ""}${keySuffix}`,
    role: form.field === "key" ? "accent" : "text",
    style: form.field === "key" ? { bold: true } : undefined,
  });
  const contentFocused = form.field === "content";
  fixedLines.push({
    text: `${contentFocused ? "> " : "  "}Content:`,
    role: contentFocused ? "accent" : "text",
    style: contentFocused ? { bold: true } : undefined,
  });

  for (const line of fixedLines) {
    for (const wrapped of wrapText(line.text, width)) {
      lines.push({ ...line, text: wrapped });
    }
  }

  const remaining = Math.max(1, height - lines.length);
  const contentText = form.content || "";
  const contentWrapped = wrapText(
    contentText.length > 0 ? `  ${contentText}` : "  ",
    width
  );
  const visibleContent = contentWrapped.slice(-remaining);
  const truncated = visibleContent.length < contentWrapped.length;
  for (let index = 0; index < visibleContent.length; index++) {
    let text = visibleContent[index]!;
    if (index === 0 && truncated) {
      text = fitText(`… ${text.trimStart()}`, width);
    }
    if (index === visibleContent.length - 1 && contentFocused) {
      text = `${text}_`;
    }
    lines.push({
      text,
      role: "text",
    });
  }
  return padContent(lines, height);
}

function historyPromptLines(
  state: TuiState,
  width: number,
  height: number
): ContentLine[] {
  if (!state.overlay || state.overlay.type !== "history-prompt") return [];
  const lines: ContentLine[] = [
    { text: "History by key", role: "accent", style: { bold: true } },
    BLANK,
    {
      text: `> Key: ${state.overlay.input}_`,
      role: "accent",
      style: { bold: true },
    },
    {
      text: "Enter loads the complete chain; Esc cancels.",
      role: "muted",
    },
    BLANK,
    { text: "Keys in current memory:", role: "muted" },
  ];
  const keys = Array.from(
    new Set(
      state.data.memory
        .map((entry) => entry.topic_key)
        .filter((value): value is string => Boolean(value))
    )
  ).sort();
  if (keys.length === 0) {
    lines.push({ text: "  (none yet)", role: "muted" });
  } else {
    for (const wrapped of wrapText(`  ${keys.join(" · ")}`, width)) {
      lines.push({ text: wrapped, role: "muted" });
    }
  }
  return padContent(lines, height);
}

function emptyFilterNote(state: TuiState): string {
  return `category:${categoryFilterLabel(state.memoryCategory)} scope:${state.memoryScope}`;
}

function statusLine(state: TuiState, width: number, theme: Theme): string {
  if (state.notice) {
    const prefix =
      state.notice.kind === "error"
        ? "! "
        : state.notice.kind === "success"
          ? "✓ "
          : "· ";
    const role: ThemeRole =
      state.notice.kind === "error"
        ? "error"
        : state.notice.kind === "success"
          ? "ok"
          : "accent";
    return paintLine(
      {
        text: prefix + state.notice.text,
        role,
        style: state.notice.kind === "error" ? { bold: true } : undefined,
      },
      width,
      theme
    );
  }
  let text = "";
  let role: ThemeRole = "muted";
  if (state.screen === "memory") {
    const shown = visibleMemory(state).length;
    const total = state.data.memory.length;
    if (state.search.active) {
      text = `Search: /${state.search.query}_  ·  ${shown} shown`;
      role = "accent";
    } else {
      text = `● ${total} active · ${shown} shown · ${emptyFilterNote(state)}`;
    }
  } else if (state.screen === "history") {
    const entries = visibleHistory(state).length;
    const position = entries > 0 ? `${Math.min(state.historySelected + 1, entries)}/${entries}` : "0/0";
    text = `key: ${state.historyKey ?? "—"} · ${entries} entries · ${position}`;
  } else if (state.screen === "timeline") {
    text = `${visibleTimeline(state).length} events · type:${state.timelineType} · scope:${state.timelineScope} · ${state.timelineOrder === "asc" ? "oldest first" : "newest first"}`;
  } else {
    text = "Append-only memory: superseded entries stay in History";
  }
  return paintLine({ text, role }, width, theme);
}

function hintsFor(state: TuiState): { full: string; compact: string } {
  if (state.overlay) {
    if (state.overlay.type === "form") {
      return {
        full: "Tab/Shift+Tab field · ←/→ category · Ctrl+S save · Esc cancel",
        compact: "Tab · Ctrl+S save · Esc cancel",
      };
    }
    if (state.overlay.type === "history-prompt") {
      return { full: "Enter load · Esc cancel", compact: "Enter · Esc" };
    }
    if (state.overlay.type === "detail") {
      return {
        full: "Esc close · j/k scroll · h history · s supersede · q quit",
        compact: "Esc · j/k · h · s · q",
      };
    }
    return { full: "Esc/? close · j/k scroll · q quit", compact: "Esc · j/k · q" };
  }
  if (state.screen === "memory") {
    return {
      full: "j/k move · Enter details · / search · n new · s supersede · h history · c category · o scope · r refresh · ? help · q quit",
      compact: "j/k · Enter · / · n · s · h · ? · q",
    };
  }
  if (state.screen === "history") {
    return {
      full: "j/k move · [ ] key · Enter details · h key · r refresh · Tab screen · ? help · q quit",
      compact: "j/k · [ ] · Enter · h · ? · q",
    };
  }
  if (state.screen === "timeline") {
    return {
      full: "j/k move · t type · o scope · a order · r refresh · Tab screen · ? help · q quit",
      compact: "j/k · t · o · a · ? · q",
    };
  }
  return {
    full: "j/k scroll · Esc back · Tab screen · q quit",
    compact: "j/k · Esc · q",
  };
}

function contentForOverlay(
  state: TuiState,
  width: number,
  height: number
): ContentLine[] | null {
  if (!state.overlay) return null;
  if (state.overlay.type === "help") {
    return padContent(
      scrolledWindow(helpContent(width), state.helpScroll, height),
      height
    );
  }
  if (state.overlay.type === "detail") {
    return padContent(
      scrolledWindow(detailLines(state, width), state.overlay.scroll, height),
      height
    );
  }
  if (state.overlay.type === "form") {
    return formLines(state, width, height);
  }
  return historyPromptLines(state, width, height);
}

function contentForScreen(
  state: TuiState,
  width: number,
  height: number
): ContentLine[] {
  if (state.screen === "memory") return memoryLines(state, width, height);
  if (state.screen === "history") return historyLines(state, width, height);
  if (state.screen === "timeline") return timelineLines(state, width, height);
  return padContent(
    scrolledWindow(helpContent(width), state.helpScroll, height),
    height
  );
}

export function render(
  state: TuiState,
  width: number,
  height: number,
  theme: Theme
): string[] {
  const w = Math.max(0, Math.floor(width));
  const h = Math.max(0, Math.floor(height));
  if (w === 0 || h === 0) return [];

  const header = renderHeader(state, w, theme);
  const tabs = renderTabs(state, w, theme);
  const hints = hintsFor(state);
  const hintText = w < 64 ? hints.compact : hints.full;
  const hintLine = paintLine({ text: hintText, role: "muted" }, w, theme);

  if (h === 1) return [header];
  if (h === 2) return [header, hintLine];
  if (h === 3) {
    const content = contentForOverlay(state, w, 1) ??
      contentForScreen(state, w, 1);
    return [header, paintLine(content[0] ?? BLANK, w, theme), hintLine];
  }
  if (h === 4) {
    const content = contentForOverlay(state, w, 1) ??
      contentForScreen(state, w, 1);
    return [
      header,
      tabs,
      paintLine(content[0] ?? BLANK, w, theme),
      hintLine,
    ];
  }

  const contentHeight = h - 4;
  const status = statusLine(state, w, theme);
  const content =
    contentForOverlay(state, w, contentHeight) ??
    contentForScreen(state, w, contentHeight);
  const body = padContent(content, contentHeight).map((line) =>
    paintLine(line, w, theme)
  );
  return [header, tabs, ...body, status, hintLine];
}

