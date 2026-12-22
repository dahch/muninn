import type Database from "better-sqlite3";
import { resolveNow } from "./as-of.js";

export interface ExpiredObservation {
  id: string;
  project_id: string;
  category: string;
  title: string;
  topic_key: string | null;
  status: string;
  importance: number;
  expires_at: string;
}

export interface FindExpiredObservationsOptions {
  projectId?: string | null;
  project_id?: string | null;
  now?: number | Date | string | null;
}

export interface PruneExpiredObservationsOptions
  extends FindExpiredObservationsOptions {
  dryRun?: boolean | null;
  dry_run?: boolean | null;
}

export interface PruneExpiredObservationsReport {
  dryRun: boolean;
  projectId: string | null;
  matched: number;
  deleted: number;
  observations: ExpiredObservation[];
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

function resolveProjectId(
  options: FindExpiredObservationsOptions
): string | null {
  if (options.projectId !== undefined && options.projectId !== null) {
    return options.projectId;
  }
  if (options.project_id !== undefined && options.project_id !== null) {
    return options.project_id;
  }
  return null;
}

/** Lists observations whose `expires_at` is at or before `now`. */
export function findExpiredObservations(
  db: Database.Database,
  options: FindExpiredObservationsOptions = {}
): ExpiredObservation[] {
  if (!tableExists(db, "observations")) return [];
  const columns = tableColumns(db, "observations");
  if (!columns.has("expires_at")) return [];
  const importance = columns.has("importance")
    ? "importance"
    : "3 AS importance";
  const projectId = resolveProjectId(options);
  const nowMs = resolveNow(options.now, Date.now(), "now");
  const seconds = Math.floor(nowMs / 1000);
  const params: Array<string | number> = [seconds];
  let projectFilter = "";
  if (projectId) {
    projectFilter = " AND project_id = ?";
    params.push(projectId);
  }
  return db
    .prepare<Array<string | number>, ExpiredObservation>(
      `SELECT id, project_id, category, title, topic_key, status,
              ${importance}, expires_at
       FROM observations
       WHERE expires_at IS NOT NULL
         AND strftime('%s', expires_at) IS NOT NULL
         AND CAST(strftime('%s', expires_at) AS INTEGER) <= ?
         ${projectFilter}
       ORDER BY expires_at ASC, id ASC`
    )
    .all(...params);
}

/**
 * Deletes expired observations atomically. A dry run reports the same
 * candidates without opening a write transaction. Deleting the observation
 * cascades its entity links and updates the FTS indexes via the delete triggers.
 */
export function pruneExpiredObservations(
  db: Database.Database,
  options: PruneExpiredObservationsOptions = {}
): PruneExpiredObservationsReport {
  const dryRun = options.dryRun === true || options.dry_run === true;
  const projectId = resolveProjectId(options);
  if (dryRun) {
    const observations = findExpiredObservations(db, options);
    return {
      dryRun: true,
      projectId,
      matched: observations.length,
      deleted: 0,
      observations,
    };
  }
  return db.transaction(() => {
    const observations = findExpiredObservations(db, options);
    const hasObservationEntities =
      tableExists(db, "observation_entities") &&
      tableColumns(db, "observation_entities").has("observation_id");
    const deleteLinks = hasObservationEntities
      ? db.prepare("DELETE FROM observation_entities WHERE observation_id = ?")
      : null;
    const deleteObservation = db.prepare("DELETE FROM observations WHERE id = ?");
    let deleted = 0;
    for (const observation of observations) {
      deleteLinks?.run(observation.id);
      deleted += deleteObservation.run(observation.id).changes;
    }
    return {
      dryRun: false,
      projectId,
      matched: observations.length,
      deleted,
      observations,
    };
  })();
}
