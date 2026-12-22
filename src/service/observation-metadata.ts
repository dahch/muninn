/**
 * Observation importance and expiry helpers shared by the CLI, MCP, library
 * saves and the retrieval surfaces.
 *
 * Importance is an integer from 1 (low) to 5 (high) and defaults to 3, which is
 * the neutral point for search ranking. `expiresAt` is stored as an ISO UTC
 * timestamp; `ttl` is a CLI convenience duration (`30d`, `12h`, `45m`) resolved
 * against an injectable clock so tests stay deterministic.
 */
import { resolveAsOf, resolveNow, timestampMillis } from "./as-of.js";

export const DEFAULT_OBSERVATION_IMPORTANCE = 3;
export const MIN_OBSERVATION_IMPORTANCE = 1;
export const MAX_OBSERVATION_IMPORTANCE = 5;

const TTL_PATTERN = /^(\d+)([dhm])$/i;
const INTEGER_PATTERN = /^[+-]?\d+$/;

export function resolveObservationImportance(
  value: unknown,
  label = "importance"
): number {
  if (
    value === undefined ||
    value === null ||
    (typeof value === "string" && value.trim() === "")
  ) {
    return DEFAULT_OBSERVATION_IMPORTANCE;
  }
  if (typeof value === "boolean") {
    throw new Error(
      `${label} must be an integer between ${MIN_OBSERVATION_IMPORTANCE} and ${MAX_OBSERVATION_IMPORTANCE}`
    );
  }
  let parsed: number;
  if (typeof value === "number") {
    parsed = value;
  } else if (typeof value === "string") {
    const trimmed = value.trim();
    if (!INTEGER_PATTERN.test(trimmed)) {
      throw new Error(
        `${label} must be an integer between ${MIN_OBSERVATION_IMPORTANCE} and ${MAX_OBSERVATION_IMPORTANCE}`
      );
    }
    parsed = Number(trimmed);
  } else {
    throw new Error(
      `${label} must be an integer between ${MIN_OBSERVATION_IMPORTANCE} and ${MAX_OBSERVATION_IMPORTANCE}`
    );
  }
  if (
    !Number.isInteger(parsed) ||
    parsed < MIN_OBSERVATION_IMPORTANCE ||
    parsed > MAX_OBSERVATION_IMPORTANCE
  ) {
    throw new Error(
      `${label} must be an integer between ${MIN_OBSERVATION_IMPORTANCE} and ${MAX_OBSERVATION_IMPORTANCE} (got ${String(value)})`
    );
  }
  return parsed;
}

export function parseTtlDuration(value: unknown, label = "ttl"): number {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${label} must be a duration like 30d, 12h or 45m`);
  }
  const match = TTL_PATTERN.exec(value.trim());
  if (!match) {
    throw new Error(`${label} must use <number><d|h|m> (e.g. 30d, 12h, 45m)`);
  }
  const quantity = Number(match[1]);
  if (!Number.isFinite(quantity) || quantity <= 0) {
    throw new Error(`${label} must be a positive duration`);
  }
  const unit = match[2].toLowerCase();
  const unitMs =
    unit === "d" ? 86_400_000 : unit === "h" ? 3_600_000 : 3_600_000 / 60;
  return quantity * unitMs;
}

export interface ResolveExpiresAtInput {
  expiresAt?: string | null;
  expires_at?: string | null;
  ttl?: string | null;
  now?: number | Date | string | null;
}

export interface ResolveExpiresAtLabels {
  expiresAt?: string;
  ttl?: string;
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * Resolves `expiresAt`/`expires_at` or `ttl` into one canonical ISO UTC string.
 * Supplying both `expiresAt` and `ttl` is an error; an absent value means the
 * observation never expires. Calendar dates are validated strictly (2026-02-30
 * is rejected) and date-only inputs resolve to midnight UTC.
 */
export function resolveExpiresAt(
  input: ResolveExpiresAtInput,
  labels: ResolveExpiresAtLabels = {}
): string | null {
  const expiresLabel = labels.expiresAt ?? "expiresAt";
  const ttlLabel = labels.ttl ?? "ttl";
  const rawExpires =
    input.expiresAt !== undefined && input.expiresAt !== null
      ? input.expiresAt
      : input.expires_at;
  const hasExpires = nonEmptyString(rawExpires);
  const hasTtl = nonEmptyString(input.ttl);

  if (hasExpires && hasTtl) {
    throw new Error(
      `${expiresLabel} and ${ttlLabel} are mutually exclusive; pass only one`
    );
  }
  if (hasExpires) {
    if (typeof rawExpires !== "string") {
      throw new Error(`${expiresLabel} must be an ISO date or timestamp string`);
    }
    const resolved = resolveAsOf(rawExpires.trim(), expiresLabel);
    if (!Number.isFinite(resolved.ms)) {
      throw new Error(`Invalid ${expiresLabel} value`);
    }
    return new Date(resolved.ms).toISOString();
  }
  if (hasTtl) {
    const duration = parseTtlDuration(input.ttl, ttlLabel);
    const nowMs = resolveNow(input.now, Date.now(), "now");
    return new Date(nowMs + duration).toISOString();
  }
  return null;
}

/** True when an observation's `expires_at` is at or before `nowMs`. */
export function isObservationExpired(
  expiresAt: string | null | undefined,
  nowMs: number
): boolean {
  if (!expiresAt) return false;
  const expiresMs = timestampMillis(expiresAt);
  if (!Number.isFinite(expiresMs) || expiresMs <= 0) return false;
  return expiresMs <= nowMs;
}

/**
 * SQL predicate that keeps only non-expired rows (`expires_at IS NULL` or in
 * the future). Malformed timestamps are kept rather than silently hidden.
 */
export function observationNotExpiredClause(
  column: string,
  nowMs: number
): { clause: string; params: number[] } {
  const seconds = Math.floor(nowMs / 1000);
  return {
    clause: `(${column} IS NULL OR strftime('%s', ${column}) IS NULL OR CAST(strftime('%s', ${column}) AS INTEGER) > ?)`,
    params: [seconds],
  };
}
