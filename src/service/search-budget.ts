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

interface FittedContent {
  content: string;
  truncated: boolean;
}

interface ContentUnit {
  text: string;
  chunkIndex: number;
  kind: "paragraph" | "message";
  order: number;
}

const MAX_UNIT_CHARS = 240;
const MIN_PARTIAL_CHARS = 16;

function splitSentences(text: string): string[] {
  const sentences: string[] = [];
  for (const rawLine of text.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    let start = 0;
    for (let index = 0; index < line.length; index += 1) {
      const char = line[index];
      if (char !== "." && char !== "!" && char !== "?") continue;
      let end = index + 1;
      while (
        end < line.length &&
        ".!?\"'”’)]}".includes(line[end] ?? "")
      ) {
        end += 1;
      }
      if (end < line.length && !/\s/.test(line[end] ?? "")) continue;
      const sentence = line.slice(start, end).trim();
      if (sentence) sentences.push(sentence);
      start = end;
      index = end - 1;
    }
    const tail = line.slice(start).trim();
    if (tail) sentences.push(tail);
  }
  return sentences;
}

function splitOverlongSentence(sentence: string): string[] {
  const trimmed = sentence.trim();
  if (!trimmed) return [];
  if (trimmed.length <= MAX_UNIT_CHARS) return [trimmed];
  const pieces: string[] = [];
  let rest = trimmed;
  while (rest.length > MAX_UNIT_CHARS) {
    const piece = cutAtWordBoundary(rest, MAX_UNIT_CHARS).trim();
    if (!piece) break;
    pieces.push(piece);
    rest = rest.slice(piece.length).trimStart();
  }
  if (rest) pieces.push(rest);
  return pieces;
}

function splitChunkTextIntoUnits(text: string): string[] {
  const roleMatch = MESSAGE_ROLE.exec(text);
  const prefix = roleMatch ? roleMatch[0].trim() : "";
  const body = roleMatch ? text.slice(roleMatch[0].length) : text;
  const sentences = splitSentences(body);
  const unitTexts: string[] = [];
  if (prefix) {
    if (sentences.length === 0) {
      unitTexts.push(prefix);
    } else {
      const first = sentences[0] ?? "";
      unitTexts.push(first ? `${prefix} ${first}` : prefix);
      for (let index = 1; index < sentences.length; index += 1) {
        const sentence = sentences[index];
        if (sentence) unitTexts.push(sentence);
      }
    }
  } else {
    for (const sentence of sentences) unitTexts.push(sentence);
  }
  return unitTexts.flatMap((unit) => splitOverlongSentence(unit));
}

function splitContentIntoUnits(content: string): ContentUnit[] {
  const chunks = splitIntoChunks(content);
  const units: ContentUnit[] = [];
  for (const chunk of chunks) {
    for (const text of splitChunkTextIntoUnits(chunk.text)) {
      units.push({
        text,
        chunkIndex: chunk.index,
        kind: chunk.kind,
        order: units.length,
      });
    }
  }
  return units;
}

function unitJoiner(previous: ContentUnit, next: ContentUnit): string {
  if (previous.chunkIndex === next.chunkIndex) return " ";
  return previous.kind === "message" && next.kind === "message" ? "\n" : "\n\n";
}

class SelectedIndex {
  private readonly tree: number[];
  private count = 0;

  constructor(private readonly size: number) {
    this.tree = new Array<number>(size + 1).fill(0);
  }

  add(index: number): void {
    this.count += 1;
    for (
      let position = index + 1;
      position <= this.size;
      position += position & -position
    ) {
      this.tree[position] = (this.tree[position] ?? 0) + 1;
    }
  }

  private prefixSum(index: number): number {
    let total = 0;
    for (
      let position = index + 1;
      position > 0;
      position -= position & -position
    ) {
      total += this.tree[position] ?? 0;
    }
    return total;
  }

  private kth(k: number): number {
    let index = 0;
    let bit = 1;
    while ((bit << 1) <= this.size) bit <<= 1;
    for (; bit > 0; bit >>= 1) {
      const next = index + bit;
      if (next <= this.size && (this.tree[next] ?? 0) < k) {
        index = next;
        k -= this.tree[next] ?? 0;
      }
    }
    return index;
  }

  predecessorOf(index: number): number {
    const before = index > 0 ? this.prefixSum(index - 1) : 0;
    return before > 0 ? this.kth(before) : -1;
  }

  successorOf(index: number): number {
    const before = index > 0 ? this.prefixSum(index - 1) : 0;
    return this.count > before ? this.kth(before + 1) : -1;
  }
}

function separatorDelta(
  units: ContentUnit[],
  selected: SelectedIndex,
  index: number
): number {
  const previous = selected.predecessorOf(index);
  const next = selected.successorOf(index);
  let delta = 0;
  if (previous !== -1) {
    delta += unitJoiner(units[previous]!, units[index]!).length;
  }
  if (next !== -1) {
    delta += unitJoiner(units[index]!, units[next]!).length;
  }
  if (previous !== -1 && next !== -1) {
    delta -= unitJoiner(units[previous]!, units[next]!).length;
  }
  return delta;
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
      const leftScored = left.score > 0;
      const rightScored = right.score > 0;
      if (leftScored !== rightScored) return leftScored ? -1 : 1;
      if (leftScored && rightScored) {
        const leftLength = Math.max(1, units[left.index]!.text.length);
        const rightLength = Math.max(1, units[right.index]!.text.length);
        const densityDiff =
          left.score * rightLength - right.score * leftLength;
        if (densityDiff !== 0) return -densityDiff;
        if (left.score !== right.score) return right.score - left.score;
      }
      return left.order - right.order;
    });
}

function joinSelectedUnits(
  units: ContentUnit[],
  selected: Map<number, string>
): string {
  const keys = [...selected.keys()].sort((left, right) => left - right);
  let body = "";
  let previous: ContentUnit | null = null;
  for (const key of keys) {
    const unit = units[key];
    const text = selected.get(key) ?? "";
    if (!unit || !text) continue;
    if (previous) body += unitJoiner(previous, unit);
    body += text;
    previous = unit;
  }
  return body.trimEnd();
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
  const units = splitContentIntoUnits(original);
  if (units.length === 0) return null;
  const scores = units.map((unit) => scoreChunk(unit.text, terms));
  const prioritized = prioritizedUnits(units, scores);
  const selectedIndex = new SelectedIndex(units.length);
  const selected = new Map<number, string>();
  let currentLength = 0;
  for (const entry of prioritized) {
    const unit = units[entry.index]!;
    const sepDelta = separatorDelta(units, selectedIndex, entry.index);
    if (currentLength + sepDelta + unit.text.length <= available) {
      selected.set(entry.index, unit.text);
      selectedIndex.add(entry.index);
      currentLength += sepDelta + unit.text.length;
      continue;
    }
    const room = available - currentLength - sepDelta;
    if (room < MIN_PARTIAL_CHARS) continue;
    const piece = cutChunkToFit(unit.text, room, terms);
    if (!piece) continue;
    selected.set(entry.index, piece);
    selectedIndex.add(entry.index);
    currentLength += sepDelta + piece.length;
  }
  if (selected.size === 0) return null;
  let body = joinSelectedUnits(units, selected);
  if (!body) return null;
  if (body.length + suffix.length > maxChars) {
    body = cutChunkToFit(body, Math.max(0, maxChars - suffix.length), terms);
    if (!body) return null;
  }
  return { content: `${body}${suffix}`, truncated: true };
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
    chars += renderBudgetEntry(result, index).length;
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
    SEARCH_TRUNCATION_MARKER.length + 1 + 16,
    minTokens * 4
  );

  const candidates: BudgetCandidate[] = [];
  results.forEach((result, order) => {
    const content = String(result.content ?? "");
    if (!content.trim()) return;
    candidates.push({
      result,
      order,
      content,
      contentLength: content.length,
      minChars: Math.min(content.length, minQuotaChars),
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
        renderBudgetPrefix(candidates[index].result, index).length +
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
    overheadChars += renderBudgetPrefix(candidate.result, index).length;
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
      separator.length + prefix.length + fitted.content.length;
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
