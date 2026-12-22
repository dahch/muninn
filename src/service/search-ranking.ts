/**
 * Explainable, deterministic ranking for `memory search` / `muninn_search`.
 *
 * BM25 is a strong lexical signal but it ignores two things users care about:
 * a query that names a topic key should surface that key's entry, and an
 * active entry updated recently is usually more relevant than an equally
 * lexical entry from months ago. The final score is a documented linear
 * combination:
 *
 *   score = BM25_WEIGHT * normalizedBm25
 *         + topicKeyBoost(query, topic_key)
 *         + recencyFactor(updated_at, now, halfLifeDays)
 *         + entityBoost (when the row is linked to an entity named in the query)
 *         + importanceBoost (importanceWeight * (importance - 3) / 2)
 *
 * `normalizedBm25` maps raw SQLite FTS5 `bm25()` ranks (lower is better) onto
 * [0, 1] per candidate set: best = 1, worst = 0. `topicKeyBoost` is
 * `TOPIC_KEY_EXACT_BOOST` when the normalized query equals the normalized key,
 * `TOPIC_KEY_SEGMENT_BOOST` when it equals one exact dot/slash/colon-separated
 * segment of the key, and 0 otherwise. `recencyFactor` is an exponential decay
 * with the configured half-life in days:
 *
 *   recencyFactor = RECENCY_MAX_BOOST * 2^(-ageDays / halfLifeDays)
 *
 * where ageDays is `max(0, now - updated_at)` (future timestamps clamp to 0).
 * Importance is an integer 1..5 with 3 as the neutral default, so importance 3
 * contributes 0; 5 adds +weight and 1 subtracts -weight. Ties are broken by
 * ascending observation id so the order never depends on SQLite row order or
 * insertion timing.
 *
 * All weights and defaults live in this module and are exported so tests,
 * docs and future tuning have a single source of truth.
 */
import { timestampMillis } from "./as-of.js";

/** Default recency half-life advertised by `--recency-half-life` (90 days). */
export const DEFAULT_RECENCY_HALF_LIFE_DAYS = 90;
/** Milliseconds in one day; exposed for computing deterministic recency tests. */
export const MS_PER_DAY = 86_400_000;

/** Weight applied to the normalized BM25 component (currently unit weight). */
export const BM25_WEIGHT = 1;
/** Boost when the normalized query equals the complete normalized topic key. */
export const TOPIC_KEY_EXACT_BOOST = 0.5;
/** Boost when the normalized query equals one exact segment of the topic key. */
export const TOPIC_KEY_SEGMENT_BOOST = 0.35;
/** Maximum recency contribution (fresh entry at `now`). */
export const RECENCY_MAX_BOOST = 0.25;
/** Existing bonus when an observation links an entity named in the query. */
export const ENTITY_BOOST = 0.25;
/**
 * Default weight for observation importance: multiplies (importance - 3) / 2,
 * so importance 3 is neutral, 5 adds +0.15 and 1 subtracts -0.15.
 */
export const DEFAULT_IMPORTANCE_WEIGHT = 0.15;

export type TopicKeyMatchKind = "exact" | "segment" | "none";

export interface TopicKeyMatch {
  boost: number;
  kind: TopicKeyMatchKind;
}

export interface RankedComponents {
  /** Normalized BM25 in [0, 1]; 1 is the best lexical match in the page. */
  bm25: number;
  /** Topic-key exact/segment boost added to the score. */
  keyBoost: number;
  /** Recency boost already scaled by RECENCY_MAX_BOOST and the decay curve. */
  recencyFactor: number;
  /** Entity-link bonus (0 unless the entity boost applied). */
  entityBoost: number;
  /** Importance contribution: importanceWeight * (importance - 3) / 2. */
  importanceBoost: number;
  /** Final explainable score: higher is better. */
  score: number;
}

export interface RankingCandidate {
  id: string;
  /** Raw FTS5 bm25() rank (lower is better) or a tier-synthetic rank. */
  rank: number;
  topic_key?: string | null;
  updated_at?: string | null;
  created_at?: string | null;
  /** True when an observation-linked entity is named in the query. */
  entityBoosted?: boolean;
  /** Observation importance in 1..5; defaults to 3 (neutral). */
  importance?: number | null;
}

export interface RankingOptions {
  query: string;
  /** Clock used for recency, in epoch milliseconds (injected for tests). */
  nowMs: number;
  recencyHalfLifeDays: number;
  /** Weight for (importance - 3) / 2; defaults to DEFAULT_IMPORTANCE_WEIGHT. */
  importanceWeight?: number | null;
}

export function resolveImportanceWeight(
  value: number | null | undefined
): number {
  if (value === undefined || value === null) {
    return DEFAULT_IMPORTANCE_WEIGHT;
  }
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new Error(
      "importanceWeight must be a non-negative number (e.g. --importance-weight 0.15)"
    );
  }
  return value;
}

export function computeImportanceBoost(
  importance: number | null | undefined,
  weight: number
): number {
  const level =
    typeof importance === "number" && Number.isFinite(importance)
      ? importance
      : 3;
  return weight * ((level - 3) / 2);
}

export function resolveRecencyHalfLifeDays(
  value: number | null | undefined
): number {
  if (value === undefined || value === null) {
    return DEFAULT_RECENCY_HALF_LIFE_DAYS;
  }
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new Error(
      "recencyHalfLifeDays must be a positive number of days (e.g. --recency-half-life 90)"
    );
  }
  return value;
}

function normalizeTopicKeyText(value: string): string {
  return value.trim().toLocaleLowerCase();
}

/**
 * Canonical form for exact/segment comparison: whitespace and dot/colon/slash/
 * underscore/hyphen separators all collapse to a single dot. This makes
 * `style modules`, `style-modules` and `style_modules` match the key
 * `style.modules` without loosening the match to fuzzy substrings.
 */
function canonicalTopicKeyText(value: string): string {
  return normalizeTopicKeyText(value)
    .replace(/[.:/_\-\s]+/g, ".")
    .replace(/^\.+|\.+$/g, "");
}

function topicKeySegments(topicKey: string): string[] {
  return canonicalTopicKeyText(topicKey).split(".").filter(Boolean);
}

/**
 * Classify how a query matches a topic key. Both sides are case-folded and
 * separator-canonicalized; key segments are the canonical dot-separated parts.
 */
export function matchTopicKey(
  query: string,
  topicKey: string | null | undefined
): TopicKeyMatch {
  if (typeof query !== "string" || typeof topicKey !== "string") {
    return { boost: 0, kind: "none" };
  }
  const key = canonicalTopicKeyText(topicKey);
  if (!key) return { boost: 0, kind: "none" };
  const queryCanonical = canonicalTopicKeyText(query);
  if (!queryCanonical) return { boost: 0, kind: "none" };
  if (queryCanonical === key) {
    return { boost: TOPIC_KEY_EXACT_BOOST, kind: "exact" };
  }
  if (topicKeySegments(topicKey).includes(queryCanonical)) {
    return { boost: TOPIC_KEY_SEGMENT_BOOST, kind: "segment" };
  }
  return { boost: 0, kind: "none" };
}

export function topicKeyBoost(
  query: string,
  topicKey: string | null | undefined
): number {
  return matchTopicKey(query, topicKey).boost;
}

/**
 * Normalize raw BM25 ranks (lower is better) onto [0, 1] where 1 is the best
 * candidate. A single candidate or a tie-set normalizes to 1 for every row.
 */
export function normalizeBm25Scores(
  rawRanks: ReadonlyArray<number>
): number[] {
  if (rawRanks.length === 0) return [];
  const finiteRanks = rawRanks.map((rank) =>
    Number.isFinite(rank) ? rank : 0
  );
  const best = Math.min(...finiteRanks);
  const worst = Math.max(...finiteRanks);
  if (best === worst) return finiteRanks.map(() => 1);
  return finiteRanks.map((rank) => (worst - rank) / (worst - best));
}

/**
 * Pure exponential decay factor in (0, 1] for a timestamp relative to `nowMs`.
 * Invalid/missing timestamps yield 0 (no recency credit).
 */
export function recencyDecay(
  updatedAt: string | number | null | undefined,
  nowMs: number,
  recencyHalfLifeDays: number
): number {
  const updatedMs =
    typeof updatedAt === "number" ? updatedAt : timestampMillis(updatedAt);
  if (!Number.isFinite(updatedMs) || updatedMs <= 0) return 0;
  const halfLife = resolveRecencyHalfLifeDays(recencyHalfLifeDays);
  const ageMs = Math.max(0, nowMs - updatedMs);
  return 2 ** (-ageMs / (halfLife * MS_PER_DAY));
}

/** Recency contribution added to the final score (scaled decay factor). */
export function computeRecencyFactor(
  updatedAt: string | number | null | undefined,
  nowMs: number,
  recencyHalfLifeDays: number
): number {
  return recencyDecay(updatedAt, nowMs, recencyHalfLifeDays) * RECENCY_MAX_BOOST;
}

/**
 * Rank candidates deterministically: compute the explainable components, sort
 * by descending score, then ascending id. The returned objects preserve every
 * input field and add `bm25`, `keyBoost`, `recencyFactor`, `entityBoost` and
 * `score`.
 */
export function rankSearchCandidates<T extends RankingCandidate>(
  candidates: ReadonlyArray<T>,
  options: RankingOptions
): Array<T & RankedComponents> {
  const halfLife = resolveRecencyHalfLifeDays(options.recencyHalfLifeDays);
  const importanceWeight = resolveImportanceWeight(options.importanceWeight);
  const normalized = normalizeBm25Scores(candidates.map((row) => row.rank));
  const ranked = candidates.map((candidate, index) => {
    const bm25 = normalized[index] ?? 0;
    const keyBoost = topicKeyBoost(options.query, candidate.topic_key);
    const recencyFactor = computeRecencyFactor(
      candidate.updated_at ?? candidate.created_at,
      options.nowMs,
      halfLife
    );
    const entityBoost = candidate.entityBoosted ? ENTITY_BOOST : 0;
    const importanceBoost = computeImportanceBoost(
      candidate.importance,
      importanceWeight
    );
    const score =
      BM25_WEIGHT * bm25 +
      keyBoost +
      recencyFactor +
      entityBoost +
      importanceBoost;
    return {
      ...candidate,
      bm25,
      keyBoost,
      recencyFactor,
      entityBoost,
      importanceBoost,
      score,
    };
  });
  ranked.sort((left, right) => {
    if (right.score !== left.score) return right.score - left.score;
    if (left.id === right.id) return 0;
    return left.id < right.id ? -1 : 1;
  });
  return ranked;
}
