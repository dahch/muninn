import type Database from "better-sqlite3";
import { resolveNow, timestampMillis } from "./as-of.js";

export interface ConflictObservation {
  id: string;
  project_id: string;
  category: string;
  title: string;
  topic_key: string | null;
  status: string;
  scope?: string | null;
  importance?: number | null;
  expires_at?: string | null;
  expiresAt?: string | null;
  updated_at?: string | null;
}

export interface MemoryConflictObservation {
  id: string;
  title: string;
  category: string;
  scope: string;
  importance: number;
  expiresAt: string | null;
}

export interface MemoryConflict {
  topicKey: string;
  category: string;
  ids: string[];
  count: number;
  scopes: string[];
  summary: string;
  observations: MemoryConflictObservation[];
}

export interface FindConflictsOptions {
  projectId?: string | null;
  project_id?: string | null;
  now?: number | Date | string | null;
  /** Already-opened global store; null/undefined skips cross-project rows. */
  globalDb?: Database.Database | null;
}

function tableExists(db: Database.Database, table: string): boolean {
  const row = db
    .prepare<[string], { name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?"
    )
    .get(table);
  return Boolean(row);
}

function tableColumns(db: Database.Database, table: string): Set<string> {
  const rows = db
    .prepare<[], { name: string }>(`PRAGMA table_info(${table})`)
    .all();
  return new Set(rows.map((column) => column.name));
}

function selectActiveObservations(
  db: Database.Database,
  options: { projectId?: string | null; scope?: string | null }
): ConflictObservation[] {
  if (!tableExists(db, "observations")) return [];
  const columns = tableColumns(db, "observations");
  if (!columns.has("title") || !columns.has("category") || !columns.has("id")) {
    return [];
  }
  const statusExpr = columns.has("status") ? "status" : "'active' AS status";
  const topicExpr = columns.has("topic_key") ? "topic_key" : "NULL AS topic_key";
  const scopeExpr = columns.has("scope") ? "scope" : "'project' AS scope";
  const importanceExpr = columns.has("importance")
    ? "importance"
    : "3 AS importance";
  const expiresExpr = columns.has("expires_at")
    ? "expires_at"
    : "NULL AS expires_at";
  const updatedExpr = columns.has("updated_at")
    ? "updated_at"
    : "NULL AS updated_at";
  const projectExpr = columns.has("project_id")
    ? "project_id"
    : "'project' AS project_id";

  const conditions: string[] = [];
  const params: string[] = [];
  if (columns.has("status")) {
    conditions.push("status = 'active'");
  }
  if (options.projectId) {
    conditions.push("project_id = ?");
    params.push(options.projectId);
  }
  if (options.scope && columns.has("scope")) {
    conditions.push("scope = ?");
    params.push(options.scope);
  }
  const where =
    conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
  return db
    .prepare<string[], ConflictObservation>(
      `SELECT id, ${projectExpr}, category, title, ${topicExpr}, ${statusExpr},
              ${scopeExpr}, ${importanceExpr}, ${expiresExpr}, ${updatedExpr}
       FROM observations
       ${where}
       ORDER BY category ASC, topic_key ASC, id ASC`
    )
    .all(...params);
}

function isExpiredAt(
  observation: ConflictObservation,
  nowMs: number
): boolean {
  const raw = observation.expires_at ?? observation.expiresAt ?? null;
  if (!raw) return false;
  const expiresMs = timestampMillis(raw);
  if (!Number.isFinite(expiresMs) || expiresMs <= 0) return false;
  return expiresMs <= nowMs;
}

/**
 * Groups active, non-expired observations that share `(category, topicKey)`.
 * Scope shadowing is intentionally not applied: a project entry and an active
 * global entry for the same key/category are both live memory and can drift.
 * More than one active row in any scope combination is reported.
 */
export function findObservationConflicts(
  rows: ReadonlyArray<ConflictObservation>,
  nowMs: number = Date.now()
): MemoryConflict[] {
  const groups = new Map<string, ConflictObservation[]>();
  const seen = new Set<string>();
  for (const row of rows) {
    if (seen.has(row.id)) continue;
    if (row.status && row.status !== "active") continue;
    const topicKey =
      typeof row.topic_key === "string" ? row.topic_key.trim() : "";
    if (!topicKey) continue;
    if (isExpiredAt(row, nowMs)) continue;
    seen.add(row.id);
    const groupKey = `${row.category}\u0000${topicKey}`;
    const group = groups.get(groupKey);
    if (group) group.push(row);
    else groups.set(groupKey, [row]);
  }

  const conflicts: MemoryConflict[] = [];
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const ordered = [...group].sort((left, right) =>
      left.id < right.id ? -1 : left.id > right.id ? 1 : 0
    );
    const first = ordered[0]!;
    const topicKey = (first.topic_key ?? "").trim();
    const category = first.category;
    const ids = ordered.map((row) => row.id);
    const scopes = [
      ...new Set(ordered.map((row) => row.scope ?? "project")),
    ].sort();
    const detail = ordered
      .map(
        (row) =>
          `${row.id} [${row.scope ?? "project"}] "${row.title}"`
      )
      .join(", ");
    const summary = `${ordered.length} active ${category} observation(s) for topic "${topicKey}": ${detail}`;
    const rawImportance = Number(first.importance);
    conflicts.push({
      topicKey,
      category,
      ids,
      count: ordered.length,
      scopes,
      summary,
      observations: ordered.map((row) => {
        const importance = Number(row.importance);
        return {
          id: row.id,
          title: row.title,
          category: row.category,
          scope: row.scope ?? "project",
          importance:
            Number.isFinite(importance) && importance >= 1 && importance <= 5
              ? Math.trunc(importance)
              : 3,
          expiresAt: row.expires_at ?? row.expiresAt ?? null,
        };
      }),
    });
  }
  conflicts.sort((left, right) => {
    if (left.category !== right.category) {
      return left.category < right.category ? -1 : 1;
    }
    if (left.topicKey !== right.topicKey) {
      return left.topicKey < right.topicKey ? -1 : 1;
    }
    return 0;
  });
  return conflicts;
}

/** Reads active rows from the project store and optional global store. */
export function findConflictsInDatabase(
  db: Database.Database,
  options: FindConflictsOptions = {}
): MemoryConflict[] {
  const projectId = options.projectId ?? options.project_id ?? null;
  const nowMs = resolveNow(options.now, Date.now(), "now");
  const rows: ConflictObservation[] = [
    ...selectActiveObservations(db, { projectId }),
  ];
  if (options.globalDb) {
    rows.push(
      ...selectActiveObservations(options.globalDb, { scope: "global" })
    );
  }
  return findObservationConflicts(rows, nowMs);
}
