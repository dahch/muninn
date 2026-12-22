import type Database from "better-sqlite3";
import type { EntityType } from "../db/client.js";

/**
 * An entity that carries a placeholder file path (`unknown`, empty or NULL) and
 * has no canonical counterpart in the indexed code graph. These rows used to be
 * created by bare symbol strings during memory saves and cannot be pruned by the
 * legacy AST indexer because they are not tied to any indexed file.
 */
export interface GhostEntity {
  id: string;
  project_id: string;
  entity_type: EntityType;
  identifier: string;
  file_path: string | null;
  observation_links: number;
  dependency_links: number;
}

export interface GhostEntityOptions {
  projectId?: string | null;
  project_id?: string | null;
}

export interface PruneGhostEntitiesOptions {
  projectId: string;
  dryRun?: boolean | null;
  dry_run?: boolean | null;
}

export interface PruneGhostEntitiesReport {
  dryRun: boolean;
  projectId: string;
  matched: number;
  deleted: number;
  observationLinksDeleted: number;
  dependencyLinksDeleted: number;
  entities: GhostEntity[];
}

function tableExists(db: Database.Database, table: string): boolean {
  const row = db
    .prepare<[string], { name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?"
    )
    .get(table);
  return Boolean(row);
}

/**
 * Lists placeholder-file-path entities for a project that do not resolve to an
 * indexed code symbol or indexed file. Stored graph rows (valid `file_path`) are
 * never candidates, and an entity whose identifier matches an indexed
 * `code_symbols.qualified_name` or `code_files.path` is kept.
 */
export function findGhostEntities(
  db: Database.Database,
  projectId: string
): GhostEntity[] {
  if (!projectId || !tableExists(db, "entities")) return [];
  const hasObservationEntities = tableExists(db, "observation_entities");
  const hasDependencies = tableExists(db, "entity_dependencies");
  const hasCodeSymbols = tableExists(db, "code_symbols");
  const hasCodeFiles = tableExists(db, "code_files");

  const observationLinks = hasObservationEntities
    ? "(SELECT count(*) FROM observation_entities oe WHERE oe.entity_id = e.id)"
    : "0";
  const dependencyLinks = hasDependencies
    ? "(SELECT count(*) FROM entity_dependencies ed WHERE ed.source_entity_id = e.id OR ed.target_entity_id = e.id)"
    : "0";
  const inGraphConditions: string[] = [];
  if (hasCodeSymbols) {
    inGraphConditions.push(
      `EXISTS (SELECT 1 FROM code_symbols s WHERE s.project_id = e.project_id AND s.qualified_name = e.identifier)`
    );
  }
  if (hasCodeFiles) {
    inGraphConditions.push(
      `EXISTS (SELECT 1 FROM code_files f WHERE f.project_id = e.project_id AND f.path = e.identifier)`
    );
  }
  const notInGraph =
    inGraphConditions.length > 0
      ? `AND NOT (${inGraphConditions.join(" OR ")})`
      : "";

  return db
    .prepare<[string], GhostEntity>(
      `SELECT e.id, e.project_id, e.entity_type, e.identifier, e.file_path,
              ${observationLinks} AS observation_links,
              ${dependencyLinks} AS dependency_links
       FROM entities e
       WHERE e.project_id = ?
         AND (e.file_path IS NULL
              OR trim(e.file_path) = ''
              OR lower(trim(e.file_path)) = 'unknown')
         ${notInGraph}
       ORDER BY e.identifier ASC, e.id ASC`
    )
    .all(projectId);
}

/**
 * Deletes ghost entities and their observation/dependency links atomically.
 * A dry run reports the same candidates without opening a write transaction.
 */
export function pruneGhostEntities(
  db: Database.Database,
  options: PruneGhostEntitiesOptions
): PruneGhostEntitiesReport {
  const dryRun = options.dryRun === true || options.dry_run === true;
  const projectId = options.projectId;

  if (dryRun) {
    const entities = findGhostEntities(db, projectId);
    return {
      dryRun: true,
      projectId,
      matched: entities.length,
      deleted: 0,
      observationLinksDeleted: 0,
      dependencyLinksDeleted: 0,
      entities,
    };
  }

  return db.transaction(() => {
    const entities = findGhostEntities(db, projectId);
    const hasObservationEntities = tableExists(db, "observation_entities");
    const hasDependencies = tableExists(db, "entity_dependencies");
    const deleteLinks = hasObservationEntities
      ? db.prepare("DELETE FROM observation_entities WHERE entity_id = ?")
      : null;
    const deleteDependencies = hasDependencies
      ? db.prepare(
          "DELETE FROM entity_dependencies WHERE source_entity_id = ? OR target_entity_id = ?"
        )
      : null;
    const deleteEntity = db.prepare("DELETE FROM entities WHERE id = ?");

    let deleted = 0;
    let observationLinksDeleted = 0;
    let dependencyLinksDeleted = 0;
    for (const entity of entities) {
      if (deleteLinks) {
        observationLinksDeleted += deleteLinks.run(entity.id).changes;
      }
      if (deleteDependencies) {
        dependencyLinksDeleted += deleteDependencies.run(entity.id, entity.id).changes;
      }
      deleted += deleteEntity.run(entity.id).changes;
    }

    return {
      dryRun: false,
      projectId,
      matched: entities.length,
      deleted,
      observationLinksDeleted,
      dependencyLinksDeleted,
      entities,
    };
  })();
}
