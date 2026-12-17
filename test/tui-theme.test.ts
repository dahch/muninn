import { describe, expect, it } from "vitest";
import {
  ansi256Theme,
  ansiTheme,
  detectTheme,
  plainTheme,
  truecolorTheme,
} from "../src/tui/theme.js";

describe("TUI color degradation", () => {
  it("always selects plain for NO_COLOR, dumb terminals and non-TTY output", () => {
    expect(detectTheme({ NO_COLOR: "1" }, true)).toBe(plainTheme);
    expect(detectTheme({ NO_COLOR: "" }, true)).toBe(plainTheme);
    expect(detectTheme({ TERM: "dumb" }, true)).toBe(plainTheme);
    expect(detectTheme({ FORCE_COLOR: "0" }, true)).toBe(plainTheme);
    expect(detectTheme({ TERM: "xterm-256color" }, false)).toBe(plainTheme);
  });

  it("detects truecolor, 256 and basic ANSI in that order", () => {
    expect(
      detectTheme({ COLORTERM: "truecolor", TERM: "xterm-256color" }, true)
    ).toBe(truecolorTheme);
    expect(detectTheme({ COLORTERM: "24bit" }, true)).toBe(truecolorTheme);
    expect(detectTheme({ TERM: "screen-256color" }, true)).toBe(ansi256Theme);
    expect(detectTheme({ TERM: "xterm" }, true)).toBe(ansiTheme);
    expect(detectTheme({}, true)).toBe(ansiTheme);
  });

  it("honours FORCE_COLOR when output is not a TTY", () => {
    expect(detectTheme({ FORCE_COLOR: "1", TERM: "xterm" }, false)).toBe(
      ansiTheme
    );
  });

  it("never emits escape sequences in the plain theme", () => {
    expect(plainTheme.paint("accent", "hello", { bold: true })).toBe("hello");
    expect(ansiTheme.paint("accent", "hello", { bold: true })).toContain("\x1b[");
    expect(ansi256Theme.paint("ok", "hello")).toContain("\x1b[38;5;");
    expect(truecolorTheme.paint("error", "hello")).toContain("\x1b[38;2;");
  });
});
