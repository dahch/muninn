import type { SearchResult } from "./memory-service.js";
import { extractSearchTerms } from "./search-plan.js";

export const SEARCH_TRUNCATION_MARKER = "[truncated]";
export const SEARCH_MAX_TOKENS_RULE =
  "a positive integer number of tokens (e.g. --max-tokens 500)";

export interface SearchBudgetOptions {
  query: string;
  maxTokens: number;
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

interface ContentChunk {
  text: string;
  index: number;
  kind: "paragraph" | "message";
}

const MESSAGE_ROLE =
  /^\s*(?:user|assistant|system|tool|human|ai|model|role)\s*:\s*/i;

function splitParagraph(paragraph: string): {
  kind: "paragraph" | "message";
  parts: string[];
} {
  const lines = paragraph.split("\n");
  const messageLines = lines.filter((line) => MESSAGE_ROLE.test(line)).length;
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
  for (const line of lines) {
    if (MESSAGE_ROLE.test(line)) {
      flush();
      current.push(line);
    } else {
      current.push(line);
    }
  }
  flush();
  return { kind: "message", parts };
}

function splitIntoChunks(content: string): ContentChunk[] {
  const normalized = content.replace(/\r\n?/g, "\n").trim();
  if (!normalized) return [];
  const paragraphs = normalized
    .split(/\n\s*\n+/)
    .map((paragraph) => paragraph.trim())
    .filter(Boolean);
  const chunks: ContentChunk[] = [];
  for (const paragraph of paragraphs) {
    const { kind, parts } = splitParagraph(paragraph);
    for (const text of parts) {
      chunks.push({ text, index: chunks.length, kind });
    }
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

function cutAtWordBoundary(text: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  const cut = text.slice(0, maxChars);
  const lastSpace = Math.max(cut.lastIndexOf(" "), cut.lastIndexOf("\n"));
  if (lastSpace >= Math.floor(maxChars * 0.5)) {
    return cut.slice(0, lastSpace).trimEnd();
  }
  return cut.trimEnd();
}

function cutChunkToFit(text: string, room: number, terms: string[]): string {
  if (room <= 0) return "";
  if (text.length <= room) return text;
  let start = 0;
  const lower = text.toLocaleLowerCase();
  let firstMatch = -1;
  for (const term of terms) {
    const needle = term.trim().toLocaleLowerCase();
    if (!needle) continue;
    const at = lower.indexOf(needle);
    if (at !== -1 && (firstMatch === -1 || at < firstMatch)) {
      firstMatch = at;
    }
  }
  if (firstMatch > Math.floor(room / 2)) {
    const lead = Math.floor(room / 3);
    start = Math.max(0, firstMatch - lead);
    if (start > 0) {
      const space = text.indexOf(" ", start);
      if (space !== -1 && space - start < 20) start = space + 1;
    }
  }
  const slice = text.slice(start, start + room);
  if (start + room >= text.length) return slice.trimEnd();
  const lastSpace = Math.max(slice.lastIndexOf(" "), slice.lastIndexOf("\n"));
  if (lastSpace >= Math.floor(room * 0.5)) {
    return slice.slice(0, lastSpace).trimEnd();
  }
  return slice.trimEnd();
}

function joinedChunksLength(
  selected: Map<number, string>,
  joiner: string
): number {
  const keys = [...selected.keys()].sort((left, right) => left - right);
  let length = 0;
  keys.forEach((key, index) => {
    if (index > 0) length += joiner.length;
    length += selected.get(key)?.length ?? 0;
  });
  return length;
}

function joinSelected(
  selected: Map<number, string>,
  joiner: string
): string {
  return [...selected.keys()]
    .sort((left, right) => left - right)
    .map((key) => selected.get(key) ?? "")
    .join(joiner)
    .trimEnd();
}

interface FittedContent {
  content: string;
  truncated: boolean;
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
  const available = maxChars - suffix.length;
  if (available <= 0) return null;
  const chunks = splitIntoChunks(original);
  if (chunks.length === 0) return null;
  const joiner = chunks.every((chunk) => chunk.kind === "message")
    ? "\n"
    : "\n\n";
  const prioritized = [...chunks].sort((left, right) => {
    const diff = scoreChunk(right.text, terms) - scoreChunk(left.text, terms);
    if (diff !== 0) return diff;
    return left.index - right.index;
  });
  const selected = new Map<number, string>();
  let partialUsed = false;
  const MIN_PARTIAL_CHARS = 16;
  for (const chunk of prioritized) {
    const currentLength = joinedChunksLength(selected, joiner);
    const extra =
      (selected.size > 0 ? joiner.length : 0) + chunk.text.length;
    if (currentLength + extra <= available) {
      selected.set(chunk.index, chunk.text);
      continue;
    }
    if (!partialUsed) {
      const room =
        available -
        currentLength -
        (selected.size > 0 ? joiner.length : 0);
      if (room >= MIN_PARTIAL_CHARS) {
        const piece = cutChunkToFit(chunk.text, room, terms);
        if (piece) {
          selected.set(chunk.index, piece);
          partialUsed = true;
        }
      }
    }
  }
  if (selected.size === 0) return null;
  let body = joinSelected(selected, joiner);
  if (!body) return null;
  if (body.length + suffix.length > maxChars) {
    body = cutChunkToFit(body, Math.max(0, maxChars - suffix.length), terms);
    if (!body) return null;
  }
  return { content: `${body}${suffix}`, truncated: true };
}

function renderBudgetEntry(result: SearchResult, index: number): string {
  return `[${index + 1}] ${result.topic_key ?? ""}\n${result.title ?? ""}\n${result.content ?? ""}`;
}

function renderedSearchChars(results: SearchResult[]): number {
  let chars = 0;
  results.forEach((result, index) => {
    if (index > 0) chars += 2;
    chars += renderBudgetEntry(result, index).length;
  });
  return chars;
}

export function estimateSearchContextTokens(results: SearchResult[]): number {
  return Math.ceil(renderedSearchChars(results) / 4);
}

export function applySearchBudget(
  results: SearchResult[],
  options: SearchBudgetOptions
): SearchBudgetResult {
  const maxTokens = resolveSearchMaxTokens(options.maxTokens);
  const charBudget = maxTokens * 4;
  const terms = extractSearchTerms(options.query ?? "");
  const included: SearchResult[] = [];
  let usedChars = 0;

  for (const original of results) {
    const separator = included.length > 0 ? "\n\n" : "";
    const prefix = `[${included.length + 1}] ${original.topic_key ?? ""}\n${original.title ?? ""}\n`;
    const contentBudget =
      charBudget - usedChars - separator.length - prefix.length;
    const fitted = fitContent(original.content ?? "", contentBudget, terms);
    if (!fitted) break;
    usedChars += separator.length + prefix.length + fitted.content.length;
    included.push({
      ...original,
      content: fitted.content,
      truncated: fitted.truncated,
    });
  }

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
