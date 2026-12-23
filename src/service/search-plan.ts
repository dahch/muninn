/**
 * Query planning for memory search.
 *
 * FTS5 is a lexical engine and its default `MATCH` semantics are a conjunction:
 * `"a" "b"` only matches documents that contain both terms. Agents ask in
 * natural language, so a strict conjunction silently returns nothing for most
 * real questions. The planner therefore produces two tiers over the same FTS
 * table:
 *
 * - `exact`: every term, as written (the historical behavior). Preserved so
 *   path, symbol and phrase queries keep their precision.
 * - `broad`: the same terms joined with OR and prefix-expanded, used only to
 *   fill a result set that the exact tier could not complete.
 *
 * Ranking stays deterministic: exact-tier rows keep their BM25 order and broad
 * rows are appended after them, so a caller never sees a weaker match ranked
 * above a complete one. Fuzzy (trigram) recovery is a separate tier owned by the
 * storage migration, not by this planner.
 */
export interface SearchPlan {
  /** Conjunction of every term, exactly as the historical sanitizer produced. */
  exact: string;
  /** Disjunction of the same terms with prefix expansion. */
  broad: string;
  /** Normalized terms, in query order, used for snippets and entity boosts. */
  terms: string[];
  /** True when the query has more than one term. */
  multiTerm: boolean;
}

const QUOTED_OR_WORD = /"([^"]*)"|(\S+)/g;
export const MAX_SEARCH_TERMS = 12;

const CAP_STOPWORDS = new Set([
  "a",
  "an",
  "and",
  "any",
  "are",
  "as",
  "at",
  "be",
  "been",
  "being",
  "but",
  "by",
  "can",
  "could",
  "did",
  "do",
  "does",
  "doing",
  "for",
  "from",
  "had",
  "has",
  "have",
  "having",
  "he",
  "her",
  "here",
  "hers",
  "herself",
  "him",
  "himself",
  "his",
  "how",
  "i",
  "if",
  "in",
  "into",
  "is",
  "it",
  "its",
  "itself",
  "just",
  "many",
  "me",
  "more",
  "most",
  "much",
  "my",
  "myself",
  "no",
  "nor",
  "not",
  "now",
  "of",
  "on",
  "once",
  "only",
  "or",
  "other",
  "our",
  "ours",
  "ourselves",
  "out",
  "over",
  "own",
  "same",
  "she",
  "should",
  "so",
  "some",
  "such",
  "than",
  "that",
  "the",
  "their",
  "theirs",
  "them",
  "themselves",
  "then",
  "there",
  "these",
  "they",
  "this",
  "those",
  "through",
  "to",
  "too",
  "under",
  "until",
  "up",
  "us",
  "very",
  "was",
  "we",
  "were",
  "what",
  "when",
  "where",
  "which",
  "while",
  "who",
  "whom",
  "why",
  "will",
  "with",
  "would",
  "you",
  "your",
  "yours",
  "yourself",
  "yourselves",
]);

function normalizeSearchText(value: string): string {
  return value
    .trim()
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLocaleLowerCase();
}

function isEdgeCharacter(char: string): boolean {
  return /[\p{L}\p{N}_\-/#@]/u.test(char);
}

function trimEdgePunctuation(value: string): string {
  const chars = Array.from(value);
  let start = 0;
  let end = chars.length;
  while (start < end && !isEdgeCharacter(chars[start]!)) start += 1;
  while (end > start && !isEdgeCharacter(chars[end - 1]!)) end -= 1;
  return chars.slice(start, end).join("");
}

function isProtectedSearchTerm(term: string): boolean {
  if (!/[\p{L}\p{N}]/u.test(term)) return false;
  if (term.includes("://") || term.startsWith("www.")) return true;
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(term)) return true;
  if (term.startsWith("#") && /[\p{L}\p{N}]/u.test(term.slice(1))) {
    return true;
  }
  if (term.startsWith("@") && /[\p{L}\p{N}]/u.test(term.slice(1))) {
    return true;
  }
  if (/[\p{L}\p{N}][&+][\p{L}\p{N}]/u.test(term)) return true;
  if (/[\p{L}]['’`][\p{L}]/u.test(term)) return true;
  return (
    /[\p{L}\p{N}][_./\\-]/u.test(term) ||
    /[_./\\-][\p{L}\p{N}]/u.test(term)
  );
}

function normalizeTermPieces(raw: string, minLength: number): string[] {
  const base = normalizeSearchText(raw);
  const trimmed = trimEdgePunctuation(base);
  if (!trimmed || !/[\p{L}\p{N}]/u.test(trimmed)) return [];
  if (isProtectedSearchTerm(trimmed)) {
    return Array.from(trimmed).length >= minLength ? [trimmed] : [];
  }
  return trimmed
    .split(/[^\p{L}\p{N}]+/u)
    .filter(
      (part) =>
        part.length > 0 &&
        Array.from(part).length >= minLength &&
        /[\p{L}\p{N}]/u.test(part)
    );
}

function normalizeQuotedPhrase(raw: string): string {
  const pieces = raw
    .split(/\s+/)
    .flatMap((word) => normalizeTermPieces(word, 1));
  const phrase = pieces.join(" ").trim();
  if (!phrase || Array.from(phrase).length <= 1) return "";
  if (!/[\p{L}\p{N}]/u.test(phrase)) return "";
  return phrase;
}

/**
 * Extract normalized words from a query without FTS syntax. Quoted phrases stay
 * single terms (their inner spaces are meaningful), wildcards are removed,
 * diacritics/punctuation are normalized, empty or one-character terms are
 * dropped, duplicates collapse, and at most {@link MAX_SEARCH_TERMS} terms are
 * kept in appearance order.
 */
export function extractSearchTerms(query: string): string[] {
  if (typeof query !== "string") return [];
  const terms: string[] = [];
  const seen = new Set<string>();
  const push = (value: string): void => {
    const normalized = value.trim();
    if (!normalized || Array.from(normalized).length <= 1) return;
    if (!/[\p{L}\p{N}]/u.test(normalized)) return;
    if (seen.has(normalized)) return;
    seen.add(normalized);
    terms.push(normalized);
  };

  let match: RegExpExecArray | null;
  QUOTED_OR_WORD.lastIndex = 0;
  while ((match = QUOTED_OR_WORD.exec(query)) !== null) {
    if (match[1] !== undefined) {
      const phrase = normalizeQuotedPhrase(match[1]);
      if (phrase) push(phrase);
    } else if (match[2] !== undefined) {
      for (const piece of normalizeTermPieces(match[2], 2)) {
        push(piece);
      }
    }
  }
  if (terms.length <= MAX_SEARCH_TERMS) return terms;
  return terms
    .map((term, index) => ({
      term,
      index,
      stopword: CAP_STOPWORDS.has(term),
    }))
    .sort((left, right) => {
      if (left.stopword !== right.stopword) return left.stopword ? 1 : -1;
      return right.index - left.index;
    })
    .slice(0, MAX_SEARCH_TERMS)
    .sort((left, right) => left.index - right.index)
    .map((entry) => entry.term);
}

function quote(term: string): string {
  return `"${term.replace(/"/g, "")}"`;
}

/**
 * Build the two-tier plan for a query, or `null` when nothing searchable
 * remains. `exact` is the historical `sanitizeFtsQuery` output, passed in by the
 * caller so the escaping rules stay in exactly one place.
 */
export function planSearchQuery(query: string, exact: string): SearchPlan | null {
  if (!exact) return null;
  const terms = extractSearchTerms(query);
  if (terms.length === 0) return null;
  const broad = terms.map((term) => `${quote(term)}*`).join(" OR ");
  return {
    exact,
    broad,
    terms,
    multiTerm: terms.length > 1,
  };
}
