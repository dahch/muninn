import type { SearchResult } from "./memory-service.js";
import { extractSearchTerms } from "./search-plan.js";

export const SEARCH_TRUNCATION_MARKER = "[truncated]";
export const SEARCH_MAX_TOKENS_RULE =
  "a positive integer number of tokens (e.g. --max-tokens 500)";
export const DEFAULT_MIN_TOKENS_PER_RESULT = 7;

export interface SearchBudgetOptions {
  query: string;
  maxTokens: number;
  /** Target number of results to keep (defaults to results.length). */
  k?: number;
  /** Minimum estimated tokens reserved per kept result (default 7). */
  minTokensPerResult?: number;
}

export interface SearchBudgetResult {
  results: SearchResult[];
  truncated: boolean;
  usedTokens: number;
  maxTokens: number;
}

export function estimateSearchTokens(text: string): number {
  return Math.ceil(String(text ?? "").length / 4);
}

function utf8Length(text: string): number {
  let bytes = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        index += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

export function resolveSearchMaxTokens(value: unknown): number {
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    !Number.isInteger(value) ||
    value <= 0 ||
    !Number.isSafeInteger(value)
  ) {
    const shown =
      typeof value === "string" ? JSON.stringify(value) : String(value);
    throw new Error(
      `maxTokens must be ${SEARCH_MAX_TOKENS_RULE} (got ${shown})`
    );
  }
  return value;
}

export function resolveMinTokensPerResult(value: unknown): number {
  if (value === undefined || value === null) {
    return DEFAULT_MIN_TOKENS_PER_RESULT;
  }
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    !Number.isInteger(value) ||
    value <= 0 ||
    !Number.isSafeInteger(value)
  ) {
    throw new Error(
      `minTokensPerResult must be a positive integer (got ${String(value)})`
    );
  }
  return value;
}

interface ContentChunk {
  text: string;
  index: number;
  kind: "paragraph" | "message";
}

const MESSAGE_ROLE =
  /^\s*(?:user|assistant|system|tool|human|ai|model|role)\s*:\s*/i;

interface FenceMarker {
  char: string;
  length: number;
}

function fenceMarkerOf(line: string): FenceMarker | null {
  const match = /^(`{3,}|~{3,})/.exec(line.trim());
  const run = match?.[1];
  if (!run) return null;
  return { char: run[0]!, length: run.length };
}

function closesFence(marker: FenceMarker, fence: FenceMarker): boolean {
  return marker.char === fence.char && marker.length >= fence.length;
}

function splitParagraph(paragraph: string): {
  kind: "paragraph" | "message";
  parts: string[];
} {
  const lines = paragraph.split("\n");
  let fence: FenceMarker | null = null;
  const roleFlags: boolean[] = [];
  for (const line of lines) {
    const marker = fenceMarkerOf(line);
    if (marker !== null) {
      if (fence === null) fence = marker;
      else if (closesFence(marker, fence)) fence = null;
      roleFlags.push(false);
      continue;
    }
    roleFlags.push(fence === null && MESSAGE_ROLE.test(line));
  }
  const messageLines = roleFlags.filter(Boolean).length;
  if (messageLines === 0) {
    return { kind: "paragraph", parts: [paragraph] };
  }
  const parts: string[] = [];
  let current: string[] = [];
  const flush = () => {
    const text = current.join("\n").trim();
    if (text) parts.push(text);
    current = [];
  };
  lines.forEach((line, index) => {
    if (roleFlags[index]) flush();
    current.push(line);
  });
  flush();
  return { kind: "message", parts };
}

function splitParagraphTexts(content: string): string[] {
  const lines = content.split("\n");
  const paragraphs: string[] = [];
  let current: string[] = [];
  let fence: FenceMarker | null = null;
  const flush = () => {
    const text = current.join("\n").trim();
    if (text) paragraphs.push(text);
    current = [];
  };
  for (const line of lines) {
    const marker = fenceMarkerOf(line);
    if (marker !== null) {
      if (fence === null) fence = marker;
      else if (closesFence(marker, fence)) fence = null;
      current.push(line);
      continue;
    }
    if (fence === null && line.trim() === "") {
      flush();
      continue;
    }
    current.push(line);
  }
  flush();
  return paragraphs;
}

function lastRoleInParagraph(paragraph: string): string {
  const lines = paragraph.split("\n");
  let fence: FenceMarker | null = null;
  let role = "";
  for (const line of lines) {
    const marker = fenceMarkerOf(line);
    if (marker !== null) {
      if (fence === null) fence = marker;
      else if (closesFence(marker, fence)) fence = null;
      continue;
    }
    if (fence !== null) continue;
    const match = MESSAGE_ROLE.exec(line);
    if (match) role = match[0].trim();
  }
  return role;
}

function splitIntoChunks(content: string): ContentChunk[] {
  const normalized = content.replace(/\r\n?/g, "\n").trim();
  if (!normalized) return [];
  const paragraphs = splitParagraphTexts(normalized);
  const chunks: ContentChunk[] = [];
  let lastRole = "";
  for (const paragraph of paragraphs) {
    const { kind, parts } = splitParagraph(paragraph);
    if (kind === "paragraph") {
      if (lastRole) {
        chunks.push({
          text: `${lastRole} ${paragraph}`,
          index: chunks.length,
          kind: "message",
        });
      } else {
        chunks.push({ text: paragraph, index: chunks.length, kind });
      }
      continue;
    }
    for (const text of parts) {
      chunks.push({ text, index: chunks.length, kind });
    }
    const role = lastRoleInParagraph(paragraph);
    if (role) lastRole = role;
  }
  return chunks;
}

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let from = 0;
  for (;;) {
    const at = haystack.indexOf(needle, from);
    if (at === -1) return count;
    count += 1;
    from = at + needle.length;
  }
}

function scoreChunk(text: string, terms: string[]): number {
  if (terms.length === 0) return 0;
  const lower = text.toLocaleLowerCase();
  let distinct = 0;
  let occurrences = 0;
  for (const term of terms) {
    const needle = term.trim().toLocaleLowerCase();
    if (!needle) continue;
    const matches = countOccurrences(lower, needle);
    if (matches > 0) {
      distinct += 1;
      occurrences += matches;
    }
  }
  return distinct * 1000 + occurrences;
}

function normalizedQueryTerms(terms: string[]): string[] {
  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const term of terms) {
    const needle = term.trim().toLocaleLowerCase();
    if (!needle || seen.has(needle)) continue;
    seen.add(needle);
    normalized.push(needle);
  }
  return normalized;
}

function queryTermWeight(content: string, terms: string[]): number {
  if (terms.length === 0) return 1;
  const contentLower = content.toLocaleLowerCase();
  let contentMatches = 0;
  for (const term of terms) {
    if (contentLower.includes(term)) contentMatches += 1;
  }
  let bestChunkMatches = 0;
  for (const chunk of splitIntoChunks(content)) {
    const lower = chunk.text.toLocaleLowerCase();
    let matches = 0;
    for (const term of terms) {
      if (lower.includes(term)) matches += 1;
    }
    if (matches > bestChunkMatches) bestChunkMatches = matches;
  }
  const total = terms.length;
  return (
    1 +
    0.5 * (contentMatches / total) +
    0.5 * (bestChunkMatches / total)
  );
}

function scoreWeight(score: number | undefined, maxScore: number): number {
  const value =
    typeof score === "number" && Number.isFinite(score)
      ? Math.max(0, score)
      : 0;
  const normalized = maxScore > 0 ? Math.min(1, value / maxScore) : 0;
  return 1 + 0.5 * normalized;
}

interface FittedContent {
  content: string;
  truncated: boolean;
}

interface ContentUnit {
  text: string;
  chunkIndex: number;
  kind: "paragraph" | "message";
  rolePrefix: string;
  atomic: boolean;
  endsLine: boolean;
  order: number;
}

const MIN_PARTIAL_CHARS = 24;
const CLOSING_PUNCTUATION = ".!?\"'”’)]}»";
const ELLIPSIS_BEFORE = "… ";
const ELLIPSIS_AFTER = " …";
const LIST_ITEM_PATTERN = /^(?:[-*]\s+|\d+\.\s+)/;
const ABBREVIATIONS = new Set([
  "mr",
  "mrs",
  "ms",
  "dr",
  "prof",
  "sr",
  "sra",
  "st",
  "no",
  "fig",
  "jr",
  "vs",
  "etc",
  "p.ej",
  "ej",
  "e.g",
  "i.e",
  "aprox",
  "núm",
  "num",
  "art",
]);

interface SentencePiece {
  text: string;
  atomic: boolean;
  endsLine: boolean;
}

function isAbbreviationToken(token: string): boolean {
  const core = token
    .replace(/^[("'“‘\[{]+/, "")
    .replace(/[.,;:]+$/, "");
  if (!core) return false;
  if (ABBREVIATIONS.has(core.toLocaleLowerCase())) return true;
  return /^(?:\p{L}\.)+\p{L}$/u.test(core);
}

function isAbbreviationBefore(line: string, index: number): boolean {
  let start = index;
  while (start > 0 && !/\s/.test(line[start - 1] ?? "")) start -= 1;
  return isAbbreviationToken(line.slice(start, index));
}

function splitLineIntoSentences(line: string): string[] {
  const sentences: string[] = [];
  let start = 0;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (char !== "." && char !== "!" && char !== "?") continue;
    let end = index + 1;
    while (
      end < line.length &&
      CLOSING_PUNCTUATION.includes(line[end] ?? "")
    ) {
      end += 1;
    }
    if (end < line.length && !/\s/.test(line[end] ?? "")) continue;
    if (char === "." && isAbbreviationBefore(line, index)) continue;
    const sentence = line.slice(start, end).trim();
    if (sentence) sentences.push(sentence);
    start = end;
    index = end - 1;
  }
  const tail = line.slice(start).trim();
  if (tail) sentences.push(tail);
  return sentences;
}

interface TextSegment {
  text: string;
  code: boolean;
}

function splitTextSegments(text: string): TextSegment[] {
  const lines = text.split("\n");
  const segments: TextSegment[] = [];
  let normal: string[] = [];
  let code: string[] | null = null;
  let fence: FenceMarker | null = null;
  const flushNormal = () => {
    const value = normal.join("\n").trim();
    if (value) segments.push({ text: value, code: false });
    normal = [];
  };
  for (const line of lines) {
    const marker = fenceMarkerOf(line);
    if (code === null) {
      if (marker !== null) {
        flushNormal();
        code = [line];
        fence = marker;
      } else {
        normal.push(line);
      }
      continue;
    }
    code.push(line);
    if (marker !== null && fence !== null && closesFence(marker, fence)) {
      const value = code.join("\n").trim();
      if (value) segments.push({ text: value, code: true });
      code = null;
      fence = null;
    }
  }
  if (code !== null) {
    const value = code.join("\n").trim();
    if (value) segments.push({ text: value, code: true });
  } else {
    flushNormal();
  }
  return segments;
}

function splitBodyIntoSentences(body: string): SentencePiece[] {
  const pieces: SentencePiece[] = [];
  for (const segment of splitTextSegments(body)) {
    if (segment.code) {
      const value = segment.text.trim();
      if (value) {
        pieces.push({ text: value, atomic: true, endsLine: false });
      }
      continue;
    }
    const lines = segment.text.split("\n");
    for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
      const line = lines[lineIndex]!.trim();
      if (!line) continue;
      const sentences = splitLineIntoSentences(line);
      for (
        let sentenceIndex = 0;
        sentenceIndex < sentences.length;
        sentenceIndex += 1
      ) {
        const sentence = sentences[sentenceIndex];
        if (!sentence) continue;
        pieces.push({
          text: sentence,
          atomic: false,
          endsLine:
            sentenceIndex === sentences.length - 1 &&
            lineIndex < lines.length - 1,
        });
      }
    }
  }
  return pieces;
}

function splitContentIntoUnits(content: string): ContentUnit[] {
  const chunks = splitIntoChunks(content);
  const units: ContentUnit[] = [];
  for (const chunk of chunks) {
    const roleMatch = MESSAGE_ROLE.exec(chunk.text);
    const rolePrefix = roleMatch ? roleMatch[0].trim() : "";
    const body = roleMatch ? chunk.text.slice(roleMatch[0].length) : chunk.text;
    const pieces = splitBodyIntoSentences(body);
    if (pieces.length === 0) {
      if (rolePrefix) {
        units.push({
          text: rolePrefix,
          chunkIndex: chunk.index,
          kind: chunk.kind,
          rolePrefix: "",
          atomic: false,
          endsLine: false,
          order: units.length,
        });
      }
      continue;
    }
    for (const piece of pieces) {
      units.push({
        text: piece.text,
        chunkIndex: chunk.index,
        kind: chunk.kind,
        rolePrefix,
        atomic: piece.atomic,
        endsLine: piece.endsLine,
        order: units.length,
      });
    }
  }
  return units;
}

function unitJoiner(previous: ContentUnit, next: ContentUnit): string {
  if (previous.chunkIndex === next.chunkIndex) {
    if (previous.atomic || next.atomic) return "\n";
    if (previous.endsLine || LIST_ITEM_PATTERN.test(next.text)) return "\n";
    return " ";
  }
  return previous.kind === "message" && next.kind === "message" ? "\n" : "\n\n";
}

function rolePrefixLength(unit: ContentUnit): number {
  return unit.rolePrefix ? utf8Length(unit.rolePrefix) + 1 : 0;
}

function renderUnitWindow(
  units: ContentUnit[],
  start: number,
  end: number
): string {
  let body = "";
  let previous: ContentUnit | null = null;
  let activeChunk = -1;
  for (let index = start; index <= end; index += 1) {
    const unit = units[index]!;
    if (previous) body += unitJoiner(previous, unit);
    if (unit.chunkIndex !== activeChunk && unit.rolePrefix) {
      body += `${unit.rolePrefix} `;
    }
    body += unit.text;
    previous = unit;
    activeChunk = unit.chunkIndex;
  }
  return body.trimEnd();
}

function forwardExtensionLength(
  units: ContentUnit[],
  end: number,
  nextIndex: number
): number {
  const previous = units[end]!;
  const next = units[nextIndex]!;
  let added =
    utf8Length(unitJoiner(previous, next)) + utf8Length(next.text);
  if (previous.chunkIndex !== next.chunkIndex) {
    added += rolePrefixLength(next);
  }
  return added;
}

function backwardExtensionLength(
  units: ContentUnit[],
  start: number,
  previousIndex: number
): number {
  const previous = units[previousIndex]!;
  const current = units[start]!;
  let added =
    utf8Length(unitJoiner(previous, current)) + utf8Length(previous.text);
  if (previous.chunkIndex !== current.chunkIndex) {
    added += rolePrefixLength(previous);
  }
  return added;
}

const WINDOW_JOINER = " … ";
const RARE_TERM_WEIGHT = 0.65;
const RARE_DF_MIN = 2;
const RARE_DF_RATIO = 0.03;
const RARE_DF_MAX = 8;
const USER_ROLE_BONUS = 0;
const QUERY_DISTINCT_SCALE = 100;
const QUERY_OCCURRENCE_SCALE = 5;

function tokenizeScoringText(text: string): string[] {
  const tokens: string[] = [];
  for (const match of text.toLocaleLowerCase().matchAll(/[\p{L}\p{N}]+/gu)) {
    const token = match[0];
    if (token) tokens.push(token);
  }
  return tokens;
}


function queryTokensFromTerms(terms: string[]): string[] {
  const seen = new Set<string>();
  const tokens: string[] = [];
  for (const term of terms) {
    for (const token of tokenizeScoringText(term)) {
      if (seen.has(token)) continue;
      seen.add(token);
      tokens.push(token);
    }
  }
  return tokens;
}

interface UnitScoreSet {
  scores: number[];
  queryMatches: boolean[];
}

function computeUnitScores(
  units: ContentUnit[],
  terms: string[]
): UnitScoreSet {
  const queryTokens = queryTokensFromTerms(terms);
  const querySet = new Set(queryTokens);
  const tokenLists = units.map((unit) => tokenizeScoringText(unit.text));
  const df = new Map<string, number>();
  for (const tokens of tokenLists) {
    for (const token of new Set(tokens)) {
      df.set(token, (df.get(token) ?? 0) + 1);
    }
  }
  const rareLimit = Math.min(
    RARE_DF_MAX,
    Math.max(RARE_DF_MIN, Math.round(units.length * RARE_DF_RATIO))
  );
  const totalUnits = Math.max(1, units.length);
  const idfOf = (token: string): number => {
    const frequency = df.get(token) ?? 0;
    if (frequency <= 0) return 0;
    return Math.log(1 + totalUnits / frequency);
  };
  const scores: number[] = [];
  const queryMatches: boolean[] = [];
  units.forEach((unit, unitIndex) => {
    const counts = new Map<string, number>();
    for (const token of tokenLists[unitIndex] ?? []) {
      counts.set(token, (counts.get(token) ?? 0) + 1);
    }
    let distinctQueryWeight = 0;
    let queryOccurrenceWeight = 0;
    let matchedQuery = false;
    for (const token of queryTokens) {
      const exactCount = counts.get(token) ?? 0;
      if (exactCount > 0) {
        matchedQuery = true;
        const weight = idfOf(token);
        distinctQueryWeight += weight;
        queryOccurrenceWeight += weight * exactCount;
        continue;
      }
      if (token.length < 3) continue;
      let matched = false;
      let bestWeight = 0;
      let matchedOccurrences = 0;
      for (const [unitToken, unitCount] of counts) {
        if (!unitToken.startsWith(token)) continue;
        matched = true;
        const weight = idfOf(unitToken);
        if (weight > bestWeight) bestWeight = weight;
        matchedOccurrences += weight * unitCount;
      }
      if (!matched) continue;
      matchedQuery = true;
      distinctQueryWeight += bestWeight;
      queryOccurrenceWeight += matchedOccurrences;
    }
    const queryScore =
      distinctQueryWeight * QUERY_DISTINCT_SCALE + queryOccurrenceWeight * QUERY_OCCURRENCE_SCALE;
    const queryDensity = queryScore / Math.max(1, unit.text.length);
    let rarePresence = 0;
    for (const token of counts.keys()) {
      if (querySet.has(token)) continue;
      if (token.length < 2 && !/\d/.test(token)) continue;
      const frequency = df.get(token) ?? 0;
      if (frequency > 0 && frequency <= rareLimit) rarePresence += 1;
    }
    const roleBonus = /^user\s*:/i.test(unit.rolePrefix)
      ? USER_ROLE_BONUS
      : 0;
    const rareBonus = matchedQuery
      ? rarePresence * RARE_TERM_WEIGHT
      : 0;
    scores.push(queryDensity + rareBonus + roleBonus);
    queryMatches.push(matchedQuery);
  });
  return { scores, queryMatches };
}

function prioritizedUnits(
  units: ContentUnit[],
  scores: number[]
): Array<{ index: number; score: number; order: number }> {
  return units
    .map((unit, index) => ({
      index,
      score: scores[index] ?? 0,
      order: unit.order,
    }))
    .sort((left, right) => {
      if (right.score !== left.score) return right.score - left.score;
      return left.order - right.order;
    });
}

function endsWithAbbreviation(piece: string): boolean {
  const match = /(\S+)$/.exec(piece.trimEnd());
  return match ? isAbbreviationToken(match[1]!) : false;
}

function safePartialPrefix(text: string, room: number): string {
  if (room < MIN_PARTIAL_CHARS) return "";
  if (utf8Length(text) <= room) return text;
  const boundaries: number[] = [];
  let bytes = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    let width = 1;
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        width = 4;
      } else {
        width = 3;
      }
    } else if (code >= 0x800) {
      width = 3;
    } else if (code >= 0x80) {
      width = 2;
    }
    if (bytes + width > room) break;
    bytes += width;
    if (/\s/.test(text[index] ?? "")) boundaries.push(index);
    if (width === 4) index += 1;
  }
  for (let cursor = boundaries.length - 1; cursor >= 0; cursor -= 1) {
    const piece = text.slice(0, boundaries[cursor]).trimEnd();
    if (piece.length < MIN_PARTIAL_CHARS) return "";
    if (endsWithAbbreviation(piece)) continue;
    return piece;
  }
  return "";
}

function containsAnyTerm(text: string, terms: string[]): boolean {
  if (!text) return false;
  const lower = text.toLocaleLowerCase();
  for (const term of terms) {
    const needle = term.trim().toLocaleLowerCase();
    if (needle && lower.includes(needle)) return true;
  }
  return false;
}

function findFirstTermMatch(
  text: string,
  terms: string[]
): { index: number; length: number } | null {
  const lower = text.toLocaleLowerCase();
  let bestIndex = -1;
  let bestLength = 0;
  for (const term of terms) {
    const needle = term.trim().toLocaleLowerCase();
    if (!needle) continue;
    const index = lower.indexOf(needle);
    if (index !== -1 && (bestIndex === -1 || index < bestIndex)) {
      bestIndex = index;
      bestLength = needle.length;
    }
  }
  if (bestIndex === -1) return null;
  return { index: bestIndex, length: bestLength };
}

function buildCenteredExcerpt(
  text: string,
  room: number,
  terms: string[]
): string {
  const match = findFirstTermMatch(text, terms);
  if (!match) return "";
  const contentRoom =
    room -
    (utf8Length(ELLIPSIS_BEFORE) + utf8Length(ELLIPSIS_AFTER));
  if (contentRoom < MIN_PARTIAL_CHARS) return "";
  const termSpan = Math.min(match.length, contentRoom);
  let rawStart =
    match.index - Math.floor((contentRoom - termSpan) / 2);
  if (rawStart < 0) rawStart = 0;
  let rawEnd = rawStart + contentRoom;
  if (rawEnd > text.length) {
    rawEnd = text.length;
    rawStart = Math.max(0, rawEnd - contentRoom);
  }
  let start = rawStart;
  if (start > 0) {
    let whitespace = -1;
    for (let index = start; index < text.length; index += 1) {
      if (/\s/.test(text[index] ?? "")) {
        whitespace = index;
        break;
      }
    }
    if (whitespace === -1) return "";
    start = whitespace + 1;
    while (start < text.length && /\s/.test(text[start] ?? "")) start += 1;
  }
  let end = rawEnd;
  if (end < text.length) {
    let whitespace = -1;
    for (let index = Math.min(end, text.length - 1); index >= 0; index -= 1) {
      if (/\s/.test(text[index] ?? "")) {
        whitespace = index;
        break;
      }
    }
    if (whitespace === -1) return "";
    end = whitespace;
  }
  if (start >= end) return "";
  if (start > match.index || end < match.index + match.length) return "";
  let core = text.slice(start, end).trim();
  while (core && endsWithAbbreviation(core)) {
    let whitespace = -1;
    for (let index = end - 1; index >= start; index -= 1) {
      if (/\s/.test(text[index] ?? "")) {
        whitespace = index;
        break;
      }
    }
    if (whitespace <= start) return "";
    end = whitespace;
    if (end < match.index + match.length) return "";
    core = text.slice(start, end).trim();
  }
  if (core.length < MIN_PARTIAL_CHARS) return "";
  const prefix = start > 0 ? ELLIPSIS_BEFORE : "";
  const suffix = end < text.length ? ELLIPSIS_AFTER : "";
  const excerpt = `${prefix}${core}${suffix}`;
  if (utf8Length(excerpt) > room) return "";
  return excerpt;
}

function finishTruncatedBody(
  body: string,
  maxChars: number,
  suffix: string
): string | null {
  if (!body) return null;
  const content = body.endsWith(SEARCH_TRUNCATION_MARKER)
    ? body
    : `${body}${suffix}`;
  return utf8Length(content) <= maxChars ? content : null;
}

interface ContentWindow {
  start: number;
  end: number;
}

function renderUnitWindows(
  units: ContentUnit[],
  windows: ContentWindow[]
): string {
  const ordered = [...windows].sort((left, right) => left.start - right.start);
  return ordered
    .map((window) => renderUnitWindow(units, window.start, window.end))
    .join(WINDOW_JOINER);
}

function fitPartialContent(
  units: ContentUnit[],
  prioritized: Array<{ index: number; score: number; order: number }>,
  queryMatches: boolean[],
  restrictToQuery: boolean,
  available: number,
  maxChars: number,
  suffix: string,
  terms: string[]
): string | null {
  for (const entry of prioritized) {
    if (restrictToQuery && !queryMatches[entry.index]) continue;
    const unit = units[entry.index]!;
    if (unit.atomic) continue;
    const prefixLen = rolePrefixLength(unit);
    const room = available - prefixLen;
    if (room <= 0) continue;
    const unitHasQuery =
      queryMatches[entry.index] === true ||
      containsAnyTerm(unit.text, terms);
    let piece = safePartialPrefix(unit.text, room);
    if (unitHasQuery && (!piece || !containsAnyTerm(piece, terms))) {
      const excerpt = buildCenteredExcerpt(unit.text, room, terms);
      if (excerpt) piece = excerpt;
    }
    if (unitHasQuery && (!piece || !containsAnyTerm(piece, terms))) continue;
    if (!piece) continue;
    const prefix = unit.rolePrefix ? `${unit.rolePrefix} ` : "";
    const body = `${prefix}${piece}`.trimEnd();
    if (!body) continue;
    const fitted = finishTruncatedBody(body, maxChars, suffix);
    if (fitted) return fitted;
  }
  return null;
}

function fitContent(
  content: string,
  maxChars: number,
  terms: string[]
): FittedContent | null {
  if (maxChars <= 0) return null;
  const original = String(content ?? "");
  if (original.length <= maxChars) {
    return { content: original, truncated: false };
  }
  const suffix = ` ${SEARCH_TRUNCATION_MARKER}`;
  const available = maxChars - utf8Length(suffix);
  if (available <= 0) return null;
  const units = splitContentIntoUnits(original);
  if (units.length === 0) return null;
  const { scores, queryMatches } = computeUnitScores(units, terms);
  const prioritized = prioritizedUnits(units, scores);
  const restrictToQuery = queryMatches.some(Boolean);

  const covered = new Array<boolean>(units.length).fill(false);
  const windows: ContentWindow[] = [];
  let usedChars = 0;
  for (const entry of prioritized) {
    const index = entry.index;
    if (covered[index]) continue;
    if (restrictToQuery && !queryMatches[index]) continue;
    const unit = units[index]!;
    const separatorCost =
      windows.length > 0 ? utf8Length(WINDOW_JOINER) : 0;
    const baseLength = rolePrefixLength(unit) + utf8Length(unit.text);
    if (usedChars + separatorCost + baseLength > available) continue;
    let start = index;
    let end = index;
    let windowLength = baseLength;
    let grew = true;
    while (grew) {
      grew = false;
      if (end + 1 < units.length && !covered[end + 1] && end - index < 1) {
        const added = forwardExtensionLength(units, end, end + 1);
        if (usedChars + separatorCost + windowLength + added <= available) {
          end += 1;
          windowLength += added;
          grew = true;
        }
      }
      if (start > 0 && !covered[start - 1] && index - start < 1) {
        const added = backwardExtensionLength(units, start, start - 1);
        if (usedChars + separatorCost + windowLength + added <= available) {
          start -= 1;
          windowLength += added;
          grew = true;
        }
      }
    }
    for (let cursor = start; cursor <= end; cursor += 1) {
      covered[cursor] = true;
    }
    windows.push({ start, end });
    usedChars += separatorCost + windowLength;
  }

  if (windows.length > 0 && usedChars < available) {
    windows.sort((left, right) => left.start - right.start);
    let progressed = true;
    while (progressed) {
      progressed = false;
      for (const window of windows) {
        if (window.end + 1 < units.length && !covered[window.end + 1]) {
          const added = forwardExtensionLength(units, window.end, window.end + 1);
          if (usedChars + added <= available) {
            window.end += 1;
            covered[window.end] = true;
            usedChars += added;
            progressed = true;
          }
        }
        if (window.start > 0 && !covered[window.start - 1]) {
          const added = backwardExtensionLength(
            units,
            window.start,
            window.start - 1
          );
          if (usedChars + added <= available) {
            window.start -= 1;
            covered[window.start] = true;
            usedChars += added;
            progressed = true;
          }
        }
      }
    }
  }

  if (windows.length === 0) {
    const partial = fitPartialContent(
      units,
      prioritized,
      queryMatches,
      restrictToQuery,
      available,
      maxChars,
      suffix,
      terms
    );
    if (!partial) return null;
    return { content: partial, truncated: true };
  }

  let body = renderUnitWindows(units, windows);
  if (utf8Length(body) + utf8Length(suffix) > maxChars) {
    const trimmed = safePartialPrefix(body, available);
    if (!trimmed) return null;
    body = trimmed;
  }
  const fitted = finishTruncatedBody(body, maxChars, suffix);
  if (!fitted) return null;
  return { content: fitted, truncated: true };
}

function renderBudgetPrefix(result: SearchResult, index: number): string {
  return `[${index + 1}] ${result.topic_key ?? ""}\n${result.title ?? ""}\n`;
}

function renderBudgetEntry(result: SearchResult, index: number): string {
  return `${renderBudgetPrefix(result, index)}${result.content ?? ""}`;
}

function renderedSearchChars(results: SearchResult[]): number {
  let chars = 0;
  results.forEach((result, index) => {
    if (index > 0) chars += 2;
    chars += utf8Length(renderBudgetEntry(result, index));
  });
  return chars;
}

export function estimateSearchContextTokens(results: SearchResult[]): number {
  return Math.ceil(renderedSearchChars(results) / 4);
}

interface BudgetCandidate {
  result: SearchResult;
  order: number;
  content: string;
  contentLength: number;
  minChars: number;
  weight: number;
}

function allocateContentChars(
  candidates: BudgetCandidate[],
  contentPool: number
): number[] {
  const allocations = candidates.map((candidate) => candidate.minChars);
  const capacities = candidates.map((candidate) =>
    Math.max(0, candidate.contentLength - candidate.minChars)
  );
  const minTotal = allocations.reduce((total, value) => total + value, 0);
  const totalCapacity = capacities.reduce((total, value) => total + value, 0);
  let remaining = Math.min(
    Math.max(0, contentPool - minTotal),
    totalCapacity
  );
  if (remaining <= 0) return allocations;

  let active = candidates
    .map((_, index) => index)
    .filter((index) => capacities[index] > 0);
  while (remaining > 0 && active.length > 0) {
    const totalWeight = active.reduce(
      (total, index) => total + Math.max(candidates[index].weight, 1e-6),
      0
    );
    let spent = 0;
    const nextActive: number[] = [];
    for (const index of active) {
      const weight = Math.max(candidates[index].weight, 1e-6);
      const share = Math.floor((remaining * weight) / totalWeight);
      const add = Math.min(share, capacities[index]);
      if (add > 0) {
        allocations[index] += add;
        capacities[index] -= add;
        spent += add;
      }
      if (capacities[index] > 0) nextActive.push(index);
    }
    remaining -= spent;
    active = nextActive;
    if (spent === 0) break;
  }

  if (remaining > 0 && active.length > 0) {
    const order = [...active].sort((left, right) => {
      const diff = candidates[right].weight - candidates[left].weight;
      return diff !== 0 ? diff : left - right;
    });
    let progressed = true;
    while (remaining > 0 && progressed) {
      progressed = false;
      for (const index of order) {
        if (remaining <= 0) break;
        if (capacities[index] <= 0) continue;
        allocations[index] += 1;
        capacities[index] -= 1;
        remaining -= 1;
        progressed = true;
      }
    }
  }
  return allocations;
}

export function applySearchBudget(
  results: SearchResult[],
  options: SearchBudgetOptions
): SearchBudgetResult {
  const maxTokens = resolveSearchMaxTokens(options.maxTokens);
  const charBudget = maxTokens * 4;
  const terms = normalizedQueryTerms(extractSearchTerms(options.query ?? ""));
  const minTokens = resolveMinTokensPerResult(options.minTokensPerResult);
  const minQuotaChars = Math.max(
    utf8Length(SEARCH_TRUNCATION_MARKER) + 1 + MIN_PARTIAL_CHARS,
    minTokens * 4
  );

  const candidates: BudgetCandidate[] = [];
  results.forEach((result, order) => {
    const content = String(result.content ?? "");
    if (!content.trim()) return;
    const contentLength = utf8Length(content);
    candidates.push({
      result,
      order,
      content,
      contentLength,
      minChars: Math.min(contentLength, minQuotaChars),
      weight: 1,
    });
  });

  const maxScore = candidates.reduce((max, candidate) => {
    const score =
      typeof candidate.result.score === "number" &&
      Number.isFinite(candidate.result.score)
        ? Math.max(0, candidate.result.score)
        : 0;
    return Math.max(max, score);
  }, 0);
  for (const candidate of candidates) {
    const rankFactor = 1 / Math.sqrt(candidate.order + 1);
    const scoreFactor = scoreWeight(candidate.result.score, maxScore);
    const termFactor = queryTermWeight(candidate.content, terms);
    candidate.weight = Math.max(1e-6, rankFactor * scoreFactor * termFactor);
  }

  let targetCount = candidates.length;
  if (options.k !== undefined && options.k !== null) {
    if (
      typeof options.k !== "number" ||
      !Number.isFinite(options.k) ||
      !Number.isInteger(options.k) ||
      options.k <= 0 ||
      !Number.isSafeInteger(options.k)
    ) {
      throw new Error(`k must be a positive integer (got ${String(options.k)})`);
    }
    targetCount = Math.min(options.k, candidates.length);
  }

  const requiredChars = (count: number): number => {
    let chars = 0;
    for (let index = 0; index < count; index += 1) {
      if (index > 0) chars += 2;
      chars +=
        utf8Length(renderBudgetPrefix(candidates[index].result, index)) +
        candidates[index].minChars;
    }
    return chars;
  };

  let includedCount = targetCount;
  while (includedCount > 0 && requiredChars(includedCount) > charBudget) {
    includedCount -= 1;
  }
  if (includedCount === 0) {
    return {
      results: [],
      truncated: results.length > 0,
      usedTokens: 0,
      maxTokens,
    };
  }

  const selected = candidates.slice(0, includedCount);
  let overheadChars = 0;
  selected.forEach((candidate, index) => {
    if (index > 0) overheadChars += 2;
    overheadChars += utf8Length(
      renderBudgetPrefix(candidate.result, index)
    );
  });
  const contentPool = charBudget - overheadChars;
  const allocations = allocateContentChars(selected, contentPool);

  const included: SearchResult[] = [];
  let usedChars = 0;
  selected.forEach((candidate, index) => {
    const fitted = fitContent(candidate.content, allocations[index], terms);
    if (!fitted || !fitted.content || !fitted.content.trim()) return;
    const separator = included.length > 0 ? "\n\n" : "";
    const prefix = renderBudgetPrefix(candidate.result, included.length);
    const renderedChars =
      utf8Length(separator) +
      utf8Length(prefix) +
      utf8Length(fitted.content);
    if (usedChars + renderedChars > charBudget) return;
    usedChars += renderedChars;
    included.push({
      ...candidate.result,
      content: fitted.content,
      truncated: fitted.truncated,
    });
  });

  const contentTruncated = included.some(
    (result) => result.truncated === true
  );
  const omitted = included.length < results.length;
  const truncated =
    results.length > 0 && (contentTruncated || omitted);
  return {
    results: included,
    truncated,
    usedTokens: Math.ceil(usedChars / 4),
    maxTokens,
  };
}
