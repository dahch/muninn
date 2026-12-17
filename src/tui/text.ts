/**
 * ANSI-aware text measurement and wrapping for the TUI.
 *
 * The renderer must produce exactly `width` display columns per line, with or
 * without color and with CJK/emoji content. Nothing here performs IO; every
 * helper is deterministic so frame snapshots stay stable.
 */
import { sanitizeTerminalText } from "../util/text.js";

const ANSI_PATTERN =
  /[\u001b\u009b][[()#;?]*(?:[0-9]{1,4}(?:;[0-9]{0,4})*)?[0-9A-ORZcf-nqry=><]/g;

export function stripAnsi(text: string): string {
  return String(text ?? "").replace(ANSI_PATTERN, "");
}

/** Tabs expand to four spaces; CRLF becomes LF; terminal controls are removed. */
export function sanitizeTuiText(text: string): string {
  return sanitizeTerminalText(String(text ?? ""))
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n");
}

function codePointWidth(codePoint: number): number {
  if (codePoint === 0) return 0;
  // Combining marks and zero-width/invisible format characters occupy no cell.
  if (
    (codePoint >= 0x0300 && codePoint <= 0x036f) ||
    (codePoint >= 0x1ab0 && codePoint <= 0x1aff) ||
    (codePoint >= 0x1dc0 && codePoint <= 0x1dff) ||
    (codePoint >= 0x20d0 && codePoint <= 0x20ff) ||
    (codePoint >= 0xfe20 && codePoint <= 0xfe2f) ||
    codePoint === 0xfeff ||
    (codePoint >= 0x200b && codePoint <= 0x200f)
  ) {
    return 0;
  }
  // East Asian Wide/Fullwidth and emoji blocks. Deliberately conservative: a
  // mis-measured wide glyph is worse than wrapping one column early.
  if (
    (codePoint >= 0x1100 && codePoint <= 0x115f) ||
    (codePoint >= 0x2e80 && codePoint <= 0x9fff) ||
    (codePoint >= 0xac00 && codePoint <= 0xd7a3) ||
    (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
    (codePoint >= 0xfe10 && codePoint <= 0xfe19) ||
    (codePoint >= 0xfe30 && codePoint <= 0xfe6f) ||
    (codePoint >= 0xff00 && codePoint <= 0xff60) ||
    (codePoint >= 0xffe0 && codePoint <= 0xffe6) ||
    (codePoint >= 0x1f300 && codePoint <= 0x1faff) ||
    (codePoint >= 0x20000 && codePoint <= 0x3fffd)
  ) {
    return 2;
  }
  return 1;
}

/** Display width of a string, ignoring ANSI sequences and counting wide glyphs. */
export function displayWidth(text: string): number {
  let width = 0;
  for (const char of stripAnsi(String(text ?? ""))) {
    const codePoint = char.codePointAt(0) ?? 0;
    width += codePointWidth(codePoint);
  }
  return width;
}

export interface WidthSlice {
  head: string;
  rest: string;
}

/** Split a plain string at a display-width boundary (never splits a codepoint). */
export function takeByWidth(text: string, width: number): WidthSlice {
  if (width <= 0) return { head: "", rest: text };
  let head = "";
  let used = 0;
  let index = 0;
  for (const char of text) {
    const charWidth = codePointWidth(char.codePointAt(0) ?? 0);
    if (used + charWidth > width) break;
    head += char;
    used += charWidth;
    index += char.length;
  }
  return { head, rest: text.slice(index) };
}

/** Truncate to a display width, reserving one column for an ellipsis. */
export function truncateToWidth(text: string, width: number): string {
  const clean = stripAnsi(text);
  if (width <= 0) return "";
  if (displayWidth(clean) <= width) return clean;
  if (width === 1) return "…";
  const { head } = takeByWidth(clean, width - 1);
  return `${head.trimEnd()}…`;
}

export function fitText(
  text: string,
  width: number,
  align: "left" | "right" | "center" = "left"
): string {
  if (width <= 0) return "";
  const line = truncateToWidth(sanitizeTuiText(text).replace(/\n/g, " "), width);
  const padding = Math.max(0, width - displayWidth(line));
  if (align === "right") return `${" ".repeat(padding)}${line}`;
  if (align === "center") {
    const left = Math.floor(padding / 2);
    return `${" ".repeat(left)}${line}${" ".repeat(padding - left)}`;
  }
  return `${line}${" ".repeat(padding)}`;
}

function wrapLine(line: string, width: number): string[] {
  if (width <= 0) return [""];
  const expanded = line.replace(/\t/g, "    ");
  if (displayWidth(expanded) <= width) return [expanded];
  const out: string[] = [];
  let current = "";
  const words = expanded.split(/(\s+)/).filter((part) => part.length > 0);
  for (const word of words) {
    if (displayWidth(current + word) <= width) {
      current += word;
      continue;
    }
    if (current.trimEnd().length > 0) {
      out.push(current.trimEnd());
      current = "";
    }
    let rest = word.replace(/^\s+/, "");
    while (displayWidth(rest) > width) {
      const { head, rest: tail } = takeByWidth(rest, width);
      if (head.length === 0) break;
      out.push(head);
      rest = tail;
    }
    current = rest;
  }
  if (current.trimEnd().length > 0 || out.length === 0) {
    out.push(current.trimEnd());
  }
  return out;
}

/** Word-wrap sanitized text to a display width, preserving explicit newlines. */
export function wrapText(text: string, width: number): string[] {
  const clean = sanitizeTuiText(text);
  const lines: string[] = [];
  for (const rawLine of clean.split("\n")) {
    lines.push(...wrapLine(rawLine, width));
  }
  return lines.length > 0 ? lines : [""];
}

/** Short, stable id prefix for dense list rows. */
export function shortId(id: string, length = 8): string {
  return id.length <= length ? id : id.slice(0, length);
}
