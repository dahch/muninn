/**
 * Temporal state ("as-of") helpers and shared timestamp parsing.
 *
 * An as-of query reconstructs the knowledge state at an instant `T` from the
 * append-only observation rows. SQLite stores `created_at`/`updated_at` at
 * second granularity (`YYYY-MM-DD HH:MM:SS` UTC, or imported ISO 8601), so all
 * comparisons use whole timestamp seconds; when two rows share a second, chain
 * order falls back to `rowid` (the append order). See DESIGN.md §2.
 */
export interface ResolvedAsOf {
  /** Canonical string echoed in `--json` and MCP results. */
  asOf: string;
  /** Epoch milliseconds of T. */
  ms: number;
  /** Whole epoch seconds of T (the comparison granularity). */
  seconds: number;
  /** UTC SQLite datetime string used in SQL predicates. */
  sqlite: string;
}

const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_TIMESTAMP =
  /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(Z|z|[+-]\d{2}:?\d{2})?$/;

/** Parse a database or ISO timestamp into epoch millis (0 when invalid). */
export function timestampMillis(value: string | null | undefined): number {
  if (!value) return 0;
  const text = String(value).trim();
  if (!text) return 0;
  const withT = text.includes("T") ? text : text.replace(" ", "T");
  const withZone = /[zZ]|[+-]\d{2}:?\d{2}$/.test(withT) ? withT : `${withT}Z`;
  const parsed = Date.parse(withZone);
  return Number.isFinite(parsed) ? parsed : 0;
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function invalidValue(label: string, raw: unknown): Error {
  const shown =
    typeof raw === "string" ? JSON.stringify(raw) : String(raw ?? "");
  return new Error(
    `Invalid ${label} value ${shown}: expected YYYY-MM-DD or an ISO 8601 timestamp (e.g. 2026-01-15 or 2026-01-15T12:00:00Z)`
  );
}

function parseStrictTimestampString(
  raw: string,
  label: string
): { ms: number; canonical: string } | null {
  const dateOnly = DATE_ONLY.exec(raw);
  if (dateOnly) {
    const year = Number(dateOnly[1]);
    const month = Number(dateOnly[2]);
    const day = Number(dateOnly[3]);
    if (
      month < 1 ||
      month > 12 ||
      day < 1 ||
      day > daysInMonth(year, month)
    ) {
      throw invalidValue(label, raw);
    }
    const ms = Date.UTC(year, month - 1, day, 0, 0, 0, 0);
    return { ms, canonical: raw };
  }

  const iso = ISO_TIMESTAMP.exec(raw);
  if (!iso) return null;
  const year = Number(iso[1]);
  const month = Number(iso[2]);
  const day = Number(iso[3]);
  const hour = Number(iso[4]);
  const minute = Number(iso[5]);
  const second = iso[6] !== undefined ? Number(iso[6]) : 0;
  const fraction = iso[7] ?? "";
  const milliseconds = fraction
    ? Number(`${fraction}000`.slice(0, 3))
    : 0;
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > daysInMonth(year, month) ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  ) {
    throw invalidValue(label, raw);
  }

  let offsetMinutes = 0;
  const zone = iso[8];
  if (zone && zone !== "Z" && zone !== "z") {
    const sign = zone.startsWith("-") ? -1 : 1;
    const digits = zone.slice(1).replace(":", "");
    const offsetHours = Number(digits.slice(0, 2));
    const offsetMins = Number(digits.slice(2, 4));
    if (offsetHours > 23 || offsetMins > 59) {
      throw invalidValue(label, raw);
    }
    offsetMinutes = sign * (offsetHours * 60 + offsetMins);
  }
  const ms =
    Date.UTC(year, month - 1, day, hour, minute, second, milliseconds) -
    offsetMinutes * 60_000;
  return { ms, canonical: raw };
}

/**
 * Resolve an `--as-of` / `asOf` value into epoch millis and SQLite formats.
 * Date-only inputs are interpreted as 00:00:00 UTC of that day; ISO inputs
 * without a zone are treated as UTC. Invalid calendar dates (e.g. 2026-02-30)
 * throw a clear error instead of being normalized by `Date.parse`.
 */
export function resolveAsOf(value: unknown, label = "--as-of"): ResolvedAsOf {
  let ms: number;
  let canonical: string;
  if (value instanceof Date) {
    ms = value.getTime();
    if (!Number.isFinite(ms)) throw invalidValue(label, value);
    canonical = new Date(ms).toISOString();
  } else if (typeof value === "number") {
    ms = value;
    if (!Number.isFinite(ms)) throw invalidValue(label, value);
    canonical = new Date(ms).toISOString();
  } else if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) throw invalidValue(label, value);
    const parsed = parseStrictTimestampString(trimmed, label);
    if (!parsed) throw invalidValue(label, value);
    ms = parsed.ms;
    canonical = parsed.canonical;
    if (!Number.isFinite(ms)) throw invalidValue(label, value);
  } else {
    throw invalidValue(label, value);
  }
  const seconds = Math.floor(ms / 1000);
  const sqlite = new Date(seconds * 1000)
    .toISOString()
    .slice(0, 19)
    .replace("T", " ");
  return { asOf: canonical, ms, seconds, sqlite };
}

/** Resolve an injected clock (`now`) into epoch millis. */
export function resolveNow(
  value: unknown,
  fallback: number = Date.now(),
  label = "now"
): number {
  if (value === undefined || value === null) return fallback;
  if (value instanceof Date) {
    const ms = value.getTime();
    if (!Number.isFinite(ms)) throw invalidValue(label, value);
    return ms;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw invalidValue(label, value);
    return value;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) throw invalidValue(label, value);
    const parsed = parseStrictTimestampString(trimmed, label);
    if (!parsed) throw invalidValue(label, value);
    return parsed.ms;
  }
  throw invalidValue(label, value);
}

export interface TemporalRow {
  status?: string | null;
  superseded_by?: string | null;
  created_at?: string | null;
  updated_at?: string | null;
  /** Selected by {@link successorCreatedAtExpr} when querying as-of state. */
  successor_created_at?: string | null;
}

/** True when the row was created at or before T. */
export function observationExistsAt(row: TemporalRow, asOfMs: number): boolean {
  const created = timestampMillis(row.created_at);
  return created > 0 && created <= asOfMs;
}

/**
 * True when the row existed at T and had not been superseded at T: it has no
 * successor, or its successor was created after T. A dangling successor id
 * carries no timestamp and counts as still current, matching the SQL predicate.
 */
export function observationActiveAt(row: TemporalRow, asOfMs: number): boolean {
  if (!observationExistsAt(row, asOfMs)) return false;
  if (!row.superseded_by) {
    return row.status === "active";
  }
  if (row.successor_created_at !== undefined) {
    const successorMs = timestampMillis(row.successor_created_at);
    if (successorMs > 0) return successorMs > asOfMs;
    // Missing/dangling successor: no supersession time is known.
    return true;
  }
  return row.status === "active";
}

export function temporalStatusAt(
  row: TemporalRow,
  asOfMs: number
): { active: boolean; status: "active" | "superseded"; superseded_by: string | null } {
  const active = observationActiveAt(row, asOfMs);
  return {
    active,
    status: active ? "active" : "superseded",
    superseded_by: active ? null : (row.superseded_by ?? null),
  };
}

/** SQL predicate for rows created at or before T (alias may be ""). */
export function asOfExistsClause(
  alias: string,
  seconds: number
): { clause: string; params: number[] } {
  const prefix = alias ? `${alias}.` : "";
  return {
    clause: `(${prefix}created_at IS NOT NULL AND CAST(strftime('%s', ${prefix}created_at) AS INTEGER) <= ?)`,
    params: [seconds],
  };
}

/**
 * SQL predicate equivalent to {@link observationActiveAt}: the row existed at
 * T and either had no successor or its successor was created after T.
 */
export function asOfActiveClause(
  alias: string,
  seconds: number
): { clause: string; params: number[] } {
  // When the caller has no alias, qualify with the table name so the
  // correlated subquery's `s.*` columns cannot shadow the outer row.
  const prefix = alias ? `${alias}.` : "observations.";
  return {
    clause: `(${prefix}created_at IS NOT NULL
      AND CAST(strftime('%s', ${prefix}created_at) AS INTEGER) <= ?
      AND (
        (${prefix}superseded_by IS NULL AND ${prefix}status = 'active')
        OR (${prefix}superseded_by IS NOT NULL AND NOT EXISTS (
          SELECT 1 FROM observations s
          WHERE s.id = ${prefix}superseded_by
            AND s.created_at IS NOT NULL
            AND CAST(strftime('%s', s.created_at) AS INTEGER) <= ?
        ))
      ))`,
    params: [seconds, seconds],
  };
}

/** Correlated SELECT column used to reconstruct temporal status in JS. */
export function successorCreatedAtExpr(alias = ""): string {
  const prefix = alias ? `${alias}.` : "observations.";
  return `(SELECT s.created_at FROM observations s WHERE s.id = ${prefix}superseded_by) AS successor_created_at`;
}
