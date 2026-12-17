/** Shared helpers for the Tier A and Tier C extractors. */
import type { ExtractedSymbol } from "./types.js";

export const MAX_SIGNATURE = 240;

export function collectDoc(rawLines: string[], startLine: number): string | null {
  const docs: string[] = [];
  for (let index = startLine - 2; index >= 0 && docs.length < 12; index--) {
    const line = rawLines[index]?.trim() ?? "";
    if (line.length === 0) {
      if (docs.length > 0) break;
      continue;
    }
    if (
      line.startsWith("//") ||
      line.startsWith("#") ||
      line.startsWith("*") ||
      line.startsWith("/*") ||
      line.startsWith("--") ||
      line.startsWith('"""') ||
      line.startsWith("'''")
    ) {
      docs.unshift(line.replace(/^\/\*\*?|^\/\/\/?|^\*\s?|^#\s?|^--\s?/g, "").trim());
      continue;
    }
    break;
  }
  const doc = docs.filter(Boolean).join(" ").trim();
  return doc ? doc.slice(0, 500) : null;
}

export function makeBuilder(filePath: string) {
  const used = new Set<string>();
  function qualify(symbol: ExtractedSymbol): string {
    const base = `${filePath}::${symbol.parentName ? `${symbol.parentName}.` : ""}${symbol.name}`;
    let candidate = base;
    let suffix = 2;
    while (used.has(candidate)) {
      candidate = `${base}@${symbol.startLine}#${suffix}`;
      suffix += 1;
    }
    used.add(candidate);
    return candidate;
  }
  return { qualify };
}
