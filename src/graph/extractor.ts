/**
 * Structural extraction for the code graph.
 *
 * Tier A uses the TypeScript compiler for TypeScript/JavaScript: precise spans,
 * imports, heritage and local call sites. Every other language gets a
 * grammar-free heuristic scan (Tier C) so a project is never a blank graph. Both
 * produce the same shape and every edge carries its confidence.
 */
import { detectLanguage, isGeneratedFile, isTestFile } from "./languages.js";
import { extractHeuristic } from "./heuristic.js";
import {
  extractDockerfile,
  extractHcl,
  extractMakefile,
  extractYaml,
} from "./structures.js";
import {
  loadTypeScript,
  requireTypeScript,
  type TypeScriptModule,
} from "../util/typescript.js";
import { extractTypeScriptWith } from "./extractor-ts.js";
import type { ExtractedFile } from "./types.js";

export { extractHeuristic };

let typescriptModule: TypeScriptModule | null | undefined;

/**
 * Injects the TypeScript module used by Tier A extraction. `null` explicitly
 * disables Tier A, so `extractFile` falls back to the heuristic. When never
 * called, `extractFile` resolves TypeScript through the lazy loader.
 */
export function setTypeScriptModule(ts: TypeScriptModule | null): void {
  typescriptModule = ts;
}

export function extractTypeScript(
  filePath: string,
  sourceText: string
): ExtractedFile {
  const ts = typescriptModule ?? requireTypeScript();
  return extractTypeScriptWith(ts, filePath, sourceText);
}

/** Extracts a file with the best available tier. */
export function extractFile(
  filePath: string,
  sourceText: string
): ExtractedFile {
  const language = detectLanguage(filePath);
  const ts =
    typescriptModule !== undefined
      ? typescriptModule
      : loadTypeScript()?.ts ?? null;
  let extracted: ExtractedFile;
  switch (language) {
    case "typescript":
    case "javascript":
      extracted = ts
        ? extractTypeScriptWith(ts, filePath, sourceText)
        : extractHeuristic(filePath, sourceText);
      break;
    case "terraform":
    case "hcl":
      extracted = extractHcl(filePath, sourceText);
      break;
    case "yaml":
      extracted = extractYaml(filePath, sourceText);
      break;
    case "dockerfile":
      extracted = extractDockerfile(filePath, sourceText);
      break;
    case "make":
      extracted = extractMakefile(filePath, sourceText);
      break;
    default:
      extracted = extractHeuristic(filePath, sourceText);
  }
  if (isGeneratedFile(filePath)) {
    // Generated files are indexed (agents still ask about them) but flagged.
    return { ...extracted, language: extracted.language };
  }
  if (isTestFile(filePath)) {
    return { ...extracted, language: extracted.language };
  }
  return extracted;
}
