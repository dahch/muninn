/**
 * Lazy, optional TypeScript loader.
 *
 * TypeScript is an optional peer dependency and is never imported statically at
 * module load time. Callers resolve it synchronously on demand:
 *   1. from the target project's own `node_modules` (`projectRoot`), then
 *   2. from Muninn's own resolution context.
 *
 * Supported versions are >= 4.8 (major 4 minor >= 8, or any newer major).
 *
 * For tests and smoke runs, setting `MUNINN_TYPESCRIPT=0` or
 * `MUNINN_TYPESCRIPT=off` makes `loadTypeScript` always return `null` (and
 * `requireTypeScript` throw the actionable error).
 */
import path from "node:path";
import { createRequire } from "node:module";

export type TypeScriptModule = typeof import("typescript");

export interface LoadedTypeScript {
  ts: TypeScriptModule;
  version: string;
  resolvedPath: string;
  source: "project" | "self";
}

export const TYPESCRIPT_REQUIRED_MESSAGE =
  "TypeScript is required for this command. Install it in your project: npm install -D typescript";

const cache = new Map<string, { ts: TypeScriptModule; version: string }>();
let lastFailureReason: string | null = null;

function singleLineError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return raw
    .replace(/\r?\nRequire stack:[\s\S]*$/, "")
    .replace(/\s+/g, " ")
    .trim();
}

function typeScriptDisabled(): boolean {
  const value = process.env.MUNINN_TYPESCRIPT?.trim().toLowerCase();
  return value === "0" || value === "off";
}

function isSupportedVersion(version: string): boolean {
  const match = /^(\d+)\.(\d+)/.exec(version);
  if (!match) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  return major > 4 || (major === 4 && minor >= 8);
}

function loadFromRequire(
  req: NodeRequire,
  source: "project" | "self"
): LoadedTypeScript | null {
  let resolvedPath: string;
  try {
    resolvedPath = req.resolve("typescript");
  } catch (error) {
    lastFailureReason = `typescript could not be resolved (${source}): ${singleLineError(error)}`;
    return null;
  }

  const cached = cache.get(resolvedPath);
  if (cached) {
    return { ...cached, resolvedPath, source };
  }

  try {
    const mod = req(resolvedPath) as TypeScriptModule;
    if (!mod || typeof mod.version !== "string") {
      lastFailureReason = `typescript at ${resolvedPath} did not expose a version`;
      return null;
    }
    if (!isSupportedVersion(mod.version)) {
      lastFailureReason = `typescript ${mod.version} at ${resolvedPath} is below the minimum supported version 4.8`;
      return null;
    }
    const loaded = { ts: mod, version: mod.version };
    cache.set(resolvedPath, loaded);
    return { ...loaded, resolvedPath, source };
  } catch (error) {
    lastFailureReason = `typescript at ${resolvedPath} failed to load: ${singleLineError(error)}`;
    return null;
  }
}

export function loadTypeScript(projectRoot?: string): LoadedTypeScript | null {
  if (typeScriptDisabled()) {
    lastFailureReason = "loading disabled by MUNINN_TYPESCRIPT";
    return null;
  }
  lastFailureReason = null;

  if (projectRoot) {
    try {
      const projectRequire = createRequire(
        path.join(path.resolve(projectRoot), "package.json")
      );
      const fromProject = loadFromRequire(projectRequire, "project");
      if (fromProject) return fromProject;
    } catch (error) {
      lastFailureReason = `typescript could not be resolved from project ${projectRoot}: ${singleLineError(error)}`;
    }
  }

  try {
    const selfRequire = createRequire(import.meta.url);
    const fromSelf = loadFromRequire(selfRequire, "self");
    if (fromSelf) return fromSelf;
  } catch (error) {
    lastFailureReason = `typescript could not be resolved from Muninn: ${singleLineError(error)}`;
  }

  return null;
}

export function requireTypeScript(projectRoot?: string): TypeScriptModule {
  const loaded = loadTypeScript(projectRoot);
  if (loaded) return loaded.ts;
  const context = lastFailureReason
    ? ` (${lastFailureReason.replace(/\s+/g, " ").trim()})`
    : "";
  throw new Error(`${TYPESCRIPT_REQUIRED_MESSAGE}${context}`);
}

export function resetTypeScriptCacheForTests(): void {
  cache.clear();
  lastFailureReason = null;
}
