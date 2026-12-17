/**
 * Color themes for the TUI with conservative degradation:
 * truecolor (COLORTERM) → 256 (TERM) → basic ANSI → plain.
 *
 * NO_COLOR, TERM=dumb, FORCE_COLOR=0 and non-TTY output always select the
 * plain theme, which adds no escape sequences at all.
 */
export type ThemeRole =
  | "accent"
  | "muted"
  | "text"
  | "ok"
  | "warn"
  | "error"
  | "current"
  | "superseded"
  | "border"
  | "tabActive"
  | "tab";

export interface TextStyle {
  bold?: boolean;
  dim?: boolean;
  strike?: boolean;
  inverse?: boolean;
}

export interface Theme {
  readonly name: "plain" | "ansi" | "ansi256" | "truecolor";
  readonly color: boolean;
  paint(role: ThemeRole, text: string, style?: TextStyle): string;
}

const PLAIN: Theme = {
  name: "plain",
  color: false,
  paint(_role, text) {
    return text;
  },
};

const ANSI_ROLES: Record<ThemeRole, string> = {
  accent: "36",
  muted: "90",
  text: "37",
  ok: "32",
  warn: "33",
  error: "31",
  current: "32",
  superseded: "90",
  border: "90",
  tabActive: "36",
  tab: "90",
};

const ANSI256_ROLES: Record<ThemeRole, string> = {
  accent: "38;5;111",
  muted: "38;5;244",
  text: "38;5;252",
  ok: "38;5;114",
  warn: "38;5;221",
  error: "38;5;203",
  current: "38;5;114",
  superseded: "38;5;242",
  border: "38;5;240",
  tabActive: "38;5;111",
  tab: "38;5;244",
};

const TRUECOLOR_ROLES: Record<ThemeRole, string> = {
  accent: "38;2;122;180;255",
  muted: "38;2;143;152;168",
  text: "38;2;226;232;240",
  ok: "38;2;120;200;140",
  warn: "38;2;230;190;110",
  error: "38;2;240;120;120",
  current: "38;2;120;200;140",
  superseded: "38;2;130;140;155",
  border: "38;2;90;105;130",
  tabActive: "38;2;122;180;255",
  tab: "38;2;143;152;168",
};

function styledTheme(
  name: "ansi" | "ansi256" | "truecolor",
  roles: Record<ThemeRole, string>
): Theme {
  return {
    name,
    color: true,
    paint(role, text, style = {}) {
      const codes: string[] = [roles[role]];
      if (style.bold) codes.push("1");
      if (style.dim) codes.push("2");
      if (style.strike) codes.push("9");
      if (style.inverse) codes.push("7");
      return `\x1b[${codes.join(";")}m${text}\x1b[0m`;
    },
  };
}

export const plainTheme = PLAIN;
export const ansiTheme = styledTheme("ansi", ANSI_ROLES);
export const ansi256Theme = styledTheme("ansi256", ANSI256_ROLES);
export const truecolorTheme = styledTheme("truecolor", TRUECOLOR_ROLES);

export function detectTheme(
  env: NodeJS.ProcessEnv = process.env,
  isTTY: boolean = Boolean(process.stdout.isTTY)
): Theme {
  if (env.NO_COLOR !== undefined || env.FORCE_COLOR === "0") return PLAIN;
  if ((env.TERM ?? "").toLowerCase() === "dumb") return PLAIN;
  const force = env.FORCE_COLOR;
  if (!isTTY && force === undefined) return PLAIN;

  const colorTerm = (env.COLORTERM ?? "").toLowerCase();
  if (colorTerm.includes("truecolor") || colorTerm.includes("24bit")) {
    return truecolorTheme;
  }
  const term = (env.TERM ?? "").toLowerCase();
  if (term.includes("256color")) return ansi256Theme;
  return ansiTheme;
}
