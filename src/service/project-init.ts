import fs from "node:fs";
import path from "node:path";
import { resolveDatabasePath } from "../db/client.js";
import {
  PROJECT_MARKER_DIR,
  PROJECT_MARKER_FILE,
  resolveProjectContext,
  writeProjectMarker,
} from "../project/identity.js";
import { MemoryService } from "./memory-service.js";

export interface InitializeProjectMemoryOptions {
  projectRoot?: string;
  dbPath?: string;
  /** Skip writing the project marker (same as `memory init --no-marker`). */
  noMarker?: boolean;
  /** Calculate intended actions without touching the filesystem. */
  dryRun?: boolean;
  /** Environment used to resolve `MUNINN_HOME` (defaults to `process.env`). */
  env?: NodeJS.ProcessEnv;
  /** Leave an existing marker untouched and skip work when memory already exists. */
  preserveMarker?: boolean;
}

export interface ProjectMemoryInitialization {
  databasePath: string;
  projectName: string;
  projectRoot: string;
  uid: string;
  markerPath: string | null;
  markerWritten: boolean;
  databaseCreated: boolean;
  alreadyInitialized: boolean;
  dryRun: boolean;
  changed: boolean;
}

function markerTarget(rootPath: string): string {
  return path.join(rootPath, PROJECT_MARKER_DIR, PROJECT_MARKER_FILE);
}

function isRealDirectory(rootPath: string): boolean {
  try {
    return fs.statSync(rootPath).isDirectory();
  } catch {
    return false;
  }
}

function markerExists(rootPath: string): boolean {
  return fs.existsSync(markerTarget(rootPath));
}

export function initializeProjectMemory(
  options: InitializeProjectMemoryOptions = {}
): ProjectMemoryInitialization {
  const env = options.env ?? process.env;
  const markerEligible = !options.noMarker && options.dbPath === undefined;
  const context = resolveProjectContext({
    startDir: options.projectRoot ?? process.cwd(),
    explicitRoot: options.projectRoot,
    env,
  });
  const resolvedDatabasePath = resolveDatabasePath(
    options.dbPath,
    context.rootPath,
    env
  );
  const databaseExists =
    resolvedDatabasePath !== ":memory:" && fs.existsSync(resolvedDatabasePath);
  const markerPath =
    markerEligible && isRealDirectory(context.rootPath)
      ? markerTarget(context.rootPath)
      : null;
  const markerPresent = markerPath !== null && markerExists(context.rootPath);
  const alreadyInitialized =
    databaseExists && (!markerEligible || markerPresent);

  if (options.dryRun) {
    const markerWouldBeWritten =
      markerPath !== null && !(options.preserveMarker && markerPresent);
    return {
      databasePath: resolvedDatabasePath,
      projectName: context.name,
      projectRoot: context.rootPath,
      uid: context.uid,
      markerPath:
        markerPath !== null && (markerPresent || markerWouldBeWritten)
          ? markerPath
          : null,
      markerWritten: false,
      databaseCreated: false,
      alreadyInitialized,
      dryRun: true,
      changed: !databaseExists || markerWouldBeWritten,
    };
  }

  // Setup onboarding is idempotent: when both the database and the marker
  // already exist, do not open or rewrite either of them.
  if (options.preserveMarker && alreadyInitialized) {
    return {
      databasePath: resolvedDatabasePath,
      projectName: context.name,
      projectRoot: context.rootPath,
      uid: context.uid,
      markerPath,
      markerWritten: false,
      databaseCreated: false,
      alreadyInitialized: true,
      dryRun: false,
      changed: false,
    };
  }

  const service = new MemoryService({
    dbPath: options.dbPath,
    projectRoot: options.projectRoot,
    env,
  });
  try {
    const project = service.currentProject;
    const uid = project.uid ?? service.projectUid;
    const rootPath = project.root_path;
    const target =
      markerEligible && isRealDirectory(rootPath)
        ? markerTarget(rootPath)
        : null;
    let writtenMarker: string | null = null;
    if (target !== null) {
      const exists = fs.existsSync(target);
      if (!(options.preserveMarker && exists)) {
        try {
          writtenMarker = writeProjectMarker(rootPath, {
            uid,
            name: project.name,
          });
        } catch {
          // A read-only project still gets its memory; the marker is optional.
        }
      }
    }
    const finalMarkerPath =
      writtenMarker ?? (target !== null && fs.existsSync(target) ? target : null);
    return {
      databasePath: service.db.name,
      projectName: project.name,
      projectRoot: rootPath,
      uid,
      markerPath: finalMarkerPath,
      markerWritten: writtenMarker !== null,
      databaseCreated: !databaseExists,
      alreadyInitialized,
      dryRun: false,
      changed: !databaseExists || writtenMarker !== null,
    };
  } finally {
    service.close?.();
  }
}
