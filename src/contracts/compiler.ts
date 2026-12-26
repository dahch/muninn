import path from "node:path";
import fs from "node:fs";
import { builtinModules } from "node:module";
import type ts from "typescript";
import {
  requireTypeScript,
  type TypeScriptModule,
} from "../util/typescript.js";

export type DiagnosticCategoryName =
  | "error"
  | "warning"
  | "message"
  | "suggestion";

export interface FormattedDiagnostic {
  filePath: string;
  line: number;
  character: number;
  code: string;
  category: DiagnosticCategoryName;
  message: string;
  snippet?: string;
  /** True for the single consolidated diagnostic that replaces an ambient cascade. */
  environment?: boolean;
}

export type DiagnosticSummary = Record<string, number>;

export interface ContractEnvironmentReport {
  degraded: boolean;
  missingTypes: string[];
  missingNodeModules: boolean;
  configFile: string | null;
  message: string | null;
}

export interface ContractVerificationResult {
  valid: boolean;
  errorsCount: number;
  diagnostics: FormattedDiagnostic[];
  /** Counts by diagnostic code before the 25-diagnostic cap. */
  summary?: DiagnosticSummary;
  /** True when more diagnostics exist than the returned page. */
  truncated?: boolean;
  environment?: ContractEnvironmentReport;
  configFiles?: string[];
}

export interface ContractVerificationOptions {
  /** Explicit tsconfig override. Relative paths resolve against the project root. */
  configFile?: string | null;
  /** Alias accepted by the MCP schema. */
  tsconfig?: string | null;
}

/** Hard cap on returned diagnostics; the full counts stay in `summary`. */
export const MAX_CONTRACT_DIAGNOSTICS = 25;
export const ENVIRONMENT_DIAGNOSTIC_CODE = "ENV";

/**
 * Diagnostics that are always an environment signal: the compiler cannot find a
 * configured type library (TS2688), or it explicitly asks for a test-runner,
 * Node or DOM type library (TS2593/TS2580/TS2584/TS2591).
 */
const EXPLICIT_ENVIRONMENT_CODES = new Set([2688, 2593, 2580, 2584, 2591]);

/**
 * Exact allowlist for TS2304/TS2593/TS2580/TS2584/TS2591 names that come from
 * ambient type libraries rather than from the code under test. Only these names
 * are collapsed into the environment diagnostic; a missing application symbol
 * stays a contract error.
 */
const AMBIENT_GLOBAL_NAMES = new Set([
  // Test runners.
  "describe",
  "it",
  "test",
  "expect",
  "beforeEach",
  "afterEach",
  "beforeAll",
  "afterAll",
  "jest",
  "vi",
  "suite",
  "context",
  "specify",
  "xit",
  "xdescribe",
  "fit",
  "fdescribe",
  // Node globals.
  "require",
  "module",
  "exports",
  "process",
  "Buffer",
  "__dirname",
  "__filename",
  "global",
  "setImmediate",
  "clearImmediate",
  "setInterval",
  "clearInterval",
  "setTimeout",
  "clearTimeout",
  "console",
  // DOM globals named by the TS2584/TS2591 hints and common browser types.
  "document",
  "window",
  "navigator",
  "localStorage",
  "sessionStorage",
  "fetch",
  "URL",
  "URLSearchParams",
  "HTMLElement",
  "Event",
  "MouseEvent",
  "KeyboardEvent",
  "FormData",
  "Blob",
  "File",
  "Request",
  "Response",
  "Headers",
  "AbortController",
  "AbortSignal",
  "WebSocket",
  "XMLHttpRequest",
]);

/**
 * Module roots that are test runners, their helpers or type-only packages. A
 * TS2307 for one of these is an environment problem only when the environment
 * is degraded (missing node_modules or unresolved `types`); with a healthy
 * environment it remains a contract error, as does any real project import.
 */
const TEST_RUNNER_MODULE_ROOTS = new Set([
  "jest",
  "vitest",
  "mocha",
  "chai",
  "sinon",
  "ava",
  "tap",
  "jasmine",
  "karma",
  "cypress",
  "playwright",
  "supertest",
  "expect",
  "ts-jest",
  "babel-jest",
  "ts-node",
]);

const BUILTIN_MODULE_NAMES = new Set(
  [
    ...builtinModules,
    "node:test",
    "node:test/reporters",
  ].flatMap((name) =>
    name.startsWith("node:") ? [name, name.slice(5)] : [name, `node:${name}`]
  )
);

/**
 * Safe default TypeScript compiler options used when tsconfig.json is absent or invalid.
 */
export function defaultCompilerOptions(
  tsModule: TypeScriptModule
): ts.CompilerOptions {
  return {
    target: tsModule.ScriptTarget.ES2022,
    module: tsModule.ModuleKind.NodeNext,
    moduleResolution: tsModule.ModuleResolutionKind.NodeNext,
    strict: true,
    esModuleInterop: true,
    skipLibCheck: true,
    allowJs: true,
    noEmit: true,
  };
}

/**
 * Backwards-compatible lazy view of `defaultCompilerOptions`.
 *
 * Reading any property resolves TypeScript on demand and throws the actionable
 * "install typescript" error when it is unavailable. New code should call
 * `defaultCompilerOptions(ts)` with an already-resolved module.
 */
const defaultCompilerOptionsProxy = new Proxy({} as ts.CompilerOptions, {
  get(_target, property) {
    return Reflect.get(defaultCompilerOptions(requireTypeScript()), property);
  },
  has(_target, property) {
    return Reflect.has(defaultCompilerOptions(requireTypeScript()), property);
  },
  ownKeys() {
    return Reflect.ownKeys(defaultCompilerOptions(requireTypeScript()));
  },
  getOwnPropertyDescriptor(_target, property) {
    const options = defaultCompilerOptions(requireTypeScript());
    const descriptor = Reflect.getOwnPropertyDescriptor(options, property);
    return descriptor ? { ...descriptor, configurable: true } : undefined;
  },
});

export const DEFAULT_COMPILER_OPTIONS: ts.CompilerOptions =
  defaultCompilerOptionsProxy;

function mapDiagnosticCategory(
  category: ts.DiagnosticCategory,
  tsModule: TypeScriptModule
): DiagnosticCategoryName {
  switch (category) {
    case tsModule.DiagnosticCategory.Error:
      return "error";
    case tsModule.DiagnosticCategory.Warning:
      return "warning";
    case tsModule.DiagnosticCategory.Suggestion:
      return "suggestion";
    case tsModule.DiagnosticCategory.Message:
    default:
      return "message";
  }
}

/**
 * Creates a formatted visual snippet of the line of code containing the error,
 * with a caret pointer underlining the exact error span.
 * Clamps input positions, line lengths, and span lengths to bounded limits (SEC-006, REV-008).
 */
export function createVisualSnippet(
  sourceFile: ts.SourceFile,
  start: number,
  length: number = 1
): string {
  const { line, character } = sourceFile.getLineAndCharacterOfPosition(start);
  const lineStarts = sourceFile.getLineStarts();
  const lineStartPos = lineStarts[line];
  const lineEndPos =
    line < lineStarts.length - 1
      ? lineStarts[line + 1]
      : sourceFile.text.length;

  const rawLineText = sourceFile.text
    .substring(lineStartPos, lineEndPos)
    .replace(/\r?\n$/, "");

  // Clamp line text length to max 300 to avoid huge string allocations
  const lineText =
    rawLineText.length > 300 ? rawLineText.substring(0, 300) : rawLineText;

  const lineNumStr = String(line + 1);
  // Clamp character indentation to max 300
  const safeCharacter = Math.min(Math.max(0, character), 300);
  const indent = " ".repeat(safeCharacter);

  // Clamp span length between 1 and 200, bounded by remaining line text
  const maxSpan = Math.max(1, lineText.length - safeCharacter);
  const spanLength = Math.max(
    1,
    Math.min(length || 1, maxSpan, 200)
  );
  const underline = "^".repeat(spanLength);

  return `${lineNumStr} | ${lineText}\n${" ".repeat(lineNumStr.length)} | ${indent}${underline}`;
}

/**
 * Formats a raw TypeScript compiler diagnostic into a structured FormattedDiagnostic.
 */
export function formatDiagnostic(
  diagnostic: ts.Diagnostic,
  projectRoot: string
): FormattedDiagnostic {
  const tsModule = requireTypeScript(projectRoot);
  const category = mapDiagnosticCategory(diagnostic.category, tsModule);
  const code = `TS${diagnostic.code}`;
  const message = tsModule.flattenDiagnosticMessageText(
    diagnostic.messageText,
    "\n"
  );

  if (!diagnostic.file || diagnostic.start === undefined) {
    return {
      filePath: "tsconfig.json",
      line: 1,
      character: 1,
      code,
      category,
      message,
      snippet: undefined,
    };
  }

  const sourceFile = diagnostic.file;
  const { line, character } = sourceFile.getLineAndCharacterOfPosition(
    diagnostic.start
  );
  const relativePath = path.relative(projectRoot, sourceFile.fileName);
  const snippet = createVisualSnippet(
    sourceFile,
    diagnostic.start,
    diagnostic.length ?? 1
  );

  return {
    filePath: relativePath || sourceFile.fileName,
    line: line + 1,
    character: character + 1,
    code,
    category,
    message,
    snippet,
  };
}

export interface LoadedConfigFile {
  configPath: string;
  configDir: string;
  options: ts.CompilerOptions;
  fileNames: string[];
  errors: ts.Diagnostic[];
}

/**
 * Loads one tsconfig file, resolving `extends` relative to its own directory.
 * `configFilePath` is set so type-library resolution follows the config, not
 * the process working directory.
 */
export function loadConfigFile(configPath: string): LoadedConfigFile {
  const resolvedPath = path.resolve(configPath);
  const configDir = path.dirname(resolvedPath);
  const tsModule = requireTypeScript(configDir);
  const readResult = tsModule.readConfigFile(resolvedPath, tsModule.sys.readFile);
  if (readResult.error) {
    const options = {
      ...defaultCompilerOptions(tsModule),
      configFilePath: resolvedPath,
    } as ts.CompilerOptions;
    return {
      configPath: resolvedPath,
      configDir,
      options,
      fileNames: [],
      errors: [readResult.error],
    };
  }

  const parsedConfig = tsModule.parseJsonConfigFileContent(
    readResult.config,
    tsModule.sys,
    configDir,
    undefined,
    resolvedPath
  );
  const options = {
    ...defaultCompilerOptions(tsModule),
    ...parsedConfig.options,
    noEmit: true,
    configFilePath: resolvedPath,
  } as ts.CompilerOptions;
  return {
    configPath: resolvedPath,
    configDir,
    options,
    fileNames: parsedConfig.fileNames.map((fileName) =>
      path.resolve(configDir, fileName)
    ),
    // A solution-style tsconfig with only references intentionally has no
    // inputs; that is not a malformed config when targets are added.
    errors: (parsedConfig.errors ?? []).filter(
      (diagnostic) => diagnostic.code !== 18003
    ),
  };
}

/**
 * Loads tsconfig.json strictly from projectRoot without walking up parent
 * directories (REV-005, SEC-007). Kept for API compatibility.
 */
export function loadProjectConfig(projectRoot: string): {
  configPath: string | undefined;
  options: ts.CompilerOptions;
  fileNames: string[];
  errors: ts.Diagnostic[];
} {
  const resolvedRoot = path.resolve(projectRoot);
  const tsModule = requireTypeScript(resolvedRoot);
  const configPath = path.join(resolvedRoot, "tsconfig.json");
  if (!fs.existsSync(configPath)) {
    return {
      configPath: undefined,
      options: { ...defaultCompilerOptions(tsModule) },
      fileNames: [],
      errors: [],
    };
  }
  return loadConfigFile(configPath);
}

export const TS_JS_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
]);

/**
 * Recursively discovers TypeScript/JavaScript source files within a directory.
 */
export function findSourceFilesInDir(dir: string): string[] {
  const results: string[] = [];
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "node_modules" || entry.name.startsWith(".")) {
          continue;
        }
        results.push(...findSourceFilesInDir(fullPath));
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        if (TS_JS_EXTENSIONS.has(ext)) {
          results.push(fullPath);
        }
      }
    }
  } catch {
    // Ignore unreadable paths
  }
  return results;
}

export type ResolveTargetFilesResult =
  | { success: true; targetFiles?: string[] }
  | { success: false; failure: ContractVerificationResult };

function failureResult(
  code: string,
  filePath: string,
  message: string
): ContractVerificationResult {
  return {
    valid: false,
    errorsCount: 1,
    diagnostics: [
      {
        filePath,
        line: 1,
        character: 1,
        code,
        category: "error",
        message,
      },
    ],
    summary: { [code]: 1 },
    truncated: false,
  };
}

/**
 * Validates requested file paths against path traversal and file existence (SEC-001, REV-003).
 */
export function resolveTargetFiles(
  projectRoot: string,
  filePaths?: string[]
): ResolveTargetFilesResult {
  if (!filePaths || filePaths.length === 0) {
    return { success: true, targetFiles: undefined };
  }

  const targetFiles: string[] = [];
  for (const f of filePaths) {
    const resolved = path.resolve(projectRoot, f);
    const rel = path.relative(projectRoot, resolved);

    // Path traversal containment check (SEC-001)
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      return {
        success: false,
        failure: failureResult(
          "TS6054",
          f,
          `File '${f}' is outside project root.`
        ),
      };
    }

    // Fail-closed non-existent file check (REV-003)
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
      const relPath = rel || f;
      return {
        success: false,
        failure: failureResult(
          "TS6053",
          relPath,
          `File '${relPath}' not found.`
        ),
      };
    }

    targetFiles.push(resolved);
  }

  return { success: true, targetFiles };
}

function isInsideRoot(root: string, filePath: string): boolean {
  const rel = path.relative(root, path.resolve(filePath));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function directoriesUpToRoot(startDir: string, root: string): string[] {
  const resolvedRoot = path.resolve(root);
  const dirs: string[] = [];
  let current = path.resolve(startDir);
  while (true) {
    dirs.push(current);
    if (current === resolvedRoot) break;
    const parent = path.dirname(current);
    if (parent === current || !isInsideRoot(resolvedRoot, parent)) break;
    current = parent;
  }
  return dirs;
}

function looksLikeTestFile(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, "/");
  const base = path.posix.basename(normalized);
  return (
    base.includes(".test.") ||
    base.includes(".spec.") ||
    normalized.includes("/__tests__/")
  );
}

interface ConfigCandidate {
  config: LoadedConfigFile;
  testConfig: boolean;
}

function configIncludesTarget(
  config: LoadedConfigFile,
  target: string
): boolean {
  const normalized = path.resolve(target);
  return config.fileNames.some(
    (fileName) => path.resolve(fileName) === normalized
  );
}

/**
 * Candidate configs for a target, nearest first. For test files every
 * tsconfig.test.json/tsconfig.spec.json in the chain precedes tsconfig.json;
 * the nearest config that actually includes the target wins.
 */
function selectConfigForTarget(
  target: string,
  projectRoot: string,
  cache: Map<string, LoadedConfigFile>
): LoadedConfigFile | null {
  const dirs = directoriesUpToRoot(path.dirname(target), projectRoot);
  const isTest = looksLikeTestFile(target);
  const candidates: ConfigCandidate[] = [];
  const seen = new Set<string>();

  const addCandidate = (configPath: string, testConfig: boolean): void => {
    const resolved = path.resolve(configPath);
    if (seen.has(resolved)) return;
    seen.add(resolved);
    let loaded = cache.get(resolved);
    if (!loaded) {
      loaded = loadConfigFile(resolved);
      cache.set(resolved, loaded);
    }
    candidates.push({ config: loaded, testConfig });
  };

  if (isTest) {
    for (const dir of dirs) {
      for (const name of ["tsconfig.test.json", "tsconfig.spec.json"]) {
        const configPath = path.join(dir, name);
        if (fs.existsSync(configPath)) addCandidate(configPath, true);
      }
    }
  }
  for (const dir of dirs) {
    const configPath = path.join(dir, "tsconfig.json");
    if (fs.existsSync(configPath)) addCandidate(configPath, false);
  }

  if (candidates.length === 0) return null;
  // A test config always wins when it includes the target and the chain has no
  // nearer standard config that owns it. Then prefer the nearest config that
  // actually lists the file (solution references/monorepos), and finally the
  // nearest test/standard config as a fallback.
  const testIncluding = candidates.find(
    (candidate) =>
      candidate.testConfig && configIncludesTarget(candidate.config, target)
  );
  if (testIncluding) return testIncluding.config;
  const including = candidates.find((candidate) =>
    configIncludesTarget(candidate.config, target)
  );
  if (including) return including.config;
  return candidates[0]!.config;
}

interface VerificationGroup {
  config: LoadedConfigFile | null;
  targets: string[];
}

function resolveConfigOverride(
  projectRoot: string,
  override: string
):
  | { config: LoadedConfigFile }
  | { failure: ContractVerificationResult } {
  const resolved = path.isAbsolute(override)
    ? path.resolve(override)
    : path.resolve(projectRoot, override);
  if (!isInsideRoot(projectRoot, resolved)) {
    return {
      failure: failureResult(
        "TS6054",
        override,
        `tsconfig '${override}' is outside project root.`
      ),
    };
  }
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
    return {
      failure: failureResult(
        "TS6053",
        override,
        `tsconfig '${override}' not found.`
      ),
    };
  }
  return { config: loadConfigFile(resolved) };
}

function buildGroups(
  projectRoot: string,
  targets: string[] | undefined,
  override: string | null | undefined
): { groups: VerificationGroup[] } | { failure: ContractVerificationResult } {
  if (override) {
    const resolved = resolveConfigOverride(projectRoot, override);
    if ("failure" in resolved) return resolved;
    return { groups: [{ config: resolved.config, targets: targets ?? [] }] };
  }

  if (!targets) {
    const rootConfigPath = path.join(projectRoot, "tsconfig.json");
    return {
      groups: [
        {
          config: fs.existsSync(rootConfigPath)
            ? loadConfigFile(rootConfigPath)
            : null,
          targets: [],
        },
      ],
    };
  }

  const cache = new Map<string, LoadedConfigFile>();
  const groupsByPath = new Map<string, VerificationGroup>();
  const order: string[] = [];
  for (const target of targets) {
    const config = selectConfigForTarget(target, projectRoot, cache);
    const key = config?.configPath ?? "";
    let group = groupsByPath.get(key);
    if (!group) {
      group = { config, targets: [] };
      groupsByPath.set(key, group);
      order.push(key);
    }
    group.targets.push(path.resolve(target));
  }
  return { groups: order.map((key) => groupsByPath.get(key)!) };
}

function resolveTypesForConfig(
  config: LoadedConfigFile,
  tsModule: TypeScriptModule
): {
  options: ts.CompilerOptions;
  missingTypes: string[];
} {
  const types = config.options.types;
  if (!Array.isArray(types) || types.length === 0) {
    return { options: config.options, missingTypes: [] };
  }
  const containingFile = path.join(
    config.configDir,
    "__muninn_type_probe__.ts"
  );
  const missing: string[] = [];
  const kept: string[] = [];
  for (const name of types) {
    let resolvedFileName: string | undefined;
    try {
      resolvedFileName = tsModule.resolveTypeReferenceDirective(
        name,
        containingFile,
        config.options,
        tsModule.sys
      ).resolvedTypeReferenceDirective?.resolvedFileName;
    } catch {
      resolvedFileName = undefined;
    }
    if (resolvedFileName) kept.push(name);
    else missing.push(name);
  }
  if (missing.length === 0) {
    return { options: config.options, missingTypes: [] };
  }
  return {
    options: { ...config.options, types: kept },
    missingTypes: missing,
  };
}

function hasNodeModules(configDir: string, projectRoot: string): boolean {
  return directoriesUpToRoot(configDir, projectRoot).some((dir) => {
    try {
      return fs.statSync(path.join(dir, "node_modules")).isDirectory();
    } catch {
      return false;
    }
  });
}

function isBuiltinModule(specifier: string): boolean {
  return BUILTIN_MODULE_NAMES.has(specifier);
}

function isTestRunnerModule(specifier: string): boolean {
  if (
    specifier.startsWith("@types/") ||
    specifier.startsWith("@jest/") ||
    specifier.startsWith("@vitest/") ||
    specifier.startsWith("@testing-library/") ||
    specifier.startsWith("@playwright/")
  ) {
    return true;
  }
  const root = specifier.split("/")[0] ?? "";
  return TEST_RUNNER_MODULE_ROOTS.has(root);
}

/**
 * Returns why a diagnostic is an ambient/environment signal, or null when it is
 * a real contract diagnostic. This is the exact environment allowlist:
 * TS2688; TS2304/TS2593/TS2580/TS2584/TS2591 for the named globals above; and
 * TS2307 for Node builtins or test-runner/type-only modules.
 */
function environmentReason(
  diagnostic: ts.Diagnostic,
  tsModule: TypeScriptModule
): string | null {
  const message = tsModule.flattenDiagnosticMessageText(
    diagnostic.messageText,
    "\n"
  );
  if (diagnostic.code === 2688) return "missing type definition";
  const nameMatch = message.match(/Cannot find name '([^']+)'/);
  if (
    nameMatch &&
    AMBIENT_GLOBAL_NAMES.has(nameMatch[1]!) &&
    (diagnostic.code === 2304 ||
      diagnostic.code === 2593 ||
      diagnostic.code === 2580 ||
      diagnostic.code === 2584 ||
      diagnostic.code === 2591)
  ) {
    return `missing global '${nameMatch[1]}'`;
  }
  if (diagnostic.code === 2307) {
    const moduleMatch = message.match(/Cannot find module '([^']+)'/);
    if (
      moduleMatch &&
      (isBuiltinModule(moduleMatch[1]!) ||
        isTestRunnerModule(moduleMatch[1]!))
    ) {
      return `missing module '${moduleMatch[1]}'`;
    }
  }
  return null;
}

function installHint(missingTypes: string[]): string {
  const packages = missingTypes.map((name) =>
    name.startsWith("@") ? name : `@types/${name}`
  );
  return packages.length > 0
    ? `npm install --save-dev ${packages.join(" ")}`
    : "npm install";
}

function buildEnvironmentReport(
  projectRoot: string,
  config: LoadedConfigFile | null,
  missingTypes: string[],
  missingNodeModules: boolean,
  candidates: ts.Diagnostic[],
  tsModule: TypeScriptModule
): ContractEnvironmentReport {
  const configFile = config
    ? path.relative(projectRoot, config.configPath) || config.configPath
    : null;
  const parts: string[] = [
    "Environment is degraded; code contract diagnostics from ambient type libraries are consolidated into this single error.",
  ];
  if (missingTypes.length > 0) {
    parts.push(
      `Missing type definitions: ${missingTypes.join(", ")}.`
    );
  }
  if (missingNodeModules) {
    parts.push("node_modules is missing under the project root.");
  }
  if (candidates.length > 0) {
    const reasons = [
      ...new Set(
        candidates
          .map((diagnostic) => environmentReason(diagnostic, tsModule))
          .filter(Boolean)
      ),
    ];
    if (reasons.length > 0) {
      parts.push(
        `Unresolved ambient references: ${reasons.slice(0, 8).join(", ")}${reasons.length > 8 ? ", …" : ""}.`
      );
    }
  }
  parts.push(
    `Install the missing packages (${installHint(missingTypes)}) or pass --tsconfig <path> (MCP configFile/tsconfig) with a configuration whose types resolve.`
  );
  if (configFile) parts.push(`Selected config: ${configFile}.`);
  return {
    degraded: true,
    missingTypes,
    missingNodeModules,
    configFile,
    message: parts.join(" "),
  };
}

function environmentDiagnostic(
  report: ContractEnvironmentReport
): FormattedDiagnostic {
  return {
    filePath: report.configFile ?? "tsconfig.json",
    line: 1,
    character: 1,
    code: ENVIRONMENT_DIAGNOSTIC_CODE,
    category: "error",
    message: report.message ?? "Environment is degraded.",
    environment: true,
  };
}

function keepDiagnostic(
  diagnostic: ts.Diagnostic,
  projectRoot: string,
  targets: string[]
): boolean {
  if (!diagnostic.file) return true;
  const filePath = path.resolve(diagnostic.file.fileName);
  if (filePath.includes("node_modules")) return false;
  if (!isInsideRoot(projectRoot, filePath)) return false;
  if (targets.length === 0) return true;
  return targets.some((target) => path.resolve(target) === filePath);
}

function findProgramSourceFile(
  program: ts.Program,
  filePath: string
): ts.SourceFile | undefined {
  const normalized = path.resolve(filePath);
  return (
    program.getSourceFile(normalized) ||
    program.getSourceFile(normalized.replace(/\\/g, "/")) ||
    program.getSourceFiles().find(
      (sourceFile) => path.resolve(sourceFile.fileName) === normalized
    )
  );
}

function rootNamesForGroup(
  group: VerificationGroup,
  projectRoot: string
): string[] {
  const names = new Set<string>();
  if (group.config) {
    for (const fileName of group.config.fileNames) {
      names.add(path.resolve(fileName));
    }
  }
  for (const target of group.targets) names.add(path.resolve(target));
  if (names.size === 0) {
    const srcDir = path.join(projectRoot, "src");
    if (fs.existsSync(srcDir)) {
      for (const sourceFile of findSourceFilesInDir(srcDir)) {
        names.add(path.resolve(sourceFile));
      }
    }
  }
  return [...names];
}

function dedupeDiagnostics(
  diagnostics: ts.Diagnostic[],
  tsModule: TypeScriptModule
): ts.Diagnostic[] {
  const seen = new Set<string>();
  const unique: ts.Diagnostic[] = [];
  for (const diagnostic of diagnostics) {
    const key = `${diagnostic.file?.fileName}:${diagnostic.start}:${diagnostic.code}:${tsModule.flattenDiagnosticMessageText(diagnostic.messageText, "\n")}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(diagnostic);
  }
  return unique;
}

function dedupeFormatted(
  diagnostics: FormattedDiagnostic[]
): FormattedDiagnostic[] {
  const seen = new Set<string>();
  const unique: FormattedDiagnostic[] = [];
  for (const diagnostic of diagnostics) {
    const key = `${diagnostic.filePath}\u0000${diagnostic.line}\u0000${diagnostic.character}\u0000${diagnostic.code}\u0000${diagnostic.message}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(diagnostic);
  }
  return unique;
}

function compareFormatted(
  left: FormattedDiagnostic,
  right: FormattedDiagnostic
): number {
  const leftEnvironment = left.environment ? 0 : 1;
  const rightEnvironment = right.environment ? 0 : 1;
  if (leftEnvironment !== rightEnvironment) {
    return leftEnvironment - rightEnvironment;
  }
  if (left.filePath !== right.filePath) {
    return left.filePath < right.filePath ? -1 : 1;
  }
  if (left.line !== right.line) return left.line - right.line;
  if (left.character !== right.character) {
    return left.character - right.character;
  }
  if (left.code !== right.code) return left.code < right.code ? -1 : 1;
  if (left.message === right.message) return 0;
  return left.message < right.message ? -1 : 1;
}

/** Counts diagnostics by code before the output cap. */
export function summarizeDiagnostics(
  diagnostics: FormattedDiagnostic[]
): DiagnosticSummary {
  const counts: DiagnosticSummary = {};
  for (const diagnostic of diagnostics) {
    counts[diagnostic.code] = (counts[diagnostic.code] ?? 0) + 1;
  }
  const sorted: DiagnosticSummary = {};
  for (const code of Object.keys(counts).sort()) {
    sorted[code] = counts[code]!;
  }
  return sorted;
}

/** Human summary such as `TS2345 ×3, ENV ×1`. */
export function formatDiagnosticSummary(summary: DiagnosticSummary): string {
  return Object.entries(summary)
    .map(([code, count]) => `${code} ×${count}`)
    .join(", ");
}

export function contractDiagnosticTotal(
  summary: DiagnosticSummary | undefined
): number {
  return Object.values(summary ?? {}).reduce((total, count) => total + count, 0);
}

function mergeEnvironmentReports(
  reports: ContractEnvironmentReport[]
): ContractEnvironmentReport | undefined {
  if (reports.length === 0) return undefined;
  const missingTypes = [...new Set(reports.flatMap((report) => report.missingTypes))];
  const messages = [...new Set(reports.map((report) => report.message).filter((message): message is string => Boolean(message)))];
  return {
    degraded: reports.some((report) => report.degraded),
    missingTypes,
    missingNodeModules: reports.some((report) => report.missingNodeModules),
    configFile:
      reports.find((report) => report.configFile)?.configFile ?? null,
    message: messages.length > 0 ? messages.join(" ") : null,
  };
}

function finalizeDiagnostics(
  formatted: FormattedDiagnostic[],
  environment: ContractEnvironmentReport | undefined,
  configFiles: Set<string>
): ContractVerificationResult {
  const sorted = dedupeFormatted(formatted).sort(compareFormatted);
  const summary = summarizeDiagnostics(sorted);
  const errorsCount = sorted.filter(
    (diagnostic) => diagnostic.category === "error"
  ).length;
  return {
    valid: errorsCount === 0,
    errorsCount,
    diagnostics: sorted.slice(0, MAX_CONTRACT_DIAGNOSTICS),
    summary,
    truncated: sorted.length > MAX_CONTRACT_DIAGNOSTICS,
    environment,
    configFiles: [...configFiles].sort(),
  };
}

/**
 * Verifies TypeScript compilation contracts for the given project and files.
 *
 * Each target selects the nearest tsconfig that includes it (test configs are
 * preferred for test files), unless `configFile`/`tsconfig` overrides the
 * choice. The program is built from the selected config's rootNames plus the
 * targets, so ambient declarations are visible, while only diagnostics for the
 * requested files are reported. Missing type libraries are consolidated into
 * one `environment: true` diagnostic; real contract errors stay per file.
 */
export function verifyTypeScriptContracts(
  projectRoot: string,
  filePaths?: string[],
  options: ContractVerificationOptions = {}
): ContractVerificationResult {
  const resolvedRoot = path.resolve(projectRoot);
  const tsModule = requireTypeScript(resolvedRoot);

  // 1. Resolve and validate target files for path traversal and missing files (SEC-001, REV-003)
  const targetResolution = resolveTargetFiles(resolvedRoot, filePaths);
  if (!targetResolution.success) {
    return targetResolution.failure;
  }
  const targetFiles = targetResolution.targetFiles;
  const override = options.configFile ?? options.tsconfig ?? null;

  // 2. Select the config(s) for the targets.
  const builtGroups = buildGroups(resolvedRoot, targetFiles, override);
  if ("failure" in builtGroups) {
    return builtGroups.failure;
  }

  const formatted: FormattedDiagnostic[] = [];
  const environmentReports: ContractEnvironmentReport[] = [];
  const configFiles = new Set<string>();

  for (const group of builtGroups.groups) {
    const config = group.config;
    if (config) {
      const relativeConfig =
        path.relative(resolvedRoot, config.configPath) || config.configPath;
      configFiles.add(relativeConfig);
    }

    // 3. Fail closed on configuration parse errors for this config.
    if (config && config.errors.length > 0) {
      for (const error of config.errors) {
        const diagnostic = formatDiagnostic(error, resolvedRoot);
        if (!error.file) diagnostic.filePath = config.configPath;
        formatted.push(diagnostic);
      }
      continue;
    }

    const { options: effectiveOptions, missingTypes } = config
      ? resolveTypesForConfig(config, tsModule)
      : { options: { ...defaultCompilerOptions(tsModule) }, missingTypes: [] };
    const configDir = config?.configDir ?? resolvedRoot;
    const nodeModulesMissing = !hasNodeModules(configDir, resolvedRoot);
    const rootNames = rootNamesForGroup(group, resolvedRoot);
    if (rootNames.length === 0) continue;

    // 4. Build the program with the config's rootNames plus the targets so
    //    ambient .d.ts files are present even when only one target is checked.
    const program = tsModule.createProgram({
      rootNames,
      options: effectiveOptions,
    });

    const rawDiagnostics: ts.Diagnostic[] = [];
    if (group.targets.length === 0) {
      rawDiagnostics.push(...tsModule.getPreEmitDiagnostics(program));
    } else {
      rawDiagnostics.push(...program.getOptionsDiagnostics());
      rawDiagnostics.push(...program.getGlobalDiagnostics());
      for (const target of group.targets) {
        const sourceFile = findProgramSourceFile(program, target);
        if (!sourceFile) continue;
        rawDiagnostics.push(
          ...program.getSyntacticDiagnostics(sourceFile),
          ...program.getSemanticDiagnostics(sourceFile)
        );
      }
    }

    const filtered = dedupeDiagnostics(rawDiagnostics, tsModule).filter(
      (diagnostic) => keepDiagnostic(diagnostic, resolvedRoot, group.targets)
    );

    // 5. Classify environment noise and collapse it to one actionable error.
    const environmentCandidates = filtered.filter(
      (diagnostic) => environmentReason(diagnostic, tsModule) !== null
    );
    const explicitEnvironment = environmentCandidates.some((diagnostic) =>
      EXPLICIT_ENVIRONMENT_CODES.has(diagnostic.code)
    );
    const degraded =
      missingTypes.length > 0 ||
      explicitEnvironment ||
      (nodeModulesMissing && environmentCandidates.length > 0);
    let kept = filtered;
    if (degraded) {
      kept = filtered.filter(
        (diagnostic) => environmentReason(diagnostic, tsModule) === null
      );
      const report = buildEnvironmentReport(
        resolvedRoot,
        config,
        missingTypes,
        nodeModulesMissing,
        environmentCandidates,
        tsModule
      );
      environmentReports.push(report);
      formatted.push(environmentDiagnostic(report));
    }

    for (const diagnostic of kept) {
      const formattedDiagnostic = formatDiagnostic(diagnostic, resolvedRoot);
      if (!diagnostic.file && config) {
        formattedDiagnostic.filePath = config.configPath;
      }
      formatted.push(formattedDiagnostic);
    }
  }

  return finalizeDiagnostics(
    formatted,
    mergeEnvironmentReports(environmentReports),
    configFiles
  );
}

/**
 * Formats a ContractVerificationResult into a markdown report suitable for
 * gate evaluation and thinker fix prompts. The returned diagnostics are
 * already bounded by the contract cap.
 */
export function formatDiagnosticsReport(
  result: ContractVerificationResult
): string {
  if (result.valid) {
    return "### TypeScript Compiler Contract: 🟢 PASSED\n\nNo compilation type errors detected.";
  }

  const summary =
    result.summary ?? summarizeDiagnostics(result.diagnostics);
  const total = contractDiagnosticTotal(summary);
  const lines: string[] = [
    `### TypeScript Compiler Contract: 🔴 BLOCKED`,
    `Found ${result.errorsCount} type compilation error(s):`,
    `Summary: ${formatDiagnosticSummary(summary)}`,
    "",
  ];

  for (const d of result.diagnostics) {
    lines.push(
      `- **${d.filePath}:${d.line}:${d.character}** [${d.code}] (${d.category.toUpperCase()}${d.environment ? " · ENVIRONMENT" : ""}): ${d.message}`
    );
    if (d.snippet) {
      lines.push("```typescript\n" + d.snippet + "\n```");
    }
  }
  if (result.truncated && total > result.diagnostics.length) {
    lines.push(
      `+${total - result.diagnostics.length} more diagnostic(s) omitted; see the summary above.`
    );
  }

  lines.push("\n### Overall gate: 🔴");
  lines.push(
    `🛑 BLOCKED: TypeScript compilation contract errors found (${result.errorsCount} error(s)).`
  );

  return lines.join("\n");
}

export const TypeValidator = {
  check: verifyTypeScriptContracts,
  formatReport: formatDiagnosticsReport,
  DEFAULT_COMPILER_OPTIONS,
};
