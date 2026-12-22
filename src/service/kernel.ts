/**
 * Budgeted memory kernel.
 *
 * The kernel is a compact, deterministic distillation of active project memory
 * ready to paste into a prompt. Its size is bounded in estimated tokens, where
 * one token is `ceil(characters / 4)` — the same rough ratio used by the rest
 * of the agent-facing budget surfaces, expressed in tokens instead of chars.
 *
 * Selection is deterministic: active observations (with project-over-global
 * shadowing already resolved) are ranked by importance, recency and scope, then
 * stable-broken by observation id. Entries are appended while they fit; the
 * first entry that does not fit is cut at a word boundary and visibly marked
 * `[truncated]`. The final Markdown, including the header and stats comment,
 * never exceeds the requested token budget.
 */
import {
  computeRecencyFactor,
  DEFAULT_RECENCY_HALF_LIFE_DAYS,
} from "./search-ranking.js";
import { timestampMillis } from "./as-of.js";

/** Default kernel budget in estimated tokens (`ceil(chars / 4)`). */
export const DEFAULT_KERNEL_BUDGET_TOKENS = 2_000;
/** Backwards/readability alias for the same default. */
export const DEFAULT_KERNEL_BUDGET = DEFAULT_KERNEL_BUDGET_TOKENS;

export const KERNEL_HEADER_VERSION = "v1";
export const KERNEL_TRUNCATION_MARKER = "[truncated]";
export const KERNEL_BUDGET_RULE =
  "a positive integer number of tokens (e.g. --budget 2000)";

/** Recency component uses the same exponential decay/half-life as search. */
export const KERNEL_RECENCY_HALF_LIFE_DAYS = DEFAULT_RECENCY_HALF_LIFE_DAYS;

/**
 * Importance weights used when there is no query, so BM25 cannot contribute.
 * Decisions and architecture notes are the most durable context, followed by
 * conventions, bug fixes and discoveries. A keyed entry is structured and
 * therefore slightly preferred, and project scope outranks global scope on a tie.
 */
export const KERNEL_CATEGORY_IMPORTANCE: Readonly<Record<string, number>> = {
  decision: 0.24,
  architecture: 0.2,
  convention: 0.16,
  bugfix: 0.12,
  discovery: 0.08,
};
export const KERNEL_UNKNOWN_CATEGORY_IMPORTANCE = 0.04;
export const KERNEL_KEYED_IMPORTANCE = 0.12;
export const KERNEL_PROJECT_SCOPE_IMPORTANCE = 0.08;

export type KernelScope = "project" | "global";

export interface KernelCandidate {
  id: string;
  category: string;
  title: string;
  content: string;
  topic_key: string | null;
  scope?: string | null;
  created_at: string;
  updated_at: string;
}

export interface KernelHandoff {
  goal: string;
  state: string;
  next_steps: string[];
  open_questions?: string[];
  branch?: string | null;
}

export interface KernelOptions {
  budget?: number | null;
  projectOnly?: boolean | null;
  project_only?: boolean | null;
  asOf?: string | Date | number | null;
  as_of?: string | Date | number | null;
  stats?: boolean | null;
  /** Injected clock for expiry filtering (epoch ms, Date or ISO). */
  now?: number | Date | string | null;
}

export interface KernelEntry {
  id: string;
  topicKey: string | null;
  category: string;
  scope: KernelScope;
  text: string;
  tokens: number;
}

export interface KernelResult {
  budget: number;
  usedTokens: number;
  entries: KernelEntry[];
  truncated: boolean;
  omitted: number;
  /** Active observations omitted because their expiry was at or before now. */
  omittedExpired: number;
  markdown: string;
  asOf?: string;
  /** Estimated tokens of the complete, unbudgeted kernel content. */
  fullTokens: number;
  /** Estimated tokens saved by the budget against the complete kernel. */
  savedTokens: number;
}

export interface KernelRankedCandidate extends KernelCandidate {
  importance: number;
  recencyFactor: number;
  score: number;
}

export interface KernelBuildInput {
  projectName: string;
  budget: number;
  candidates: ReadonlyArray<KernelCandidate>;
  handoff?: KernelHandoff | null;
  asOf?: string | null;
  /** Clock used for recency ranking; defaults to the latest candidate time. */
  nowMs?: number;
  /** Count of active observations excluded because they were expired. */
  omittedExpired?: number;
  /**
   * Estimated tokens of the complete session brief used for the savings
   * statistic; defaults to the complete unbudgeted kernel content.
   */
  baselineTokens?: number | null;
}

/** Estimated tokens for a string: `ceil(chars / 4)`. */
export function estimateKernelTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/** Validate a numeric kernel budget; `null`/`undefined` uses the default. */
export function resolveKernelBudget(value: unknown): number {
  if (value === undefined || value === null) {
    return DEFAULT_KERNEL_BUDGET_TOKENS;
  }
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    !Number.isInteger(value) ||
    value <= 0 ||
    !Number.isSafeInteger(value)
  ) {
    const shown =
      typeof value === "string" ? JSON.stringify(value) : String(value);
    throw new Error(
      `kernel budget must be ${KERNEL_BUDGET_RULE} (got ${shown})`
    );
  }
  return value;
}

function kernelImportance(candidate: KernelCandidate): number {
  const category = String(candidate.category ?? "").toLocaleLowerCase();
  const categoryScore =
    KERNEL_CATEGORY_IMPORTANCE[category] ?? KERNEL_UNKNOWN_CATEGORY_IMPORTANCE;
  const keyed =
    typeof candidate.topic_key === "string" && candidate.topic_key.trim()
      ? KERNEL_KEYED_IMPORTANCE
      : 0;
  const scope =
    candidate.scope === "global" ? 0 : KERNEL_PROJECT_SCOPE_IMPORTANCE;
  return categoryScore + keyed + scope;
}

/**
 * Rank kernel candidates deterministically: importance + recency + scope,
 * with a stable ascending-id tie-break. Unlike search there is no query, so
 * BM25 is zero and the existing recency decay component is reused directly.
 * When no clock is supplied, recency is measured relative to the newest
 * candidate, making identical inputs produce identical output at any wall time.
 */
export function rankKernelCandidates<T extends KernelCandidate>(
  candidates: ReadonlyArray<T>,
  options: { nowMs?: number } = {}
): Array<T & KernelRankedCandidate> {
  if (candidates.length === 0) return [];
  let latest = 0;
  for (const candidate of candidates) {
    const stamp = timestampMillis(candidate.updated_at || candidate.created_at);
    if (stamp > latest) latest = stamp;
  }
  const nowMs = options.nowMs ?? latest;
  const ranked = candidates.map((candidate) => {
    const importance = kernelImportance(candidate);
    const recencyFactor = computeRecencyFactor(
      candidate.updated_at || candidate.created_at,
      nowMs,
      KERNEL_RECENCY_HALF_LIFE_DAYS
    );
    return {
      ...candidate,
      importance,
      recencyFactor,
      score: importance + recencyFactor,
    };
  });
  ranked.sort((left, right) => {
    if (right.score !== left.score) return right.score - left.score;
    if (left.id === right.id) return 0;
    return left.id < right.id ? -1 : 1;
  });
  return ranked;
}

function summarizeKernelLine(value: string, maxChars: number): string {
  const flat = String(value ?? "").replace(/\s+/g, " ").trim();
  if (flat.length <= maxChars) return flat;
  const cut = flat.slice(0, maxChars);
  const lastSpace = cut.lastIndexOf(" ");
  const body = lastSpace > maxChars * 0.6 ? cut.slice(0, lastSpace) : cut;
  return `${body.trim()} …`;
}

/** Summarized handoff section rendered first so continuity is protected. */
export function renderKernelHandoff(handoff: KernelHandoff): string {
  const lines: string[] = ["## Handoff"];
  lines.push(`Goal: ${summarizeKernelLine(handoff.goal, 200)}`);
  lines.push(`State: ${summarizeKernelLine(handoff.state, 250)}`);
  if (handoff.branch) {
    lines.push(`Branch: ${summarizeKernelLine(handoff.branch, 80)}`);
  }
  const steps = (handoff.next_steps ?? [])
    .map((step) => String(step).replace(/\s+/g, " ").trim())
    .filter(Boolean);
  if (steps.length > 0) {
    const visible = steps
      .slice(0, 3)
      .map((step, index) => `${index + 1}. ${summarizeKernelLine(step, 100)}`);
    lines.push(
      `Next steps: ${visible.join(" ")}` +
        (steps.length > 3 ? ` (+${steps.length - 3} more)` : "")
    );
  }
  const questions = (handoff.open_questions ?? [])
    .map((question) => String(question).replace(/\s+/g, " ").trim())
    .filter(Boolean);
  if (questions.length > 0) {
    const visible = questions
      .slice(0, 3)
      .map((question) => `- ${summarizeKernelLine(question, 100)}`);
    lines.push(
      `Open questions: ${visible.join(" ")}` +
        (questions.length > 3 ? ` (+${questions.length - 3} more)` : "")
    );
  }
  return lines.join("\n");
}

function sanitizeKernelProjectName(name: string): string {
  const flat = String(name ?? "project")
    .replace(/\s+/g, " ")
    .trim();
  return flat || "project";
}

function kernelEntryMeta(candidate: KernelCandidate): string {
  const rawKey =
    typeof candidate.topic_key === "string" ? candidate.topic_key.trim() : "";
  const key = (rawKey || "-").replace(/\s+/g, " ");
  const category = String(candidate.category ?? "unknown")
    .replace(/\s+/g, " ")
    .trim();
  const scope = candidate.scope === "global" ? "global" : "project";
  return `- [${category}] topicKey=${key} (${scope})`;
}

function renderKernelHeader(
  projectName: string,
  entries: string | number,
  usedTokens: string | number,
  budget: string | number
): string {
  return `<!-- muninn kernel ${KERNEL_HEADER_VERSION} project=${sanitizeKernelProjectName(
    projectName
  )} entries=${entries} tokens=${usedTokens}/${budget} -->`;
}

function renderKernelStatsLine(input: {
  omitted: string | number;
  omittedExpired: string | number;
  truncated: boolean;
  savedTokens: string | number;
  fullTokens: string | number;
  asOf?: string | null;
}): string {
  const fields = [
    `omitted=${input.omitted}`,
    `omittedExpired=${input.omittedExpired}`,
    `truncated=${input.truncated ? "true" : "false"}`,
    `savedTokens=${input.savedTokens}`,
    `fullTokens=${input.fullTokens}`,
  ];
  if (input.asOf) fields.push(`asOf=${input.asOf}`);
  return `<!-- muninn kernel stats ${fields.join(" ")} -->`;
}

function maxIntToken(value: number): string {
  const normalized = Math.max(0, Math.trunc(Number.isFinite(value) ? value : 0));
  const digits = Math.max(1, String(normalized).length);
  return "9".repeat(digits);
}

/**
 * Truncate text at a word boundary so the result (including the marker and a
 * separating space) fits within `maxChars`. Returns null when not even the
 * marker and one content character fit.
 */
export function truncateKernelText(
  text: string,
  maxChars: number,
  marker: string = KERNEL_TRUNCATION_MARKER
): string | null {
  if (!Number.isFinite(maxChars) || maxChars <= 0) return null;
  if (text.length <= maxChars) return text;
  if (maxChars < marker.length + 1) {
    return maxChars >= marker.length ? marker.slice(0, maxChars) : null;
  }
  const suffix = ` ${marker}`;
  const textBudget = maxChars - suffix.length;
  if (textBudget <= 0) {
    return maxChars >= marker.length ? marker.slice(0, maxChars) : null;
  }
  let cut = text.slice(0, textBudget);
  if (cut.length < text.length) {
    const nextChar = text[textBudget] ?? "";
    if (nextChar && !/\s/.test(nextChar)) {
      let boundary = -1;
      for (let index = cut.length - 1; index >= 0; index -= 1) {
        if (/\s/.test(cut[index] ?? "")) {
          boundary = index;
          break;
        }
      }
      if (boundary > 0) {
        cut = cut.slice(0, boundary);
      }
    }
  }
  cut = cut.trimEnd();
  if (!cut) {
    return maxChars >= marker.length ? marker.slice(0, maxChars) : null;
  }
  return `${cut}${suffix}`;
}

/**
 * Pack ranked candidates and the optional handoff into the kernel Markdown.
 * The output never exceeds `budget * 4` characters (and therefore never exceeds
 * `budget` estimated tokens). `usedTokens` always equals
 * `ceil(markdown.length / 4)` and the header reports that exact value.
 */
export function buildKernelResult(input: KernelBuildInput): KernelResult {
  const budget = resolveKernelBudget(input.budget);
  const maxChars = budget * 4;
  const projectName = sanitizeKernelProjectName(input.projectName);
  const asOf = input.asOf?.trim() || null;
  const ranked = rankKernelCandidates(input.candidates, {
    nowMs: input.nowMs,
  });

  const fullEntryBlocks = ranked.map(
    (candidate) => `${kernelEntryMeta(candidate)}\n${candidate.content}`
  );
  const fullHandoff = input.handoff ? renderKernelHandoff(input.handoff) : null;
  const fullBlocks = fullHandoff
    ? [fullHandoff, ...fullEntryBlocks]
    : fullEntryBlocks;
  const kernelContentTokens = estimateKernelTokens(fullBlocks.join("\n\n"));
  const fullTokens =
    typeof input.baselineTokens === "number" &&
    Number.isFinite(input.baselineTokens) &&
    input.baselineTokens >= 0
      ? Math.ceil(input.baselineTokens)
      : kernelContentTokens;
  const rawOmittedExpired = input.omittedExpired ?? 0;
  const omittedExpired = Number.isFinite(rawOmittedExpired)
    ? Math.max(0, Math.trunc(rawOmittedExpired))
    : 0;
  const expiredWarning =
    omittedExpired > 0
      ? `_Warning: ${omittedExpired} expired observation(s) omitted._`
      : null;

  const headerMax = renderKernelHeader(
    projectName,
    maxIntToken(ranked.length),
    maxIntToken(budget),
    budget
  );

  const finishHeaderOnly = (): KernelResult => {
    const omitted = ranked.length;
    const truncated = omitted > 0 || Boolean(input.handoff);
    let used = Math.min(budget, 1);
    let markdown = "";
    let clipped = false;
    for (let attempt = 0; attempt < 32; attempt += 1) {
      const candidateMarkdown = renderKernelHeader(
        projectName,
        0,
        used,
        budget
      );
      if (candidateMarkdown.length > maxChars) {
        // The full header with this token count cannot fit; use the longest
        // bounds-consistent prefix instead of printing a misleading value.
        markdown = renderKernelHeader(
          projectName,
          0,
          budget,
          budget
        ).slice(0, Math.max(0, maxChars));
        clipped = true;
        break;
      }
      const actual = estimateKernelTokens(candidateMarkdown);
      if (actual === used) {
        markdown = candidateMarkdown;
        break;
      }
      used = actual;
    }
    if (!markdown) {
      markdown = renderKernelHeader(projectName, 0, budget, budget).slice(
        0,
        Math.max(0, maxChars)
      );
      clipped = true;
    }
    const usedTokens = estimateKernelTokens(markdown);
    return {
      budget,
      usedTokens,
      entries: [],
      truncated:
        truncated ||
        clipped ||
        markdown !==
          renderKernelHeader(projectName, 0, usedTokens, budget),
      omitted,
      omittedExpired,
      markdown,
      ...(asOf ? { asOf } : {}),
      fullTokens,
      savedTokens: Math.max(0, fullTokens - usedTokens),
    };
  };

  if (maxChars < headerMax.length) {
    return finishHeaderOnly();
  }

  const statsWorst = renderKernelStatsLine({
    omitted: maxIntToken(ranked.length),
    omittedExpired: maxIntToken(omittedExpired),
    truncated: false,
    savedTokens: maxIntToken(fullTokens),
    fullTokens: maxIntToken(fullTokens),
    asOf,
  });
  const statsIncluded =
    maxChars >= headerMax.length + 1 + statsWorst.length + 2;
  const statsReserve = statsIncluded ? 1 + statsWorst.length : 0;
  const warningIncluded =
    expiredWarning !== null &&
    maxChars >=
      headerMax.length + statsReserve + 1 + expiredWarning.length + 2;
  const headReserveLength =
    headerMax.length +
    statsReserve +
    (warningIncluded && expiredWarning ? 1 + expiredWarning.length : 0);
  const bodyBudgetChars = Math.max(0, maxChars - headReserveLength - 2);

  let remaining = bodyBudgetChars;
  const blocks: string[] = [];
  let handoffTruncated = false;
  if (input.handoff) {
    const handoffBlock = renderKernelHandoff(input.handoff);
    if (handoffBlock.length <= remaining) {
      blocks.push(handoffBlock);
      remaining -= handoffBlock.length;
    } else {
      const partialHandoff = truncateKernelText(
        handoffBlock,
        remaining,
        KERNEL_TRUNCATION_MARKER
      );
      if (partialHandoff) {
        blocks.push(partialHandoff);
        remaining -= partialHandoff.length;
      }
      handoffTruncated = true;
    }
  }

  const entries: KernelEntry[] = [];
  let partialEntry = false;
  for (const candidate of ranked) {
    const meta = kernelEntryMeta(candidate);
    const fullBlock = `${meta}\n${candidate.content}`;
    const separator = blocks.length > 0 ? 2 : 0;
    if (separator + fullBlock.length <= remaining) {
      blocks.push(fullBlock);
      remaining -= separator + fullBlock.length;
      entries.push({
        id: candidate.id,
        topicKey:
          typeof candidate.topic_key === "string"
            ? candidate.topic_key.trim() || null
            : null,
        category: candidate.category,
        scope: candidate.scope === "global" ? "global" : "project",
        text: candidate.content,
        tokens: estimateKernelTokens(candidate.content),
      });
      continue;
    }

    const availableBlock = remaining - separator;
    const metaPrefix = `${meta}\n`;
    let partialText: string | null = null;
    if (availableBlock > metaPrefix.length) {
      partialText = truncateKernelText(
        candidate.content,
        availableBlock - metaPrefix.length,
        KERNEL_TRUNCATION_MARKER
      );
    }
    if (partialText !== null) {
      const partialBlock = `${metaPrefix}${partialText}`;
      blocks.push(partialBlock);
      remaining -= separator + partialBlock.length;
      entries.push({
        id: candidate.id,
        topicKey:
          typeof candidate.topic_key === "string"
            ? candidate.topic_key.trim() || null
            : null,
        category: candidate.category,
        scope: candidate.scope === "global" ? "global" : "project",
        text: partialText,
        tokens: estimateKernelTokens(partialText),
      });
      partialEntry = true;
    }
    // Stop at the first entry that does not fit in full; the rest are omitted.
    break;
  }

  const omitted = ranked.length - entries.length;
  const truncated =
    omitted > 0 || partialEntry || handoffTruncated;
  const body = blocks.join("\n\n");

  let usedTokens = budget;
  let markdown = "";
  for (let attempt = 0; attempt < 64; attempt += 1) {
    const header = renderKernelHeader(
      projectName,
      entries.length,
      usedTokens,
      budget
    );
    const savedTokens = Math.max(0, fullTokens - usedTokens);
    const rawStatsLine = statsIncluded
      ? renderKernelStatsLine({
          omitted,
          omittedExpired,
          truncated,
          savedTokens,
          fullTokens,
          asOf,
        })
      : null;
    const statsLine =
      rawStatsLine !== null
        ? rawStatsLine.length < statsWorst.length
          ? `${rawStatsLine.slice(0, -4)}${" ".repeat(
              statsWorst.length - rawStatsLine.length
            )} -->`
          : rawStatsLine
        : null;
    const headLines = [header];
    if (statsLine) headLines.push(statsLine);
    if (warningIncluded && expiredWarning) headLines.push(expiredWarning);
    const head = headLines.join("\n");
    markdown = body ? `${head}\n\n${body}` : head;
    const actual = estimateKernelTokens(markdown);
    if (actual === usedTokens) break;
    usedTokens = actual;
  }

  const coherentUsedTokens = estimateKernelTokens(markdown);
  return {
    budget,
    usedTokens: coherentUsedTokens,
    entries,
    truncated,
    omitted,
    omittedExpired,
    markdown,
    ...(asOf ? { asOf } : {}),
    fullTokens,
    savedTokens: Math.max(0, fullTokens - coherentUsedTokens),
  };
}
