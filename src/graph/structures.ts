/**
 * Tier C structural extraction for configuration languages.
 *
 * Terraform/HCL, YAML (GitHub Actions, Kubernetes, Docker Compose and generic),
 * Dockerfiles and Makefiles have no tree-sitter grammar in the optional pack.
 * These parsers are line- and indentation-based and dependency-free: they recover
 * declarations and the relations the formats make explicit (`source`, `needs`,
 * `depends_on`, `--from`) while every edge stays labelled `heuristic`.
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

interface SymbolDraft {
  name: string;
  kind: CodeSymbolKind;
  startLine: number;
  endLine: number;
  startCol?: number;
  signature?: string | null;
  doc?: string | null;
  parentName?: string | null;
}

function symbolFromDraft(
  draft: SymbolDraft,
  options: { isExported?: boolean } = {}
): ExtractedSymbol {
  return {
    name: draft.name,
    kind: draft.kind,
    startLine: draft.startLine,
    endLine: Math.max(draft.endLine, draft.startLine),
    startCol: draft.startCol,
    signature: draft.signature ?? null,
    doc: draft.doc ?? null,
    isExported: options.isExported ?? true,
    parentName: draft.parentName ?? null,
  };
}

// ---------------------------------------------------------------------------
// YAML — classification and a tolerant indentation parser
// ---------------------------------------------------------------------------

export type YamlStructure =
  | "github-actions"
  | "kubernetes"
  | "docker-compose"
  | "yaml";

interface YamlEntry {
  path: string[];
  key: string;
  value: string;
  raw: string;
  line: number;
  indent: number;
}

export interface YamlDocument {
  entries: YamlEntry[];
  startLine: number;
  endLine: number;
}

const YAML_KEY_LINE =
  /^((?:"(?:[^"\\]|\\.)*")|(?:'(?:[^']|'')*')|(?:[^:#][^:]*?))\s*:((?:\s+.*)?)$/;

function stripYamlComment(line: string): string {
  let quote: '"' | "'" | null = null;
  let escaped = false;
  for (let index = 0; index < line.length; index++) {
    const char = line[index];
    if (quote) {
      if (quote === '"' && escaped) {
        escaped = false;
        continue;
      }
      if (quote === '"' && char === "\\") {
        escaped = true;
        continue;
      }
      if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === "#" && (index === 0 || /\s/.test(line[index - 1]))) {
      return line.slice(0, index);
    }
  }
  return line;
}

function unquoteYaml(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

function isBlockScalar(value: string): boolean {
  return /^[|>][+-]?\d*$/.test(value.trim());
}

/** Splits a document on `---` markers and records one-based span lines. */
export function parseYamlDocuments(sourceText: string): YamlDocument[] {
  const lines = sourceText.split(/\r?\n/);
  const documents: YamlDocument[] = [];
  let entries: YamlEntry[] = [];
  let documentStart = 1;
  let stack: Array<{ indent: number; key: string }> = [];
  let blockScalarIndent: number | null = null;
  const sequenceCounters = new Map<string, number>();

  const finish = (endLine: number): void => {
    documents.push({ entries, startLine: documentStart, endLine });
    entries = [];
    stack = [];
    blockScalarIndent = null;
    sequenceCounters.clear();
  };

  for (let index = 0; index < lines.length; index++) {
    const lineNumber = index + 1;
    const raw = lines[index];
    const withoutComment = stripYamlComment(raw);
    const rightTrimmed = withoutComment.replace(/\s+$/, "");
    const trimmed = rightTrimmed.trim();

    if (blockScalarIndent !== null) {
      if (trimmed.length === 0) continue;
      const indent = rightTrimmed.length - rightTrimmed.trimStart().length;
      if (indent > blockScalarIndent) continue;
      blockScalarIndent = null;
    }

    if (trimmed.length === 0) continue;
    if (trimmed === "---") {
      finish(lineNumber - 1);
      documentStart = lineNumber + 1;
      continue;
    }
    if (trimmed === "...") {
      finish(lineNumber - 1);
      documentStart = lineNumber + 1;
      continue;
    }
    if (trimmed.startsWith("%")) continue;

    const indent = rightTrimmed.length - rightTrimmed.trimStart().length;

    if (trimmed === "-" || trimmed.startsWith("- ")) {
      while (stack.length > 0 && stack[stack.length - 1].indent >= indent) {
        stack.pop();
      }
      const parentPath = stack.map((frame) => frame.key);
      const counterKey = `${parentPath.join("\u0000")}|${indent}`;
      const sequenceIndex = sequenceCounters.get(counterKey) ?? 0;
      sequenceCounters.set(counterKey, sequenceIndex + 1);
      const itemKey = `[${sequenceIndex}]`;
      const itemPath = [...parentPath, itemKey];
      const inline = trimmed === "-" ? "" : trimmed.slice(2).trim();
      entries.push({
        path: itemPath,
        key: itemKey,
        value: inline,
        raw: trimmed,
        line: lineNumber,
        indent,
      });
      stack.push({ indent, key: itemKey });
      const inlineMatch = inline.match(YAML_KEY_LINE);
      if (inlineMatch) {
        const key = unquoteYaml(inlineMatch[1].trim());
        const value = (inlineMatch[2] ?? "").trim();
        entries.push({
          path: [...itemPath, key],
          key,
          value,
          raw: inline,
          line: lineNumber,
          indent: indent + 2,
        });
        stack.push({ indent: indent + 2, key });
        if (isBlockScalar(value)) blockScalarIndent = indent + 2;
      }
      continue;
    }

    const match = rightTrimmed.match(YAML_KEY_LINE);
    if (!match) continue;
    while (stack.length > 0 && stack[stack.length - 1].indent >= indent) {
      stack.pop();
    }
    const key = unquoteYaml(match[1].trim());
    const value = (match[2] ?? "").trim();
    entries.push({
      path: [...stack.map((frame) => frame.key), key],
      key,
      value,
      raw: trimmed,
      line: lineNumber,
      indent,
    });
    stack.push({ indent, key });
    if (isBlockScalar(value)) blockScalarIndent = indent;
  }

  finish(lines.length);
  return documents;
}

function hasPathPrefix(candidate: string[], prefix: string[]): boolean {
  if (candidate.length < prefix.length) return false;
  for (let index = 0; index < prefix.length; index++) {
    if (candidate[index] !== prefix[index]) return false;
  }
  return true;
}

function entriesAt(entries: YamlEntry[], target: string[]): YamlEntry[] {
  return entries.filter(
    (entry) =>
      entry.path.length === target.length && hasPathPrefix(entry.path, target)
  );
}

function entryAt(entries: YamlEntry[], target: string[]): YamlEntry | null {
  const matches = entriesAt(entries, target);
  return matches.length > 0 ? matches[matches.length - 1] : null;
}

function childEntries(entries: YamlEntry[], parent: string[]): YamlEntry[] {
  return entries.filter((entry) => {
    if (entry.path.length !== parent.length + 1) return false;
    for (let index = 0; index < parent.length; index++) {
      if (entry.path[index] !== parent[index]) return false;
    }
    return true;
  });
}

function blockEnd(entries: YamlEntry[], entry: YamlEntry, maxLine: number): number {
  let end = maxLine;
  for (const other of entries) {
    if (other.line <= entry.line) continue;
    if (other.indent <= entry.indent) {
      end = other.line - 1;
      break;
    }
  }
  return Math.max(entry.line, end);
}

function inlineSequence(value: string): string[] {
  const trimmed = value.trim();
  if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) return [];
  return trimmed
    .slice(1, -1)
    .split(",")
    .map((part) => unquoteYaml(part))
    .filter(Boolean);
}

function inlineMappingKeys(value: string): string[] {
  const trimmed = value.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return [];
  return trimmed
    .slice(1, -1)
    .split(",")
    .map((pair) => unquoteYaml(pair.split(":")[0] ?? ""))
    .filter(Boolean);
}

/** Scalar, inline-list and block-list values under a mapping entry. */
function listValues(
  entries: YamlEntry[],
  parentPath: string[]
): Array<{ value: string; line: number }> {
  const parent = entryAt(entries, parentPath);
  if (!parent) return [];
  const result: Array<{ value: string; line: number }> = [];
  const inline = inlineSequence(parent.value);
  if (inline.length > 0) {
    for (const value of inline) result.push({ value, line: parent.line });
    return result;
  }
  for (const key of inlineMappingKeys(parent.value)) {
    result.push({ value: key, line: parent.line });
  }
  if (
    parent.value.length > 0 &&
    inline.length === 0 &&
    !parent.value.startsWith("{") &&
    !isBlockScalar(parent.value)
  ) {
    result.push({ value: unquoteYaml(parent.value), line: parent.line });
  }
  for (const child of childEntries(entries, parentPath)) {
    if (child.key.startsWith("[") && child.value.length > 0) {
      const value = unquoteYaml(child.value);
      if (!value.includes(": ")) result.push({ value, line: child.line });
      continue;
    }
    if (!child.key.startsWith("[")) {
      // Mapping form: depends_on.db: { condition: ... }.
      result.push({ value: child.key, line: child.line });
    }
  }
  return result;
}

function topLevelKeys(entries: YamlEntry[]): Set<string> {
  const keys = new Set<string>();
  for (const entry of entries) {
    if (entry.path.length === 1) keys.add(entry.key);
  }
  return keys;
}

function documentStructure(doc: YamlDocument): YamlStructure {
  const keys = topLevelKeys(doc.entries);
  if (keys.has("on") && keys.has("jobs")) return "github-actions";
  if (keys.has("apiVersion") && keys.has("kind")) return "kubernetes";
  if (keys.has("services")) return "docker-compose";
  return "yaml";
}

function structureOf(documents: YamlDocument[]): YamlStructure {
  for (const document of documents) {
    const structure = documentStructure(document);
    if (structure !== "yaml") return structure;
  }
  return "yaml";
}

export function classifyYaml(sourceText: string): YamlStructure {
  return structureOf(parseYamlDocuments(sourceText));
}

function resolveActionTarget(filePath: string, specifier: string): string | null {
  if (!specifier.startsWith("./") && !specifier.startsWith("../")) return null;
  const marker = ".github/workflows/";
  const markerIndex = filePath.indexOf(marker);
  const base = markerIndex >= 0 ? filePath.slice(0, markerIndex) : path.posix.dirname(filePath);
  return normalizePath(path.posix.join(base, specifier));
}

function yamlCommon(
  normalizedPath: string,
  symbol: ExtractedSymbol,
  symbols: ExtractedSymbol[],
  edges: ExtractedEdge[]
): void {
  symbols.push(symbol);
  edges.push({
    src: normalizedPath,
    kind: "contains",
    target: symbol.qualified!,
    targetFile: normalizedPath,
    line: symbol.startLine,
    confidence: "heuristic",
  });
}

function makeYamlSymbol(
  filePath: string,
  rawLines: string[],
  qualify: (symbol: ExtractedSymbol) => string,
  draft: SymbolDraft
): ExtractedSymbol {
  const symbol = symbolFromDraft(draft);
  symbol.doc = collectDoc(rawLines, draft.startLine);
  symbol.qualified = qualify(symbol);
  return symbol;
}

/** Parses YAML, classifies it and extracts the structure that format declares. */
export function extractYaml(filePath: string, sourceText: string): ExtractedFile {
  const normalizedPath = normalizePath(filePath);
  const rawLines = sourceText.split(/\r?\n/);
  const documents = parseYamlDocuments(sourceText);
  const structure = structureOf(documents);
  const language = structure;
  const symbols: ExtractedSymbol[] = [];
  const edges: ExtractedEdge[] = [];
  const { qualify } = makeBuilder(normalizedPath);
  const add = (draft: SymbolDraft): ExtractedSymbol => {
    const symbol = makeYamlSymbol(normalizedPath, rawLines, qualify, draft);
    yamlCommon(normalizedPath, symbol, symbols, edges);
    return symbol;
  };

  const baseName = path.posix.basename(normalizedPath).replace(/\.(ya?ml)$/i, "");

  if (structure === "github-actions") {
    const allEntries = documents.flatMap((doc) => doc.entries);
    const nameEntry = entryAt(allEntries, ["name"]);
    const workflowName = nameEntry?.value ? unquoteYaml(nameEntry.value) : "";
    add({
      name: workflowName || baseName,
      kind: "workflow",
      startLine: 1,
      endLine: rawLines.length,
      signature: workflowName ? `name: ${workflowName}` : baseName,
    });

    for (const jobEntry of allEntries.filter(
      (entry) => entry.path.length === 2 && entry.path[0] === "jobs"
    )) {
      const jobId = jobEntry.key;
      const jobPath = ["jobs", jobId];
      const job = add({
        name: `job.${jobId}`,
        kind: "job",
        startLine: jobEntry.line,
        endLine: blockEnd(allEntries, jobEntry, rawLines.length),
        startCol: jobEntry.indent,
        signature: jobEntry.raw,
      });

      for (const need of listValues(allEntries, [...jobPath, "needs"])) {
        edges.push({
          src: job.qualified!,
          kind: "references",
          target: `job.${need.value}`,
          line: need.line,
          confidence: "heuristic",
        });
      }

      const jobUses = entryAt(allEntries, [...jobPath, "uses"]);
      if (jobUses?.value) {
        const specifier = unquoteYaml(jobUses.value);
        edges.push({
          src: job.qualified!,
          kind: "imports",
          target: specifier,
          targetFile: resolveActionTarget(normalizedPath, specifier),
          line: jobUses.line,
          confidence: "heuristic",
        });
      }

      const steps = childEntries(allEntries, [...jobPath, "steps"]).filter(
        (entry) => /^\[\d+\]$/.test(entry.key)
      );
      for (const stepEntry of steps) {
        const stepPath = [...jobPath, "steps", stepEntry.key];
        const uses = entryAt(allEntries, [...stepPath, "uses"]);
        const run = entryAt(allEntries, [...stepPath, "run"]);
        const name = entryAt(allEntries, [...stepPath, "name"]);
        if (!uses && !run) continue;
        const stepNumber = Number(stepEntry.key.slice(1, -1)) + 1;
        const detail = uses?.value
          ? `uses: ${unquoteYaml(uses.value)}`
          : run?.value
            ? `run: ${run.value}`
            : name?.value
              ? `name: ${unquoteYaml(name.value)}`
              : stepEntry.raw;
        const step = add({
          name: `step.${stepNumber}`,
          kind: "step",
          startLine: stepEntry.line,
          endLine: blockEnd(allEntries, stepEntry, rawLines.length),
          startCol: stepEntry.indent,
          signature: detail.slice(0, MAX_SIGNATURE),
          parentName: `job.${jobId}`,
        });
        if (uses?.value) {
          const specifier = unquoteYaml(uses.value);
          edges.push({
            src: step.qualified!,
            kind: "imports",
            target: specifier,
            targetFile: resolveActionTarget(normalizedPath, specifier),
            line: uses.line,
            confidence: "heuristic",
          });
        }
      }
    }
  } else if (structure === "kubernetes") {
    for (const doc of documents) {
      if (documentStructure(doc) !== "kubernetes") continue;
      const kind = entryAt(doc.entries, ["kind"])?.value ?? "";
      const name = entryAt(doc.entries, ["metadata", "name"])?.value ?? "";
      const namespace = entryAt(doc.entries, ["metadata", "namespace"])?.value ?? "";
      if (!kind || !name) continue;
      const qualifiedName = namespace
        ? `${unquoteYaml(kind)}/${unquoteYaml(namespace)}/${unquoteYaml(name)}`
        : `${unquoteYaml(kind)}/${unquoteYaml(name)}`;
      add({
        name: qualifiedName,
        kind: "resource",
        startLine: doc.startLine,
        endLine: doc.endLine,
        signature: `kind: ${unquoteYaml(kind)}, name: ${unquoteYaml(name)}`,
      });
    }
  } else if (structure === "docker-compose") {
    const allEntries = documents.flatMap((doc) => doc.entries);
    for (const serviceEntry of allEntries.filter(
      (entry) => entry.path.length === 2 && entry.path[0] === "services"
    )) {
      const serviceId = serviceEntry.key;
      const service = add({
        name: `service.${serviceId}`,
        kind: "service",
        startLine: serviceEntry.line,
        endLine: blockEnd(allEntries, serviceEntry, rawLines.length),
        startCol: serviceEntry.indent,
        signature: serviceEntry.raw,
      });
      for (const dependency of listValues(allEntries, [
        "services",
        serviceId,
        "depends_on",
      ])) {
        if (!dependency.value) continue;
        edges.push({
          src: service.qualified!,
          kind: "references",
          target: `service.${dependency.value}`,
          line: dependency.line,
          confidence: "heuristic",
        });
      }
    }
  } else {
    for (const doc of documents) {
      for (const entry of doc.entries) {
        if (entry.path.length !== 1 || entry.key.startsWith("[")) continue;
        add({
          name: entry.key,
          kind: "field",
          startLine: entry.line,
          endLine: entry.line,
          startCol: entry.indent,
          signature: entry.raw,
        });
      }
    }
  }

  return {
    path: normalizedPath,
    language,
    symbols: symbols.slice(0, MAX_SYMBOLS_PER_FILE),
    edges: edges.slice(0, MAX_EDGES_PER_FILE),
  };
}

// ---------------------------------------------------------------------------
// Terraform / HCL
// ---------------------------------------------------------------------------

/**
 * Removes `#`, `//` and block comments while preserving line numbers, and
 * blanks heredoc bodies so their braces cannot change block depth.
 */
function cleanHclLines(sourceText: string): string[] {
  const rawLines = sourceText.split(/\r?\n/);
  const clean: string[] = [];
  let inBlockComment = false;
  let heredoc: string | null = null;

  for (const raw of rawLines) {
    if (heredoc !== null) {
      if (raw.trim() === heredoc) {
        heredoc = null;
      }
      clean.push(" ".repeat(raw.length));
      continue;
    }

    let line = "";
    let index = 0;
    while (index < raw.length) {
      const char = raw[index];
      const next = raw[index + 1];

      if (inBlockComment) {
        if (char === "*" && next === "/") {
          inBlockComment = false;
          line += "  ";
          index += 2;
          continue;
        }
        line += " ";
        index += 1;
        continue;
      }

      if (char === "#" || (char === "/" && next === "/")) {
        line += " ".repeat(raw.length - index);
        index = raw.length;
        break;
      }

      if (char === "/" && next === "*") {
        inBlockComment = true;
        line += "  ";
        index += 2;
        continue;
      }

      if (char === '"') {
        line += char;
        index += 1;
        while (index < raw.length) {
          const inner = raw[index];
          line += inner;
          if (inner === "\\") {
            line += raw[index + 1] ?? "";
            index += 2;
            continue;
          }
          index += 1;
          if (inner === '"') break;
        }
        continue;
      }

      if (char === "<" && next === "<") {
        const match = raw.slice(index).match(/^<<-?\s*"?([A-Za-z_][A-Za-z0-9_-]*)"?/);
        if (match) {
          heredoc = match[1];
          line += raw.slice(index);
          index = raw.length;
          break;
        }
      }

      line += char;
      index += 1;
    }
    clean.push(line);
  }

  return clean;
}

function hclBraceDelta(line: string): number {
  let delta = 0;
  let inString = false;
  let escaped = false;
  for (const char of line) {
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
      continue;
    }
    if (char === "{") delta += 1;
    else if (char === "}") delta -= 1;
  }
  return delta;
}

function maskHclStrings(line: string): string {
  let masked = "";
  let inString = false;
  let escaped = false;
  for (const char of line) {
    if (inString) {
      if (escaped) {
        escaped = false;
        masked += " ";
        continue;
      }
      if (char === "\\") {
        escaped = true;
        masked += " ";
        continue;
      }
      if (char === '"') {
        inString = false;
        masked += char;
        continue;
      }
      masked += " ";
      continue;
    }
    if (char === '"') {
      inString = true;
      masked += char;
      continue;
    }
    masked += char;
  }
  return masked;
}

function hclTemplateBodies(line: string): string[] {
  const bodies: string[] = [];
  for (const match of line.matchAll(/[$%]\{([^}]*)\}/g)) {
    if (match[1]) bodies.push(match[1]);
  }
  return bodies;
}

const HCL_BLOCK = /^\s*(resource|data|variable|output|module|locals)\b(.*)$/;
const HCL_REFERENCE_PREFIXES = new Set([
  "data",
  "var",
  "local",
  "module",
  "each",
  "count",
  "self",
  "path",
  "terraform",
  "provider",
]);

function hclReferencesOnLine(line: string): string[] {
  const targets: string[] = [];
  for (const match of line.matchAll(/\bdata\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)/g)) {
    targets.push(`data.${match[1]}.${match[2]}`);
  }
  for (const match of line.matchAll(/\bvar\.([A-Za-z0-9_-]+)/g)) {
    targets.push(`variable.${match[1]}`);
  }
  for (const match of line.matchAll(/\blocal\.([A-Za-z0-9_-]+)/g)) {
    targets.push(`locals.${match[1]}`);
  }
  for (const match of line.matchAll(/\bmodule\.([A-Za-z0-9_-]+)/g)) {
    targets.push(`module.${match[1]}`);
  }
  // The lookbehind keeps `data.aws_ami.ubuntu` from also yielding `ubuntu.id`
  // when the scan resumes after the first pair.
  for (const match of line.matchAll(
    /(?<![.\w])([a-z][a-z0-9_]*\.[a-z0-9_-]+)\b/g
  )) {
    const parts = match[1].split(".");
    if (HCL_REFERENCE_PREFIXES.has(parts[0])) continue;
    targets.push(match[1]);
  }
  return targets;
}

function resolveHclSource(filePath: string, source: string): string | null {
  if (!source.startsWith("./") && !source.startsWith("../")) return null;
  return normalizePath(path.posix.join(path.posix.dirname(filePath), source));
}

/** Splits an inline object body into attributes at brace depth zero. */
function hclTopLevelAttributes(body: string): string[] {
  const attributes: string[] = [];
  let depth = 0;
  let quote = false;
  let escaped = false;
  let start = 0;
  for (let index = 0; index < body.length; index++) {
    const char = body[index];
    if (quote) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') quote = false;
      continue;
    }
    if (char === '"') {
      quote = true;
      continue;
    }
    if (char === "{" || char === "[" || char === "(") depth += 1;
    else if (char === "}" || char === "]" || char === ")") depth = Math.max(0, depth - 1);
    else if ((char === "," || char === ";") && depth === 0) {
      attributes.push(body.slice(start, index));
      start = index + 1;
    }
  }
  attributes.push(body.slice(start));
  return attributes.filter((attribute) => attribute.trim().length > 0);
}

/** Extracts Terraform blocks, tfvars attributes and their references. */
export function extractHcl(filePath: string, sourceText: string): ExtractedFile {
  const normalizedPath = normalizePath(filePath);
  const language = detectLanguage(filePath) === "hcl" ? "hcl" : "terraform";
  const rawLines = sourceText.split(/\r?\n/);
  const clean = cleanHclLines(sourceText);
  const depthAfter: number[] = [];
  let depth = 0;
  for (const line of clean) {
    depth = Math.max(0, depth + hclBraceDelta(line));
    depthAfter.push(depth);
  }
  const symbols: ExtractedSymbol[] = [];
  const edges: ExtractedEdge[] = [];
  const { qualify } = makeBuilder(normalizedPath);
  const referenced = new Set<string>();

  const add = (
    draft: SymbolDraft,
    scanStart: number,
    scanEnd: number
  ): ExtractedSymbol => {
    const symbol = symbolFromDraft(draft);
    symbol.doc = collectDoc(rawLines, draft.startLine);
    symbol.qualified = qualify(symbol);
    symbols.push(symbol);
    edges.push({
      src: normalizedPath,
      kind: "contains",
      target: symbol.qualified,
      targetFile: normalizedPath,
      line: symbol.startLine,
      confidence: "heuristic",
    });

    const startIndex = Math.max(0, Math.min(scanStart, rawLines.length - 1));
    const endIndex = Math.max(startIndex, Math.min(scanEnd, rawLines.length - 1));
    for (let index = startIndex; index <= endIndex; index++) {
      const sourceMatch = clean[index].match(/\bsource\s*=\s*"([^"]*)"/);
      if (sourceMatch && draft.kind === "module") {
        edges.push({
          src: symbol.qualified,
          kind: "imports",
          target: sourceMatch[1],
          targetFile: resolveHclSource(normalizedPath, sourceMatch[1]),
          line: index + 1,
          confidence: "heuristic",
        });
      }
      const texts = [maskHclStrings(clean[index]), ...hclTemplateBodies(clean[index])];
      for (const text of texts) {
        for (const target of hclReferencesOnLine(text)) {
          if (target === symbol.name) continue;
          const key = `${symbol.qualified}\u0000${target}`;
          if (referenced.has(key)) continue;
          referenced.add(key);
          edges.push({
            src: symbol.qualified,
            kind: "references",
            target,
            line: index + 1,
            confidence: "heuristic",
          });
        }
      }
    }
    return symbol;
  };

  for (let index = 0; index < clean.length; index++) {
    const depthBefore = index === 0 ? 0 : depthAfter[index - 1];
    const match = clean[index].match(HCL_BLOCK);
    if (!match) continue;
    if (depthBefore !== 0) continue;
    if (!match[2].includes("{")) continue;

    const blockType = match[1];
    const labels: string[] = [];
    for (const label of match[2].matchAll(/"((?:[^"\\]|\\.)*)"/g)) {
      labels.push(label[1]);
    }
    const startLine = index + 1;
    let endIndex = index;
    if (depthAfter[index] > depthBefore) {
      let cursor = index + 1;
      while (cursor < clean.length && depthAfter[cursor] >= depthAfter[index]) {
        cursor += 1;
      }
      endIndex = Math.min(cursor, clean.length - 1);
    }

    const baseDraft = {
      startLine,
      endLine: endIndex + 1,
      startCol: clean[index].length - clean[index].trimStart().length,
      signature: clean[index].trim().slice(0, MAX_SIGNATURE),
    };

    if (blockType === "resource" && labels.length >= 2) {
      add(
        { ...baseDraft, name: `${labels[0]}.${labels[1]}`, kind: "resource" },
        index,
        endIndex
      );
    } else if (blockType === "data" && labels.length >= 2) {
      add(
        { ...baseDraft, name: `data.${labels[0]}.${labels[1]}`, kind: "data" },
        index,
        endIndex
      );
    } else if (blockType === "variable" && labels.length >= 1) {
      add(
        { ...baseDraft, name: `variable.${labels[0]}`, kind: "variable" },
        index,
        endIndex
      );
    } else if (blockType === "output" && labels.length >= 1) {
      add(
        { ...baseDraft, name: `output.${labels[0]}`, kind: "output" },
        index,
        endIndex
      );
    } else if (blockType === "module" && labels.length >= 1) {
      add(
        { ...baseDraft, name: `module.${labels[0]}`, kind: "module" },
        index,
        endIndex
      );
    } else if (blockType === "locals") {
      const locals: Array<{ name: string; line: number; signature: string }> = [];
      if (endIndex === index) {
        const body = clean[index]
          .slice(clean[index].indexOf("{") + 1, clean[index].lastIndexOf("}"))
          .trim();
        for (const attribute of hclTopLevelAttributes(body)) {
          const local = attribute.match(/^\s*([A-Za-z_][A-Za-z0-9_-]*)\s*=/);
          if (!local) continue;
          locals.push({
            name: local[1],
            line: startLine,
            signature: attribute.trim(),
          });
        }
      } else {
        for (let cursor = index + 1; cursor < endIndex; cursor++) {
          const before = depthAfter[cursor - 1];
          if (before !== depthAfter[index]) continue;
          const local = clean[cursor].match(/^\s*([A-Za-z_][A-Za-z0-9_-]*)\s*=/);
          if (!local) continue;
          locals.push({
            name: local[1],
            line: cursor + 1,
            signature: clean[cursor].trim(),
          });
        }
      }
      for (let cursor = 0; cursor < locals.length; cursor++) {
        const local = locals[cursor];
        const scanStart = local.line - 1;
        const scanEnd =
          cursor + 1 < locals.length
            ? Math.max(scanStart, locals[cursor + 1].line - 2)
            : endIndex;
        add(
          {
            name: `locals.${local.name}`,
            kind: "locals",
            startLine: local.line,
            endLine: local.line,
            startCol: 0,
            signature: local.signature.slice(0, MAX_SIGNATURE),
          },
          scanStart,
          scanEnd
        );
      }
    }
  }

  // tfvars and plain HCL carry top-level attributes instead of blocks. A
  // tfvars assignment fills a variable declaration, so it gets its own name and
  // does not collide with the `variable.<name>` block it belongs to.
  const isTfvars = normalizedPath.toLowerCase().endsWith(".tfvars");
  for (let index = 0; index < clean.length; index++) {
    const depthBefore = index === 0 ? 0 : depthAfter[index - 1];
    if (depthBefore !== 0) continue;
    const attribute = clean[index].match(/^\s*([A-Za-z_][A-Za-z0-9_-]*)\s*=/);
    if (!attribute) continue;
    const startLine = index + 1;
    add(
      {
        name: isTfvars ? `tfvars.${attribute[1]}` : attribute[1],
        kind: isTfvars ? "variable" : "field",
        startLine,
        endLine: startLine,
        startCol: clean[index].length - clean[index].trimStart().length,
        signature: clean[index].trim().slice(0, MAX_SIGNATURE),
      },
      index,
      index
    );
  }

  return {
    path: normalizedPath,
    language,
    symbols: symbols.slice(0, MAX_SYMBOLS_PER_FILE),
    edges: edges.slice(0, MAX_EDGES_PER_FILE),
  };
}

// ---------------------------------------------------------------------------
// Dockerfile / Containerfile
// ---------------------------------------------------------------------------

interface LogicalLine {
  text: string;
  startLine: number;
  endLine: number;
}

function dockerLogicalLines(sourceText: string): LogicalLine[] {
  const lines = sourceText.split(/\r?\n/);
  const result: LogicalLine[] = [];
  for (let index = 0; index < lines.length; index++) {
    const initial = lines[index];
    if (initial.trim().length === 0 || initial.trimStart().startsWith("#")) {
      continue;
    }
    let text = initial;
    let end = index;
    while (/\\\s*$/.test(text)) {
      text = text.replace(/\\\s*$/, " ").trimEnd();
      end += 1;
      while (end < lines.length && lines[end].trimStart().startsWith("#")) {
        end += 1;
      }
      if (end >= lines.length) break;
      text = `${text} ${lines[end].trim()}`;
    }
    result.push({ text: text.trim(), startLine: index + 1, endLine: end + 1 });
    index = end;
  }
  return result;
}

const DOCKER_FROM = /^FROM\s+(?:--platform=\S+\s+)?(\S+)(?:\s+AS\s+(\S+))?\s*$/i;

/** Extracts build stages and `--from` references between them. */
export function extractDockerfile(
  filePath: string,
  sourceText: string
): ExtractedFile {
  const normalizedPath = normalizePath(filePath);
  const rawLines = sourceText.split(/\r?\n/);
  const logical = dockerLogicalLines(sourceText);
  const symbols: ExtractedSymbol[] = [];
  const edges: ExtractedEdge[] = [];
  const { qualify } = makeBuilder(normalizedPath);

  interface Stage {
    name: string;
    startLine: number;
    endLine: number;
    fromIndex: number;
    qualified?: string;
  }

  const stages: Stage[] = [];
  for (let index = 0; index < logical.length; index++) {
    const match = logical[index].text.match(DOCKER_FROM);
    if (!match) continue;
    stages.push({
      name: match[2] ?? match[1],
      startLine: logical[index].startLine,
      endLine: logical[index].endLine,
      fromIndex: index,
    });
  }
  for (let index = 0; index < stages.length; index++) {
    // Stop at the last instruction before the next stage: the blank line that
    // separates stages is not part of either.
    const lastInstruction =
      index + 1 < stages.length
        ? logical[stages[index + 1].fromIndex - 1]
        : logical[logical.length - 1];
    stages[index].endLine = Math.max(stages[index].startLine, lastInstruction.endLine);
  }
  for (const stage of stages) {
    const symbol = symbolFromDraft({
      name: stage.name,
      kind: "stage",
      startLine: stage.startLine,
      endLine: stage.endLine,
      startCol: 0,
      signature: logical[stage.fromIndex].text.slice(0, MAX_SIGNATURE),
    });
    symbol.doc = collectDoc(rawLines, stage.startLine);
    symbol.qualified = qualify(symbol);
    stage.qualified = symbol.qualified;
    symbols.push(symbol);
    edges.push({
      src: normalizedPath,
      kind: "contains",
      target: symbol.qualified,
      targetFile: normalizedPath,
      line: symbol.startLine,
      confidence: "heuristic",
    });
  }

  let currentStage: Stage | null = null;
  for (let index = 0; index < logical.length; index++) {
    const stage = stages.find((candidate) => candidate.fromIndex === index);
    if (stage) {
      currentStage = stage;
      continue;
    }
    if (!currentStage) continue;
    for (const match of logical[index].text.matchAll(
      /--from=([A-Za-z0-9_.-]+)|--mount=[^\s]*?\bfrom=([A-Za-z0-9_.-]+)/gi
    )) {
      const rawTarget = match[1] ?? match[2];
      if (!rawTarget) continue;
      let target = rawTarget;
      if (/^\d+$/.test(rawTarget)) {
        target = stages[Number(rawTarget)]?.name ?? rawTarget;
      }
      if (target === currentStage.name) continue;
      edges.push({
        src: currentStage.qualified!,
        kind: "references",
        target,
        line: logical[index].startLine,
        confidence: "heuristic",
      });
    }
  }

  return {
    path: normalizedPath,
    language: "dockerfile",
    symbols: symbols.slice(0, MAX_SYMBOLS_PER_FILE),
    edges: edges.slice(0, MAX_EDGES_PER_FILE),
  };
}

// ---------------------------------------------------------------------------
// Makefile / GNUmakefile / *.mk
// ---------------------------------------------------------------------------

interface MakeLogicalLine {
  text: string;
  startLine: number;
  endLine: number;
}

function makeLogicalLines(sourceText: string): MakeLogicalLine[] {
  const lines = sourceText.split(/\r?\n/);
  const result: MakeLogicalLine[] = [];
  for (let index = 0; index < lines.length; index++) {
    const initial = lines[index];
    if (initial.trim().length === 0 || initial.trimStart().startsWith("#")) {
      continue;
    }
    if (initial.startsWith("\t")) continue;
    let text = initial;
    let end = index;
    while (/\\\s*$/.test(text) && end + 1 < lines.length) {
      text = text.replace(/\\\s*$/, " ");
      end += 1;
      text = `${text} ${lines[end].trim()}`;
    }
    result.push({ text: text.trim(), startLine: index + 1, endLine: end + 1 });
    index = end;
  }
  return result;
}

const MAKE_ASSIGNMENT =
  /^(?:export\s+|override\s+|private\s+|unexport\s+)?[A-Za-z_][A-Za-z0-9_.-]*\s*(?::=|\?=|\+=|!=|=)/;
const MAKE_INCLUDE = /^(?:-?include|sinclude)\s+(.+)$/;
const MAKE_RULE = /^([^:]+?)\s*::?\s*(?!=)(.*)$/;

/** Extracts Make targets, prerequisites and `include` directives. */
export function extractMakefile(
  filePath: string,
  sourceText: string
): ExtractedFile {
  const normalizedPath = normalizePath(filePath);
  const rawLines = sourceText.split(/\r?\n/);
  const logical = makeLogicalLines(sourceText);
  const symbols: ExtractedSymbol[] = [];
  const edges: ExtractedEdge[] = [];
  const { qualify } = makeBuilder(normalizedPath);

  const add = (draft: SymbolDraft): ExtractedSymbol => {
    const symbol = symbolFromDraft(draft);
    symbol.doc = collectDoc(rawLines, draft.startLine);
    symbol.qualified = qualify(symbol);
    symbols.push(symbol);
    edges.push({
      src: normalizedPath,
      kind: "contains",
      target: symbol.qualified,
      targetFile: normalizedPath,
      line: symbol.startLine,
      confidence: "heuristic",
    });
    return symbol;
  };

  for (const line of logical) {
    const include = line.text.match(MAKE_INCLUDE);
    if (include) {
      for (const token of include[1].split(/\s+/)) {
        if (!token || token.includes("$")) continue;
        edges.push({
          src: normalizedPath,
          kind: "imports",
          target: token,
          targetFile: path.posix.isAbsolute(token)
            ? null
            : normalizePath(path.posix.join(path.posix.dirname(normalizedPath), token)),
          line: line.startLine,
          confidence: "heuristic",
        });
      }
      continue;
    }
    if (MAKE_ASSIGNMENT.test(line.text)) continue;
    const rule = line.text.match(MAKE_RULE);
    if (!rule) continue;
    const targets = rule[1].trim().split(/\s+/).filter(Boolean);
    const dependencies = rule[2]
      .split(";")[0]
      .split(/\s+/)
      .filter(
        (token) =>
          token.length > 0 &&
          token !== "|" &&
          !token.includes("$") &&
          !token.includes("%")
      );
    for (const target of targets) {
      if (target.startsWith(".") || target.includes("%") || target.includes("$")) {
        continue;
      }
      const symbol = add({
        name: target,
        kind: "target",
        startLine: line.startLine,
        endLine: line.endLine,
        startCol: 0,
        signature: line.text.slice(0, MAX_SIGNATURE),
      });
      for (const dependency of dependencies) {
        if (dependency === target) continue;
        edges.push({
          src: symbol.qualified!,
          kind: "references",
          target: dependency,
          line: line.startLine,
          confidence: "heuristic",
        });
      }
    }
  }

  return {
    path: normalizedPath,
    language: "make",
    symbols: symbols.slice(0, MAX_SYMBOLS_PER_FILE),
    edges: edges.slice(0, MAX_EDGES_PER_FILE),
  };
}
