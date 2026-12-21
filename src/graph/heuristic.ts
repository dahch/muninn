/**
 * Tier C heuristic extraction for languages without a precise parser.
 *
 * The scanner masks comments and string literals before matching declarations
 * and call sites, supports multiline signatures for Swift and Kotlin, tracks
 * symbol line ranges and derives call receivers when they are obvious.
 */
import path from "node:path";
import { detectLanguage, normalizePath } from "./languages.js";
import { collectDoc, makeBuilder, MAX_SIGNATURE } from "./extract-util.js";
import type {
  CodeSymbolKind,
  ExtractedEdge,
  ExtractedFile,
  ExtractedSymbol,
} from "./types.js";

const MAX_SYMBOLS_PER_FILE = 4_000;
const MAX_EDGES_PER_FILE = 4_000;

const CALL_KEYWORDS = new Set([
  "if",
  "for",
  "while",
  "switch",
  "catch",
  "return",
  "sizeof",
  "typeof",
  "new",
  "delete",
  "import",
  "require",
  "function",
  "def",
  "fn",
  "func",
  "fun",
  "class",
  "struct",
  "enum",
  "interface",
  "object",
  "protocol",
  "extension",
  "actor",
  "typealias",
  "match",
  "when",
  "guard",
  "defer",
  "repeat",
  "case",
  "else",
  "do",
  "try",
  "throws",
  "async",
  "await",
  "in",
  "is",
  "as",
  "val",
  "var",
  "let",
  "const",
  "package",
  "using",
  "super",
  "this",
  "self",
  "init",
  "constructor",
  "print",
  "println",
  "printf",
  "echo",
  "override",
  "suspend",
  "operator",
  "infix",
]);

interface HeuristicPattern {
  regex: RegExp;
  kind: CodeSymbolKind;
  nameGroup: number;
  parentGroup?: number;
  exported?: boolean;
}

function patternsFor(language: string): HeuristicPattern[] {
  switch (language) {
    case "python":
      return [
        { regex: /^(\s*)class\s+(\w+)/, kind: "class", nameGroup: 2 },
        { regex: /^(\s*)(?:async\s+)?def\s+(\w+)\s*\(/, kind: "function", nameGroup: 2 },
        { regex: /^(\s*)([A-Z][A-Z0-9_]{2,})\s*=/, kind: "constant", nameGroup: 2 },
      ];
    case "go":
      return [
        { regex: /^\s*func\s+(?:\([^)]*\)\s*)?(\w+)/, kind: "function", nameGroup: 1 },
        { regex: /^\s*type\s+(\w+)\s+struct\b/, kind: "struct", nameGroup: 1 },
        { regex: /^\s*type\s+(\w+)\s+interface\b/, kind: "interface", nameGroup: 1 },
        { regex: /^\s*type\s+(\w+)\s+/, kind: "type", nameGroup: 1 },
      ];
    case "rust":
      return [
        { regex: /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?fn\s+(\w+)/, kind: "function", nameGroup: 1 },
        { regex: /^\s*(?:pub(?:\([^)]*\))?\s+)?struct\s+(\w+)/, kind: "struct", nameGroup: 1 },
        { regex: /^\s*(?:pub(?:\([^)]*\))?\s+)?enum\s+(\w+)/, kind: "enum", nameGroup: 1 },
        { regex: /^\s*(?:pub(?:\([^)]*\))?\s+)?trait\s+(\w+)/, kind: "trait", nameGroup: 1 },
        { regex: /^\s*(?:pub(?:\([^)]*\))?\s+)?type\s+(\w+)/, kind: "type", nameGroup: 1 },
        { regex: /^\s*impl(?:<[^>]*>)?\s+(?:[\w:]+\s+for\s+)?(\w+)/, kind: "class", nameGroup: 1 },
      ];
    case "java":
    case "scala":
    case "csharp":
    case "dart":
      return [
        { regex: /^\s*(?:public\s+|private\s+|protected\s+|internal\s+|open\s+|final\s+|abstract\s+)*(?:class|record|object)\s+(\w+)/, kind: "class", nameGroup: 1 },
        { regex: /^\s*(?:public\s+|private\s+|protected\s+|internal\s+)*(?:interface|protocol)\s+(\w+)/, kind: "interface", nameGroup: 1 },
        { regex: /^\s*(?:public\s+|private\s+|protected\s+|internal\s+)*enum(?:\s+class)?\s+(\w+)/, kind: "enum", nameGroup: 1 },
        { regex: /^\s*(?:public\s+|private\s+|protected\s+|internal\s+|static\s+|final\s+|abstract\s+|async\s+|override\s+|suspend\s+|open\s+|external\s+|native\s+|sync\s+|mutating\s+)*[\w<>\[\],.?]+\s+(\w+)\s*\([^;]*\)\s*(?:[:{]|throws|=>)/, kind: "method", nameGroup: 1 },
      ];
    case "c":
    case "cpp":
      return [
        { regex: /^\s*(?:typedef\s+)?(?:class|struct|union)\s+(\w+)/, kind: "struct", nameGroup: 1 },
        { regex: /^\s*enum(?:\s+class)?\s+(\w+)/, kind: "enum", nameGroup: 1 },
        { regex: /^\s*(?:[A-Za-z_][\w:<>,*&\s]*?)\s+(\w+)\s*\([^;]*\)\s*(?:const\s*)?\{/, kind: "function", nameGroup: 1 },
        { regex: /^\s*#define\s+(\w+)/, kind: "macro", nameGroup: 1 },
      ];
    case "ruby":
      return [
        { regex: /^\s*class\s+(\w+(?:::\w+)*)/, kind: "class", nameGroup: 1 },
        { regex: /^\s*module\s+(\w+)/, kind: "module", nameGroup: 1 },
        { regex: /^\s*def\s+(?:self\.)?(\w+[?!=]?)/, kind: "method", nameGroup: 1 },
      ];
    case "php":
      return [
        { regex: /^\s*(?:abstract\s+|final\s+)?class\s+(\w+)/, kind: "class", nameGroup: 1 },
        { regex: /^\s*interface\s+(\w+)/, kind: "interface", nameGroup: 1 },
        { regex: /^\s*(?:public\s+|private\s+|protected\s+|static\s+)*function\s+(\w+)\s*\(/, kind: "function", nameGroup: 1 },
      ];
    case "lua":
      return [
        { regex: /^\s*(?:local\s+)?function\s+([\w.:]+)\s*\(/, kind: "function", nameGroup: 1 },
      ];
    case "shell":
      return [
        { regex: /^\s*(?:function\s+)?(\w+)\s*\(\)\s*\{/, kind: "function", nameGroup: 1 },
      ];
    case "sql":
      return [
        { regex: /^\s*CREATE\s+(?:OR\s+REPLACE\s+)?(?:TABLE|VIEW|FUNCTION|PROCEDURE)\s+(?:IF\s+NOT\s+EXISTS\s+)?([\w."`]+)/i, kind: "class", nameGroup: 1 },
      ];
    case "elixir":
      return [
        { regex: /^\s*defmodule\s+([\w.]+)/, kind: "module", nameGroup: 1 },
        { regex: /^\s*defp?\s+(\w+[?!]?)/, kind: "function", nameGroup: 1 },
      ];
    default:
      return [
        { regex: /^\s*(?:export\s+)?(?:async\s+)?(?:function|def|fn|func)\s+(\w+)/, kind: "function", nameGroup: 1 },
        { regex: /^\s*(?:export\s+)?(?:class|interface|struct|trait|enum|type)\s+(\w+)/, kind: "class", nameGroup: 1 },
      ];
  }
}

function resolveHeuristicImport(
  filePath: string,
  language: string,
  rawLine: string,
  specifier: string
): string | null {
  if (language === "python") {
    const relative = rawLine.match(/^\s*from\s+(\.+)([\w.]*)\s+import/);
    if (relative) {
      let base = path.posix.dirname(filePath);
      for (let index = 1; index < relative[1].length; index++) {
        base = path.posix.dirname(base);
      }
      const modulePath = relative[2].replace(/\./g, "/");
      return normalizePath(path.posix.join(base, modulePath));
    }
    const absolute = rawLine.match(/^\s*from\s+([\w.]+)\s+import/);
    if (absolute) return absolute[1].replace(/\./g, "/");
    const plain = rawLine.match(/^\s*import\s+([\w.]+)/);
    if (plain) return plain[1].replace(/\./g, "/");
  }
  if (language === "ruby" && /require_relative/.test(rawLine)) {
    return normalizePath(path.posix.join(path.posix.dirname(filePath), specifier));
  }
  return null;
}

const IMPORT_PATTERNS: RegExp[] = [
  /^\s*#include\s+[<"]([^>"]+)[>"]/,
  /^\s*import\s+(?:static\s+)?([\w.]+)(?:\.\*)?;?$/,
  /^\s*from\s+([\w.]+)\s+import\s+/,
  /^\s*import\s+"([^"]+)"/,
  /^\s*use\s+([\w:]+)/,
  /^\s*package\s+([\w.]+);?/,
  /^\s*(?:require|require_relative)\s+['"]([^'"]+)['"]/,
  /^\s*using\s+([\w.]+);/,
];

const CALL_REGEX = /\b([A-Za-z_][A-Za-z0-9_]*)\s*\(/g;

interface MaskConfig {
  lineComments: string[];
  blockComments: boolean;
  nestedBlockComments: boolean;
  quotes: string[];
  triples: string[];
  swiftExtendedStrings: boolean;
}

function maskConfigFor(language: string): MaskConfig {
  switch (language) {
    case "python":
      return {
        lineComments: ["#"],
        blockComments: false,
        nestedBlockComments: false,
        quotes: ['"', "'"],
        triples: ['"""', "'''"],
        swiftExtendedStrings: false,
      };
    case "ruby":
      return {
        lineComments: ["#"],
        blockComments: false,
        nestedBlockComments: false,
        quotes: ['"', "'", "`"],
        triples: [],
        swiftExtendedStrings: false,
      };
    case "shell":
      return {
        lineComments: ["#"],
        blockComments: false,
        nestedBlockComments: false,
        quotes: ['"', "'"],
        triples: [],
        swiftExtendedStrings: false,
      };
    case "sql":
    case "lua":
      return {
        lineComments: ["--"],
        blockComments: true,
        nestedBlockComments: false,
        quotes: ['"', "'"],
        triples: [],
        swiftExtendedStrings: false,
      };
    case "haskell":
      return {
        lineComments: ["--"],
        blockComments: true,
        nestedBlockComments: true,
        quotes: ['"'],
        triples: [],
        swiftExtendedStrings: false,
      };
    case "elixir":
      return {
        lineComments: ["#"],
        blockComments: false,
        nestedBlockComments: false,
        quotes: ['"', "'"],
        triples: ['"""'],
        swiftExtendedStrings: false,
      };
    case "php":
      return {
        lineComments: ["//", "#"],
        blockComments: true,
        nestedBlockComments: false,
        quotes: ['"', "'"],
        triples: [],
        swiftExtendedStrings: false,
      };
    case "swift":
      return {
        lineComments: ["//"],
        blockComments: true,
        nestedBlockComments: true,
        quotes: ['"'],
        triples: ['"""'],
        swiftExtendedStrings: true,
      };
    case "kotlin":
      return {
        lineComments: ["//"],
        blockComments: true,
        nestedBlockComments: true,
        quotes: ['"', "'"],
        triples: ['"""'],
        swiftExtendedStrings: false,
      };
    case "go":
      return {
        lineComments: ["//"],
        blockComments: true,
        nestedBlockComments: false,
        quotes: ['"', "'", "`"],
        triples: [],
        swiftExtendedStrings: false,
      };
    default:
      return {
        lineComments: ["//"],
        blockComments: true,
        nestedBlockComments: false,
        quotes: ['"', "'"],
        triples: ['"""'],
        swiftExtendedStrings: false,
      };
  }
}

function maskSource(sourceText: string, language: string): string {
  const config = maskConfigFor(language);
  const out = new Array<string>(sourceText.length);
  const n = sourceText.length;
  const blank = (from: number, to: number): void => {
    for (let index = from; index < to; index++) {
      const ch = sourceText[index];
      out[index] = ch === "\n" || ch === "\r" ? ch : " ";
    }
  };
  let i = 0;
  while (i < n) {
    const ch = sourceText[i]!;
    out[i] = ch;
    let matchedLine: string | undefined;
    for (const prefix of config.lineComments) {
      if (sourceText.startsWith(prefix, i)) {
        matchedLine = prefix;
        break;
      }
    }
    if (matchedLine) {
      const end = sourceText.indexOf("\n", i);
      const stop = end === -1 ? n : end;
      blank(i, stop);
      i = stop;
      continue;
    }
    if (config.blockComments && sourceText.startsWith("/*", i)) {
      let depth = 1;
      let j = i + 2;
      while (j < n && depth > 0) {
        if (config.nestedBlockComments && sourceText.startsWith("/*", j)) {
          depth += 1;
          j += 2;
          continue;
        }
        if (sourceText.startsWith("*/", j)) {
          depth -= 1;
          j += 2;
          continue;
        }
        j += 1;
      }
      blank(i, j);
      i = j;
      continue;
    }
    if (config.swiftExtendedStrings && ch === "#") {
      let j = i;
      let hashes = 0;
      while (j < n && sourceText[j] === "#") {
        hashes += 1;
        j += 1;
      }
      if (hashes > 0 && sourceText[j] === '"') {
        const closing = '"' + "#".repeat(hashes);
        const end = sourceText.indexOf(closing, j + 1);
        const stop = end === -1 ? n : end + closing.length;
        blank(i, stop);
        i = stop;
        continue;
      }
    }
    let matchedTriple: string | undefined;
    for (const triple of config.triples) {
      if (sourceText.startsWith(triple, i)) {
        matchedTriple = triple;
        break;
      }
    }
    if (matchedTriple) {
      let j = i + matchedTriple.length;
      let closed = false;
      while (j < n) {
        if (sourceText[j] === "\\") {
          j += 2;
          continue;
        }
        if (sourceText.startsWith(matchedTriple, j)) {
          j += matchedTriple.length;
          closed = true;
          break;
        }
        j += 1;
      }
      const stop = closed ? j : n;
      blank(i, stop);
      i = stop;
      continue;
    }
    if (config.quotes.includes(ch)) {
      const multiline = ch === "`";
      let j = i + 1;
      let closed = false;
      while (j < n) {
        const current = sourceText[j]!;
        if (current === "\\") {
          j += 2;
          continue;
        }
        if (current === ch) {
          j += 1;
          closed = true;
          break;
        }
        if (!multiline && (current === "\n" || current === "\r")) break;
        j += 1;
      }
      if (closed) {
        blank(i, j);
        i = j;
        continue;
      }
      if (!multiline) {
        i += 1;
        continue;
      }
      blank(i, j);
      i = j;
      continue;
    }
    i += 1;
  }
  return out.join("");
}

interface Position {
  line: number;
  col: number;
}

interface DraftSymbol {
  name: string;
  kind: CodeSymbolKind;
  startLine: number;
  endLine: number;
  startCol: number;
  signature: string;
  doc: string | null;
  isExported: boolean;
  parentName: string | null;
  headerEndLine: number;
  headerEndCol: number;
  container: boolean;
  emit: boolean;
  qualified?: string;
}

interface LineDeclaration {
  keyword: string;
  kind: CodeSymbolKind;
  name: string;
  afterCol: number;
  isFunction: boolean;
  container: boolean;
  emit: boolean;
}

const SWIFT_MODIFIERS = new Set([
  "public",
  "private",
  "fileprivate",
  "internal",
  "open",
  "final",
  "package",
  "indirect",
  "static",
  "mutating",
  "nonmutating",
  "nonisolated",
  "isolated",
  "override",
  "convenience",
  "required",
  "dynamic",
  "weak",
  "lazy",
  "unowned",
  "unsafe",
  "optional",
  "prefix",
  "postfix",
  "infix",
  "distributed",
  "consuming",
  "borrowing",
  "sending",
  "async",
]);

const KOTLIN_MODIFIERS = new Set([
  "public",
  "private",
  "protected",
  "internal",
  "override",
  "open",
  "final",
  "abstract",
  "suspend",
  "inline",
  "noinline",
  "crossinline",
  "reified",
  "tailrec",
  "operator",
  "infix",
  "external",
  "expect",
  "actual",
  "const",
  "lateinit",
  "annotation",
  "inner",
  "companion",
  "data",
  "sealed",
  "value",
  "vararg",
]);

const BRACE_LANGUAGES = new Set([
  "go",
  "rust",
  "java",
  "scala",
  "csharp",
  "c",
  "cpp",
  "dart",
  "php",
]);

function lineIndent(line: string): number {
  return line.match(/^[ \t]*/)?.[0].length ?? 0;
}

function skipSpaces(line: string, index: number): number {
  let i = index;
  while (i < line.length && (line[i] === " " || line[i] === "\t")) i += 1;
  return i;
}

function skipBalancedAnglesOnLine(line: string, openIndex: number): number | null {
  if (line[openIndex] !== "<") return null;
  let depth = 0;
  for (let i = openIndex; i < line.length; i++) {
    const ch = line[i];
    if (ch === "<") depth += 1;
    else if (ch === ">") {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
  }
  return null;
}

function consumeAttributes(line: string, start: number): number {
  let i = start;
  while (true) {
    i = skipSpaces(line, i);
    if (line[i] === "@") {
      i += 1;
      while (i < line.length && /[A-Za-z0-9_.]/.test(line[i]!)) i += 1;
      if (line[i] === "(") {
        let depth = 0;
        i += 1;
        while (i < line.length) {
          const ch = line[i]!;
          if (ch === "(") depth += 1;
          else if (ch === ")") {
            if (depth === 0) {
              i += 1;
              break;
            }
            depth -= 1;
          }
          i += 1;
        }
      }
      continue;
    }
    return i;
  }
}

function parseSwiftType(keyword: string, line: string, restStart: number): LineDeclaration | null {
  const start = skipSpaces(line, restStart);
  const pattern = keyword === "extension" ? /^([A-Za-z_][A-Za-z0-9_.]*)/ : /^([A-Za-z_][A-Za-z0-9_]*)/;
  const match = line.slice(start).match(pattern);
  if (!match) return null;
  const name = match[1]!;
  const kind: CodeSymbolKind =
    keyword === "struct"
      ? "struct"
      : keyword === "enum"
        ? "enum"
        : keyword === "protocol"
          ? "interface"
          : keyword === "typealias"
            ? "type"
            : "class";
  const emit = keyword !== "extension";
  const container = keyword !== "typealias";
  return {
    keyword,
    kind,
    name,
    afterCol: start + match[0].length,
    isFunction: false,
    container,
    emit,
  };
}

function parseKotlinType(keyword: string, line: string, restStart: number): LineDeclaration | null {
  let start = skipSpaces(line, restStart);
  if (keyword === "enum") {
    const classMatch = line.slice(start).match(/^class\b/);
    if (!classMatch) return null;
    start = skipSpaces(line, start + classMatch[0].length);
  }
  if (keyword === "object" && (start >= line.length || line[start] === "{")) return null;
  const match = line.slice(start).match(/^([A-Za-z_][A-Za-z0-9_]*)/);
  if (!match) return null;
  const name = match[1]!;
  const kind: CodeSymbolKind =
    keyword === "interface" ? "interface" : keyword === "enum" ? "enum" : keyword === "typealias" ? "type" : "class";
  return {
    keyword,
    kind,
    name,
    afterCol: start + match[0].length,
    isFunction: false,
    container: keyword !== "typealias",
    emit: true,
  };
}

function parseSwiftFunction(line: string, restStart: number): LineDeclaration | null {
  let i = skipSpaces(line, restStart);
  if (line[i] === "<") {
    const end = skipBalancedAnglesOnLine(line, i);
    if (end === null) return null;
    i = skipSpaces(line, end);
  }
  const nameMatch = line.slice(i).match(/^([A-Za-z_][A-Za-z0-9_]*)/);
  if (!nameMatch) return null;
  const name = nameMatch[1]!;
  i += nameMatch[0].length;
  i = skipSpaces(line, i);
  if (line[i] === "<") {
    const end = skipBalancedAnglesOnLine(line, i);
    if (end === null) return null;
    i = skipSpaces(line, end);
  }
  if (line[i] !== "(") return null;
  return {
    keyword: "func",
    kind: "method",
    name,
    afterCol: i,
    isFunction: true,
    container: false,
    emit: true,
  };
}

function parseKotlinFunction(line: string, restStart: number): LineDeclaration | null {
  let i = skipSpaces(line, restStart);
  if (line[i] === "<") {
    const end = skipBalancedAnglesOnLine(line, i);
    if (end === null) return null;
    i = skipSpaces(line, end);
  }
  const paren = line.indexOf("(", i);
  if (paren === -1) return null;
  const segment = line.slice(i, paren).trimEnd();
  const nameMatch = segment.match(/(?:`([^`]+)`|([A-Za-z_][A-Za-z0-9_]*))$/);
  if (!nameMatch) return null;
  const name = nameMatch[1] ?? nameMatch[2]!;
  return {
    keyword: "fun",
    kind: "method",
    name,
    afterCol: paren,
    isFunction: true,
    container: false,
    emit: true,
  };
}

function decodeSwiftLine(line: string): LineDeclaration | null {
  let i = consumeAttributes(line, 0);
  while (i < line.length) {
    i = skipSpaces(line, i);
    if (i >= line.length) return null;
    const wordMatch = line.slice(i).match(/^([A-Za-z_][A-Za-z0-9_]*)/);
    if (!wordMatch) return null;
    const word = wordMatch[1]!;
    if (word === "class") {
      const nextStart = skipSpaces(line, i + word.length);
      const next = line.slice(nextStart).match(/^([A-Za-z_][A-Za-z0-9_]*)/)?.[1];
      if (
        next &&
        (SWIFT_MODIFIERS.has(next) ||
          next === "func" ||
          next === "var" ||
          next === "let" ||
          next === "subscript" ||
          next === "init")
      ) {
        i = nextStart;
        continue;
      }
      return parseSwiftType("class", line, i + word.length);
    }
    if (word === "func") return parseSwiftFunction(line, i + word.length);
    if (SWIFT_MODIFIERS.has(word)) {
      i += word.length;
      continue;
    }
    if (
      word === "struct" ||
      word === "enum" ||
      word === "protocol" ||
      word === "actor" ||
      word === "extension" ||
      word === "typealias"
    ) {
      return parseSwiftType(word, line, i + word.length);
    }
    return null;
  }
  return null;
}

function decodeKotlinLine(line: string): LineDeclaration | null {
  let i = consumeAttributes(line, 0);
  while (i < line.length) {
    i = skipSpaces(line, i);
    if (i >= line.length) return null;
    const wordMatch = line.slice(i).match(/^([A-Za-z_][A-Za-z0-9_]*)/);
    if (!wordMatch) return null;
    const word = wordMatch[1]!;
    if (word === "fun") {
      const afterFun = skipSpaces(line, i + word.length);
      const next = line.slice(afterFun).match(/^([A-Za-z_][A-Za-z0-9_]*)/)?.[1];
      if (next === "interface") {
        return parseKotlinType("interface", line, afterFun + "interface".length);
      }
      return parseKotlinFunction(line, i + word.length);
    }
    if (KOTLIN_MODIFIERS.has(word)) {
      i += word.length;
      continue;
    }
    if (word === "class" || word === "interface" || word === "object" || word === "enum" || word === "typealias") {
      return parseKotlinType(word, line, i + word.length);
    }
    return null;
  }
  return null;
}

function computeBracePairs(maskedLines: string[]): Map<string, Position> {
  const pairs = new Map<string, Position>();
  const stack: Position[] = [];
  for (let lineIndex = 0; lineIndex < maskedLines.length; lineIndex++) {
    const line = maskedLines[lineIndex]!;
    for (let col = 0; col < line.length; col++) {
      const ch = line[col];
      if (ch === "{") stack.push({ line: lineIndex + 1, col });
      else if (ch === "}") {
        const open = stack.pop();
        if (open) pairs.set(`${open.line}:${open.col}`, { line: lineIndex + 1, col });
      }
    }
  }
  return pairs;
}

function findClosingParen(maskedLines: string[], openLine: number, openCol: number): Position | null {
  let depth = 0;
  for (let lineIndex = openLine - 1; lineIndex < maskedLines.length; lineIndex++) {
    const line = maskedLines[lineIndex]!;
    const startCol = lineIndex === openLine - 1 ? openCol : 0;
    for (let col = startCol; col < line.length; col++) {
      const ch = line[col];
      if (ch === "(") depth += 1;
      else if (ch === ")") {
        depth -= 1;
        if (depth === 0) return { line: lineIndex + 1, col };
      }
    }
    if (lineIndex - (openLine - 1) > 400) break;
  }
  return null;
}

function findOpenParen(maskedLines: string[], lineIndex: number, afterCol: number): Position | null {
  for (let index = lineIndex; index < Math.min(maskedLines.length, lineIndex + 3); index++) {
    const line = maskedLines[index]!;
    if (index > lineIndex) {
      const trimmed = line.trim();
      if (!trimmed || !trimmed.startsWith("(")) return null;
    }
    const start = index === lineIndex ? afterCol : skipSpaces(line, 0);
    for (let col = start; col < line.length; col++) {
      const ch = line[col];
      if (ch === "(") return { line: index + 1, col };
      if (ch === "{" || ch === "=" || ch === ";" || ch === "}") return null;
    }
  }
  return null;
}

interface TailInfo {
  headerEndLine: number;
  headerEndCol: number;
  endLine: number;
}

function scanSwiftFunctionTail(
  maskedLines: string[],
  close: Position,
  declIndent: number,
  bracePairs: Map<string, Position>
): TailInfo {
  let scanLine = close.line;
  let scanCol = close.col + 1;
  let lastLine = close.line;
  let lastCol = maskedLines[close.line - 1]?.length ?? 0;
  while (scanLine <= maskedLines.length) {
    const line = maskedLines[scanLine - 1]!;
    for (let col = scanCol; col < line.length; col++) {
      const ch = line[col];
      if (ch === "{") {
        const closeBrace = bracePairs.get(`${scanLine}:${col}`);
        return {
          headerEndLine: scanLine,
          headerEndCol: col,
          endLine: closeBrace?.line ?? scanLine,
        };
      }
      if (ch === "}") {
        return { headerEndLine: lastLine, headerEndCol: lastCol, endLine: lastLine };
      }
    }
    lastLine = scanLine;
    lastCol = line.length;
    const nextIndex = scanLine;
    if (nextIndex >= maskedLines.length) break;
    const next = maskedLines[nextIndex]!;
    const nextTrim = next.trim();
    if (!nextTrim) break;
    if (/^(?:@|func\b|struct\b|class\b|enum\b|protocol\b|actor\b|extension\b|typealias\b|var\b|let\b|init\b|subscript\b|case\b|default\b|\})/.test(nextTrim)) {
      break;
    }
    const current = (scanLine === close.line ? line.slice(close.col + 1) : line).trim();
    const continues =
      nextTrim.startsWith("{") ||
      nextTrim.startsWith("->") ||
      nextTrim.startsWith("where") ||
      /^(?:async|throws|rethrows)\b/.test(nextTrim) ||
      /(?:->|where|,|&|\.)$/.test(current) ||
      lineIndent(next) > declIndent;
    if (!continues) break;
    scanLine = nextIndex + 1;
    scanCol = 0;
  }
  return { headerEndLine: lastLine, headerEndCol: lastCol, endLine: lastLine };
}

function scanExpressionEnd(maskedLines: string[], start: Position): number {
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  let lastLine = start.line;
  for (let lineIndex = start.line - 1; lineIndex < maskedLines.length; lineIndex++) {
    const line = maskedLines[lineIndex]!;
    const from = lineIndex === start.line - 1 ? start.col : 0;
    for (let col = from; col < line.length; col++) {
      const ch = line[col];
      if (ch === "(") paren += 1;
      else if (ch === ")") paren = Math.max(0, paren - 1);
      else if (ch === "[") bracket += 1;
      else if (ch === "]") bracket = Math.max(0, bracket - 1);
      else if (ch === "{") brace += 1;
      else if (ch === "}") brace = Math.max(0, brace - 1);
    }
    lastLine = lineIndex + 1;
    if (paren === 0 && bracket === 0 && brace === 0) {
      const rest = line.slice(from).trim();
      const nextTrim = (maskedLines[lineIndex + 1] ?? "").trim();
      if (rest.length === 0 && nextTrim.length > 0) continue;
      const trailing = /(?:[.,:+\-*/=<>!&|?]|->)\s*$/.test(rest);
      const nextContinues = /^(?:\.|\?\.|\?:|\|\||&&|->|as\b|is\b|else\b)/.test(nextTrim);
      if (!trailing && !nextContinues) break;
    }
  }
  return lastLine;
}

function scanKotlinFunctionTail(
  maskedLines: string[],
  close: Position,
  declIndent: number,
  bracePairs: Map<string, Position>
): TailInfo {
  let scanLine = close.line;
  let scanCol = close.col + 1;
  let lastLine = close.line;
  let lastCol = maskedLines[close.line - 1]?.length ?? 0;
  let paren = 0;
  let bracket = 0;
  while (scanLine <= maskedLines.length) {
    const line = maskedLines[scanLine - 1]!;
    for (let col = scanCol; col < line.length; col++) {
      const ch = line[col]!;
      if (ch === "(") paren += 1;
      else if (ch === ")") paren = Math.max(0, paren - 1);
      else if (ch === "[") bracket += 1;
      else if (ch === "]") bracket = Math.max(0, bracket - 1);
      if (paren === 0 && bracket === 0) {
        if (ch === "{") {
          const closeBrace = bracePairs.get(`${scanLine}:${col}`);
          return {
            headerEndLine: scanLine,
            headerEndCol: col,
            endLine: closeBrace?.line ?? scanLine,
          };
        }
        if (ch === "=") {
          const prev = line[col - 1] ?? "";
          const next = line[col + 1] ?? "";
          if (
            !["=", "!", "<", ">", "+", "-", "*", "/", "%", "&", "|", "^", "?"].includes(prev) &&
            next !== "=" &&
            next !== ">"
          ) {
            const exprStart: Position = { line: scanLine, col: col + 1 };
            return {
              headerEndLine: scanLine,
              headerEndCol: col + 1,
              endLine: scanExpressionEnd(maskedLines, exprStart),
            };
          }
        }
      }
    }
    lastLine = scanLine;
    lastCol = line.length;
    const nextIndex = scanLine;
    if (nextIndex >= maskedLines.length) break;
    const next = maskedLines[nextIndex]!;
    const nextTrim = next.trim();
    if (!nextTrim) break;
    if (
      /^(?:@|fun\b|class\b|interface\b|object\b|enum\b|typealias\b|val\b|var\b|companion\b|override\b|private\b|public\b|internal\b|protected\b|suspend\b|final\b|open\b|abstract\b|sealed\b|data\b|const\b|lateinit\b|\})/.test(
        nextTrim
      )
    ) {
      break;
    }
    const continues =
      paren > 0 ||
      bracket > 0 ||
      nextTrim.startsWith("{") ||
      nextTrim.startsWith("=") ||
      nextTrim.startsWith(":") ||
      nextTrim.startsWith("->") ||
      nextTrim.startsWith("where") ||
      nextTrim.startsWith(".") ||
      nextTrim.startsWith("?.") ||
      nextTrim.startsWith("?:") ||
      nextTrim.startsWith("&&") ||
      nextTrim.startsWith("||") ||
      lineIndent(next) > declIndent;
    if (!continues) break;
    scanLine = nextIndex + 1;
    scanCol = 0;
  }
  return { headerEndLine: lastLine, headerEndCol: lastCol, endLine: lastLine };
}

function scanTypeBody(
  maskedLines: string[],
  startLine: number,
  afterCol: number,
  declIndent: number
): { open: Position | null; lastLine: number; lastCol: number } {
  let paren = 0;
  let bracket = 0;
  let lastLine = startLine;
  let lastCol = maskedLines[startLine - 1]?.length ?? 0;
  for (let lineIndex = startLine - 1; lineIndex < maskedLines.length; lineIndex++) {
    const line = maskedLines[lineIndex]!;
    const start = lineIndex === startLine - 1 ? afterCol : 0;
    for (let col = start; col < line.length; col++) {
      const ch = line[col];
      if (ch === "(") paren += 1;
      else if (ch === ")") paren = Math.max(0, paren - 1);
      else if (ch === "[") bracket += 1;
      else if (ch === "]") bracket = Math.max(0, bracket - 1);
      else if (ch === "{" && paren === 0 && bracket === 0) {
        return { open: { line: lineIndex + 1, col }, lastLine: lineIndex + 1, lastCol: col };
      }
    }
    lastLine = lineIndex + 1;
    lastCol = line.length;
    if (paren > 0 || bracket > 0) continue;
    const next = maskedLines[lineIndex + 1];
    if (!next) break;
    const nextTrim = next.trim();
    if (!nextTrim) break;
    if (
      /^(?:@|func\b|fun\b|struct\b|class\b|enum\b|protocol\b|actor\b|extension\b|typealias\b|interface\b|object\b|var\b|val\b|let\b|private\b|public\b|internal\b|protected\b|override\b|suspend\b|final\b|open\b|abstract\b|data\b|sealed\b|companion\b|\})/.test(
        nextTrim
      )
    ) {
      break;
    }
    if (
      nextTrim.startsWith("{") ||
      nextTrim.startsWith(":") ||
      nextTrim.startsWith("where") ||
      lineIndent(next) > declIndent
    ) {
      continue;
    }
    break;
  }
  return { open: null, lastLine, lastCol };
}

function compactSignature(rawLines: string[], startLine: number, endLine: number): string {
  const parts: string[] = [];
  for (let index = startLine - 1; index < endLine && index < rawLines.length; index++) {
    const text = rawLines[index]?.trim();
    if (text) parts.push(text);
  }
  return parts.join(" ").replace(/\s+/g, " ").slice(0, MAX_SIGNATURE);
}

function indentationEndLine(maskedLines: string[], startLine: number, indent: number): number {
  let last = startLine;
  for (let index = startLine; index < maskedLines.length; index++) {
    const line = maskedLines[index]!;
    if (!line.trim()) continue;
    if (lineIndent(line) <= indent) break;
    last = index + 1;
  }
  return last;
}

function findLanguageBrace(
  maskedLines: string[],
  lineIndex: number,
  searchFrom: number
): Position | null {
  const line = maskedLines[lineIndex]!;
  const sameLine = line.indexOf("{", searchFrom);
  if (sameLine !== -1) return { line: lineIndex + 1, col: sameLine };
  for (let index = lineIndex + 1; index < Math.min(maskedLines.length, lineIndex + 4); index++) {
    const next = maskedLines[index]!;
    const trimmed = next.trim();
    if (!trimmed) return null;
    if (trimmed.startsWith("{")) return { line: index + 1, col: next.indexOf("{") };
    if (
      /^(?:public|private|protected|static|final|abstract|async|override|export|class|struct|enum|interface|def|func|fn)\b/.test(
        trimmed
      )
    ) {
      return null;
    }
    const brace = next.indexOf("{");
    if (brace !== -1) return { line: index + 1, col: brace };
    if (
      !trimmed.endsWith(",") &&
      !trimmed.endsWith("->") &&
      !/^(?:throws|extends|implements|where|:)/.test(trimmed) &&
      !line.trimEnd().endsWith(")")
    ) {
      return null;
    }
  }
  return null;
}

function scanStructuredLanguage(
  language: "swift" | "kotlin",
  maskedLines: string[],
  rawLines: string[],
  bracePairs: Map<string, Position>
): DraftSymbol[] {
  const drafts: DraftSymbol[] = [];
  for (let lineIndex = 0; lineIndex < maskedLines.length; lineIndex++) {
    if (drafts.length >= MAX_SYMBOLS_PER_FILE) break;
    const line = maskedLines[lineIndex]!;
    if (!line.trim()) continue;
    const decl = language === "swift" ? decodeSwiftLine(line) : decodeKotlinLine(line);
    if (!decl) continue;
    const startLine = lineIndex + 1;
    const startCol = lineIndent(line);
    const firstRaw = rawLines[lineIndex]?.trim() ?? "";
    const isExported = !firstRaw.startsWith("_") && !/\b(?:private|fileprivate)\b/.test(firstRaw);
    if (decl.isFunction) {
      const open = findOpenParen(maskedLines, lineIndex, decl.afterCol);
      if (!open) continue;
      const close = findClosingParen(maskedLines, open.line, open.col);
      if (!close) continue;
      const tail =
        language === "swift"
          ? scanSwiftFunctionTail(maskedLines, close, startCol, bracePairs)
          : scanKotlinFunctionTail(maskedLines, close, startCol, bracePairs);
      drafts.push({
        name: decl.name,
        kind: decl.kind,
        startLine,
        endLine: Math.max(startLine, tail.endLine),
        startCol,
        signature: compactSignature(rawLines, startLine, tail.headerEndLine),
        doc: collectDoc(rawLines, startLine),
        isExported,
        parentName: null,
        headerEndLine: tail.headerEndLine,
        headerEndCol: tail.headerEndCol,
        container: false,
        emit: decl.emit,
      });
      continue;
    }
    let headerEndLine = startLine;
    let headerEndCol = line.length;
    let endLine = startLine;
    if (decl.keyword !== "typealias") {
      const body = scanTypeBody(maskedLines, startLine, decl.afterCol, startCol);
      if (body.open) {
        headerEndLine = body.open.line;
        headerEndCol = body.open.col;
        endLine = bracePairs.get(`${body.open.line}:${body.open.col}`)?.line ?? body.open.line;
      } else {
        headerEndLine = body.lastLine;
        headerEndCol = body.lastCol;
        endLine = body.lastLine;
      }
    }
    drafts.push({
      name: decl.name,
      kind: decl.kind,
      startLine,
      endLine: Math.max(startLine, endLine),
      startCol,
      signature: compactSignature(rawLines, startLine, headerEndLine),
      doc: collectDoc(rawLines, startLine),
      isExported,
      parentName: null,
      headerEndLine,
      headerEndCol,
      container: decl.container,
      emit: decl.emit,
    });
  }
  return drafts;
}

function scanPatternLanguage(
  language: string,
  maskedLines: string[],
  rawLines: string[],
  bracePairs: Map<string, Position>
): DraftSymbol[] {
  const patterns = patternsFor(language);
  const drafts: DraftSymbol[] = [];
  for (let lineIndex = 0; lineIndex < maskedLines.length; lineIndex++) {
    if (drafts.length >= MAX_SYMBOLS_PER_FILE) break;
    const line = maskedLines[lineIndex]!;
    if (!line.trim()) continue;
    for (const pattern of patterns) {
      const match = line.match(pattern.regex);
      if (!match) continue;
      const name = match[pattern.nameGroup];
      if (!name || CALL_KEYWORDS.has(name)) continue;
      const startLine = lineIndex + 1;
      const startCol = lineIndent(line);
      const matchStart = match.index ?? 0;
      let headerEndLine = startLine;
      let headerEndCol = line.length;
      let endLine = startLine;
      if (BRACE_LANGUAGES.has(language)) {
        const brace = findLanguageBrace(maskedLines, lineIndex, matchStart);
        if (brace) {
          headerEndLine = brace.line;
          headerEndCol = brace.col;
          endLine = bracePairs.get(`${brace.line}:${brace.col}`)?.line ?? brace.line;
        }
      } else {
        endLine = indentationEndLine(maskedLines, startLine, startCol);
      }
      const firstRaw = rawLines[lineIndex]?.trim() ?? "";
      const container =
        pattern.kind === "class" ||
        pattern.kind === "struct" ||
        pattern.kind === "interface" ||
        pattern.kind === "module" ||
        pattern.kind === "trait";
      drafts.push({
        name,
        kind: pattern.kind,
        startLine,
        endLine: Math.max(startLine, endLine),
        startCol,
        signature: firstRaw.slice(0, MAX_SIGNATURE),
        doc: collectDoc(rawLines, startLine),
        isExported: pattern.exported ?? (!firstRaw.startsWith("_") && !/\bprivate\b/.test(firstRaw)),
        parentName: null,
        headerEndLine,
        headerEndCol,
        container,
        emit: true,
      });
      break;
    }
  }
  return drafts;
}

interface VariableTypeDeclaration {
  type: string;
  scopeStart: number;
  scopeEnd: number;
  declLine: number;
  forwardAllowed: boolean;
}

function collectVariableTypes(
  language: string,
  maskedLines: string[],
  enclosingAt: (lineNumber: number) => DraftSymbol | null
): Map<string, VariableTypeDeclaration[]> {
  const declarations = new Map<string, VariableTypeDeclaration[]>();
  if (language !== "swift" && language !== "kotlin") {
    return declarations;
  }
  const add = (
    name: string | undefined,
    rawType: string | undefined,
    lineNumber: number
  ): void => {
    if (!name || !rawType) return;
    if (["self", "Self", "this", "super"].includes(name)) return;
    const base = rawType.replace(/<.*$/, "").split(".").pop()?.replace(/\?+$/, "") ?? "";
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(base)) return;
    const container = enclosingAt(lineNumber);
    const entry: VariableTypeDeclaration = {
      type: base,
      scopeStart: container?.startLine ?? 1,
      scopeEnd: container?.endLine ?? maskedLines.length,
      declLine: lineNumber,
      forwardAllowed:
        container !== null && container.kind !== "method" && container.kind !== "function",
    };
    const list = declarations.get(name) ?? [];
    list.push(entry);
    declarations.set(name, list);
  };
  const declaration = language === "swift" ? /\b(?:let|var)\s+/ : /\b(?:val|var)\s+/;
  const assignPattern = new RegExp(
    `${declaration.source}([A-Za-z_]\\w*)\\s*=\\s*([A-Z][A-Za-z0-9_]*)\\s*(?:<[^>]*>)?\\s*\\(`,
    "g"
  );
  const colonPattern = new RegExp(
    `${declaration.source}([A-Za-z_]\\w*)\\s*:\\s*([A-Za-z_][\\w.]*)`,
    "g"
  );
  const parameterPattern = /\b([a-z_]\w*)\s*:\s*([A-Z][A-Za-z0-9_]*)/g;
  for (let lineIndex = 0; lineIndex < maskedLines.length; lineIndex++) {
    const line = maskedLines[lineIndex]!;
    const lineNumber = lineIndex + 1;
    for (const match of line.matchAll(assignPattern)) add(match[1], match[2], lineNumber);
    for (const match of line.matchAll(colonPattern)) add(match[1], match[2], lineNumber);
    for (const match of line.matchAll(parameterPattern)) add(match[1], match[2], lineNumber);
  }
  return declarations;
}

function resolveScopedReceiverType(
  declarations: Map<string, VariableTypeDeclaration[]>,
  name: string,
  lineNumber: number
): string | null {
  const entries = declarations.get(name);
  if (!entries || entries.length === 0) return null;
  const applicable = entries.filter(
    (entry) =>
      entry.scopeStart <= lineNumber &&
      lineNumber <= entry.scopeEnd &&
      (entry.forwardAllowed || entry.declLine <= lineNumber)
  );
  if (applicable.length === 0) return null;
  applicable.sort(
    (a, b) =>
      b.scopeStart - a.scopeStart ||
      a.scopeEnd - a.scopeStart - (b.scopeEnd - b.scopeStart) ||
      b.declLine - a.declLine
  );
  const scopeStart = applicable[0]!.scopeStart;
  const scopeEnd = applicable[0]!.scopeEnd;
  const sameScope = applicable.filter(
    (entry) => entry.scopeStart === scopeStart && entry.scopeEnd === scopeEnd
  );
  const latestDecl = Math.max(...sameScope.map((entry) => entry.declLine));
  const types = new Set(
    sameScope
      .filter((entry) => entry.declLine === latestDecl)
      .map((entry) => entry.type)
  );
  return types.size === 1 ? [...types][0]! : null;
}

export function extractHeuristic(filePath: string, sourceText: string): ExtractedFile {
  const language = detectLanguage(filePath) ?? "unknown";
  const rawLines = sourceText.split(/\r?\n/);
  const maskedSource = maskSource(sourceText, language);
  const maskedLines = maskedSource.split(/\r?\n/);
  const bracePairs = computeBracePairs(maskedLines);
  const drafts =
    language === "swift" || language === "kotlin"
      ? scanStructuredLanguage(language, maskedLines, rawLines, bracePairs)
      : scanPatternLanguage(language, maskedLines, rawLines, bracePairs);

  const containers = drafts.filter((draft) => draft.container);
  for (const draft of drafts) {
    if (draft.kind !== "method") continue;
    let best: DraftSymbol | null = null;
    for (const container of containers) {
      if (container === draft) continue;
      const startsBefore =
        container.startLine < draft.startLine ||
        (container.startLine === draft.startLine && container.startCol < draft.startCol);
      if (!startsBefore || container.endLine < draft.endLine) continue;
      if (
        !best ||
        container.startLine > best.startLine ||
        (container.startLine === best.startLine && container.startCol > best.startCol) ||
        (container.startLine === best.startLine &&
          container.startCol === best.startCol &&
          container.endLine < best.endLine)
      ) {
        best = container;
      }
    }
    draft.parentName = best?.name ?? null;
  }

  const symbols: ExtractedSymbol[] = [];
  const edges: ExtractedEdge[] = [];
  const { qualify } = makeBuilder(filePath);
  const emitted = drafts
    .filter((draft) => draft.emit)
    .sort((a, b) => a.startLine - b.startLine || a.startCol - b.startCol);
  for (const draft of emitted) {
    if (symbols.length >= MAX_SYMBOLS_PER_FILE) break;
    const symbol: ExtractedSymbol = {
      name: draft.name,
      kind: draft.kind,
      startLine: draft.startLine,
      endLine: draft.endLine,
      startCol: draft.startCol,
      signature: draft.signature,
      doc: draft.doc,
      isExported: draft.isExported,
      parentName: draft.parentName,
    };
    symbol.qualified = qualify(symbol);
    draft.qualified = symbol.qualified;
    symbols.push(symbol);
    edges.push({
      src: filePath,
      kind: "contains",
      target: symbol.qualified,
      targetFile: filePath,
      line: draft.startLine,
      confidence: "heuristic",
    });
  }

  const callChars = maskedLines.map((line) => line.split(""));
  for (const draft of drafts) {
    for (let line = draft.startLine; line <= draft.headerEndLine; line++) {
      const row = callChars[line - 1];
      if (!row) continue;
      const from = line === draft.startLine ? draft.startCol : 0;
      const to =
        line === draft.headerEndLine
          ? Math.min(draft.headerEndCol, row.length)
          : row.length;
      for (let col = from; col < to; col++) row[col] = " ";
    }
  }
  const callLines = callChars.map((row) => row.join(""));

  function enclosingAt(lineNumber: number): DraftSymbol | null {
    let best: DraftSymbol | null = null;
    for (const draft of emitted) {
      if (draft.startLine > lineNumber || lineNumber > draft.endLine) continue;
      if (
        !best ||
        draft.startLine > best.startLine ||
        (draft.startLine === best.startLine && draft.startCol > best.startCol) ||
        (draft.startLine === best.startLine &&
          draft.startCol === best.startCol &&
          draft.endLine < best.endLine)
      ) {
        best = draft;
      }
    }
    return best;
  }

  const variableTypes = collectVariableTypes(language, maskedLines, enclosingAt);

  for (let lineIndex = 0; lineIndex < rawLines.length; lineIndex++) {
    if (edges.length >= MAX_EDGES_PER_FILE) break;
    const lineNumber = lineIndex + 1;
    const rawLine = rawLines[lineIndex]!;
    const maskedLine = maskedLines[lineIndex] ?? "";
    if (maskedLine.trim().length > 0) {
      for (const pattern of IMPORT_PATTERNS) {
        const match = rawLine.match(pattern);
        if (!match) continue;
        edges.push({
          src: filePath,
          kind: "imports",
          target: match[1]!,
          targetFile: resolveHeuristicImport(filePath, language, rawLine, match[1]!),
          line: lineNumber,
          confidence: "heuristic",
        });
        break;
      }
    }
    const callLine = callLines[lineIndex] ?? "";
    if (!callLine.trim()) continue;
    for (const match of callLine.matchAll(CALL_REGEX)) {
      if (edges.length >= MAX_EDGES_PER_FILE) break;
      const name = match[1]!;
      if (CALL_KEYWORDS.has(name)) continue;
      const matchIndex = match.index ?? 0;
      const before = callLine.slice(0, matchIndex);
      const trimmedBefore = before.trimEnd();
      if (trimmedBefore.endsWith("@")) continue;
      if (
        /(?:^|\W)(?:func|fun|def|fn|function)\s*(?:<[^>]*>\s*)?(?:[\w<>,.?\[\]]+\s*\.\s*)?$/.test(
          trimmedBefore.trimStart()
        )
      ) {
        continue;
      }
      let receiver: string | null = null;
      const operatorMatch = trimmedBefore.match(/(\?\.|::|->|\.)$/);
      if (operatorMatch) {
        const operator = operatorMatch[1]!;
        let head = trimmedBefore.slice(0, trimmedBefore.length - operator.length).trimEnd();
        head = head.replace(/[!?]+$/, "");
        const idMatch = head.match(/([A-Za-z_][A-Za-z0-9_]*)$/);
        receiver = idMatch ? idMatch[1]! : "?";
      }
      if (receiver && receiver !== "?" && !["self", "Self", "this", "super"].includes(receiver)) {
        const known = resolveScopedReceiverType(variableTypes, receiver, lineNumber);
        if (known) receiver = known;
      }
      const container = enclosingAt(lineNumber);
      edges.push({
        src: container?.qualified ?? filePath,
        kind: "calls",
        target: name,
        ...(receiver !== null ? { receiver } : {}),
        line: lineNumber,
        confidence: "heuristic",
      });
    }
  }

  return {
    path: normalizePath(filePath),
    language,
    symbols: symbols.slice(0, MAX_SYMBOLS_PER_FILE),
    edges: edges.slice(0, MAX_EDGES_PER_FILE),
  };
}
