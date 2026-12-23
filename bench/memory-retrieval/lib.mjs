#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { performance } from "node:perf_hooks";

export const TOPIC_KEY_PREFIX = "longmemeval.";
export const DEFAULT_K = 5;
export const MAX_K = 20;
export const DEFAULT_KERNEL_BUDGET = 2000;
export const RESULTS_SCHEMA = 2;
export const MODE_PER_QUESTION = "per-question";
export const MODE_POOLED = "pooled";
export const DEFAULT_MODE = MODE_PER_QUESTION;
export const POOLED_KERNEL_MAX_BRIEF_TOKENS = 1_000_000;
export const RANKING_MODEL_ID = "muninn-search-lexical-tiered-v1";
export const RANKING_MODEL_DESCRIPTION =
  "MemoryService.search() — tiered FTS5 BM25 + topic-key boost + recency + entity boost (project scope)";
export const TOKEN_RULE = "ceil(UTF-8 bytes / 4)";
export const SEARCH_CONTEXT_RULE =
  "Top-k search results rendered as '[rank] topicKey\\ntitle\\ncontent', joined by blank lines; tokens = ceil(UTF-8 bytes / 4).";
export const USAGE = `Muninn memory-retrieval harness

Usage:
  node bench/memory-retrieval/run.mjs ingest --dataset <dataset.json>
        [--home <dir>] [--project <dir>] [--out <dir>] [--pooled] [--keep-project] [--json]
  node bench/memory-retrieval/run.mjs eval --dataset <dataset.json> --out <dir>
        [--home <dir>] [--project <dir>] [--k <1..20>] [--kernel-budget <tokens>]
        [--max-tokens <tokens>] [--model <label>] [--pooled] [--keep-project] [--json]
  node bench/memory-retrieval/run.mjs all --dataset <dataset.json> --out <dir>
        [--home <dir>] [--project <dir>] [--k <1..20>] [--kernel-budget <tokens>]
        [--max-tokens <tokens>] [--model <label>] [--pooled] [--keep-project] [--json]
  node bench/memory-retrieval/run.mjs help

Dataset format: LongMemEval-S JSON array of questions with question_id, question,
answer, haystack_sessions (list of {role, content} message lists),
haystack_session_ids and answer_session_ids.

Commands:
  ingest  Default per-question: for each question, create an isolated project under
          <project>/questions/q-NNNN, ingest only that question's haystack sessions
          (category note, topicKey longmemeval.<session_id>, scope project), time it,
          then delete the project and its storage unless --keep-project. With --pooled,
          ingest every unique haystack session once into one shared project.
  eval    Default per-question: ingest each question's isolated haystack project, run
          MemoryService.search() at top-k (default 5), measure query latency, then delete
          the project unless --keep-project. With --pooled, evaluate the shared project.
          Reports recall@k, MRR, precision@k, injected tokens, latency p50/p95 and
          full-context baselines (full haystack dump, full memory brief, memory kernel).
  all     Run ingest and eval in one isolated home (per-question by default, pooled with
          --pooled).

Protocols:
  per-question (default)  Each question is evaluated against ONLY its own haystack in a
                          fresh project under a shared scratch MUNINN_HOME; projects are
                          removed between questions unless --keep-project.
  pooled (--pooled)       All unique haystack sessions are ingested into one shared
                          project and every question searches the pooled corpus.

Options:
  --dataset <path>       LongMemEval-S JSON dataset (required)
  --home <dir>           Isolated MUNINN_HOME reused across questions
                         (default: tmp/muninn-memory-retrieval/<sha>/home)
  --project <dir>        Isolated project root (pooled) or per-question project base
                         (default: tmp/muninn-memory-retrieval/<sha>/project)
  --out <dir>            Output directory for results.md, results.json, timings.json
                         (required for eval/all; optional ingest.json for ingest)
  --k <n>                Top-k for search ranking, integer 1..20 (default ${DEFAULT_K})
  --kernel-budget <n>    memory kernel token budget (default ${DEFAULT_KERNEL_BUDGET})
  --budget <n>           Alias of --kernel-budget
  --max-tokens <n>       Cap injected search evidence to n estimated tokens
                         (positive integer; default: unlimited)
  --model <label>        Ranking model label written to results.json (default ${RANKING_MODEL_ID})
  --pooled               Use the legacy pooled-corpus protocol instead of per-question
  --per-question         Explicitly select the default per-question protocol
  --keep-project         Keep per-question projects and storage instead of deleting them
  --json                 Print JSON instead of Markdown/summary text
  -h, --help             Show this help
`;

export class HarnessUsageError extends Error {
  constructor(message) {
    super(message);
    this.name = "HarnessUsageError";
  }
}

function roundNumber(value, digits = 6) {
  const number = Number(value);
  if (!Number.isFinite(number)) return 0;
  const factor = 10 ** digits;
  return Math.round(number * factor) / factor;
}

function mean(values) {
  const nums = values.filter((value) => Number.isFinite(value));
  if (nums.length === 0) return 0;
  return nums.reduce((sum, value) => sum + value, 0) / nums.length;
}

function sum(values) {
  return values
    .filter((value) => Number.isFinite(value))
    .reduce((total, value) => total + value, 0);
}

export function nearestRankPercentile(values, percentile) {
  const nums = values
    .filter((value) => Number.isFinite(value))
    .sort((left, right) => left - right);
  if (nums.length === 0) return 0;
  const rank = Math.ceil(percentile * nums.length);
  const index = Math.min(nums.length - 1, Math.max(0, rank - 1));
  return nums[index];
}

export function estimateTokens(text) {
  return Math.ceil(Buffer.byteLength(String(text ?? ""), "utf8") / 4);
}

export function estimateJoinedTokens(texts, separator = "\n\n") {
  const separatorBytes = Buffer.byteLength(separator, "utf8");
  let bytes = 0;
  let count = 0;
  for (const text of texts) {
    if (count > 0) bytes += separatorBytes;
    bytes += Buffer.byteLength(String(text ?? ""), "utf8");
    count += 1;
  }
  return { bytes, tokens: Math.ceil(bytes / 4) };
}

function groupDigits(value) {
  return String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

function pluralLabel(count, singular, pluralForm = `${singular}s`) {
  return `${count} ${count === 1 ? singular : pluralForm}`;
}

function queryRowCount(db, sql, ...params) {
  try {
    const row = db.prepare(sql).get(...params);
    return Number(row?.count ?? 0);
  } catch {
    return null;
  }
}

export function estimateHaystackDump(dataset, question) {
  const texts = [];
  for (const sessionId of question.haystackSessionIds ?? []) {
    texts.push(dataset.sessionsById.get(sessionId)?.text ?? "");
  }
  return estimateJoinedTokens(texts, "\n\n");
}

export function estimateSearchContextTokens(results) {
  let bytes = 0;
  (results ?? []).forEach((result, index) => {
    if (index > 0) bytes += 2;
    const entry = `[${index + 1}] ${result.topic_key ?? ""}\n${result.title ?? ""}\n${result.content ?? ""}`;
    bytes += Buffer.byteLength(entry, "utf8");
  });
  return { bytes, tokens: Math.ceil(bytes / 4) };
}

export function normalizeAnswerText(value) {
  return String(value ?? "").replace(/\s+/g, " ").trim().toLocaleLowerCase();
}

export function extractAnswerTerms(answer) {
  const normalized = normalizeAnswerText(answer);
  if (!normalized) return [];
  const seen = new Set();
  const terms = [];
  for (const match of normalized.matchAll(/[\p{L}\p{N}]+/gu)) {
    const term = match[0];
    if (!term || seen.has(term)) continue;
    seen.add(term);
    terms.push(term);
  }
  return terms;
}

function answerTermPresent(evidence, term) {
  if (!term) return false;
  const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^\\p{L}\\p{N}])${escaped}([^\\p{L}\\p{N}]|$)`, "u").test(
    evidence
  );
}

export function computeAnswerPresence(evidenceText, answer) {
  const evidence = normalizeAnswerText(evidenceText);
  const answerText = normalizeAnswerText(answer);
  const terms = extractAnswerTerms(answerText);
  let matched = 0;
  for (const term of terms) {
    if (answerTermPresent(evidence, term)) matched += 1;
  }
  return {
    answerStringPresent:
      answerText.length > 0 && evidence.includes(answerText) ? 1 : 0,
    answerTermPresent: matched > 0 ? 1 : 0,
    answerTermCoverage: terms.length > 0 ? matched / terms.length : 0,
  };
}

/**
 * Estimates the complete `memory brief` (`budgetChars: "all"`, detail full) token
 * count without materializing the rendered Markdown string. Observations are
 * streamed row by row from SQLite so a pooled corpus of ~19k sessions stays
 * memory-bounded instead of building a multi-hundred-megabyte string twice.
 *
 * The streaming path is exact for benchmark projects (note-only observations,
 * no decisions/handoffs/code graph); projects with those extra sections fall
 * back to the library brief.
 */
export function estimateFullBriefTokens(service) {
  const db = service?.db;
  const project = service?.currentProject;
  const canStream =
    db &&
    typeof db.prepare === "function" &&
    project &&
    typeof project.id === "string";

  if (canStream) {
    const projectId = project.id;
    const obsCount = queryRowCount(
      db,
      "SELECT COUNT(*) AS count FROM observations WHERE project_id = ?",
      projectId
    );
    const entityCount =
      queryRowCount(
        db,
        "SELECT COUNT(*) AS count FROM entities WHERE project_id = ?",
        projectId
      ) ?? 0;
    const linkCount =
      queryRowCount(
        db,
        `SELECT COUNT(*) AS count FROM observation_entities oe
         JOIN observations o ON o.id = oe.observation_id
         WHERE o.project_id = ?`,
        projectId
      ) ?? 0;
    const activeDecisionCount = queryRowCount(
      db,
      "SELECT COUNT(*) AS count FROM observations WHERE project_id = ? AND category = 'decision' AND status = 'active'",
      projectId
    );
    const handoffCount = queryRowCount(
      db,
      "SELECT COUNT(*) AS count FROM handoffs WHERE project_id = ?",
      projectId
    );
    const codeFiles = queryRowCount(
      db,
      "SELECT COUNT(*) AS count FROM code_files WHERE project_id = ?",
      projectId
    );
    const codeSymbols = queryRowCount(
      db,
      "SELECT COUNT(*) AS count FROM code_symbols WHERE project_id = ?",
      projectId
    );
    const codeEdges = queryRowCount(
      db,
      "SELECT COUNT(*) AS count FROM code_edges WHERE project_id = ?",
      projectId
    );
    const indexRoots = queryRowCount(
      db,
      "SELECT COUNT(*) AS count FROM code_index_roots WHERE project_id = ?",
      projectId
    );

    const unsupported =
      obsCount === null ||
      activeDecisionCount === null ||
      handoffCount === null ||
      codeFiles === null ||
      codeSymbols === null ||
      codeEdges === null ||
      indexRoots === null ||
      activeDecisionCount > 0 ||
      handoffCount > 0 ||
      codeFiles > 0 ||
      codeSymbols > 0 ||
      codeEdges > 0 ||
      indexRoots > 0;

    if (!unsupported) {
      const acc = { chars: 0, bytes: 0, chunks: 0 };
      const addChunk = (text) => {
        if (acc.chunks > 0) {
          acc.chars += 1;
          acc.bytes += 1;
        }
        acc.chunks += 1;
        acc.chars += text.length;
        acc.bytes += Buffer.byteLength(text, "utf8");
      };
      const addLines = (lines) => {
        for (const line of lines) addChunk(line);
      };
      const projectName = project.name ?? "project";
      const rootPath = project.root_path ?? "";

      addLines([
        `# Session Brief: ${projectName}`,
        "",
        "## Project",
        `- Name: ${projectName}`,
        `- Root: \`${rootPath}\``,
        `- ID: \`${projectId}\``,
      ]);
      if (project.git_remote) {
        addChunk(`- Git remote: ${project.git_remote}`);
      }
      addLines([
        "",
        "## Counts",
        `- Observations: ${obsCount}`,
        `- Entities: ${entityCount}`,
        `- Links: ${linkCount}`,
        "",
        "## Code graph",
        "- 0 file(s), 0 symbol(s), 0 edge(s)",
        "- STALE: the code graph is empty. Run `muninn index` or `muninn_project` with action `index` before trusting graph answers.",
      ]);

      let lastBlock = null;
      if (obsCount > 0) {
        addLines(["", "## Recent Activity"]);
        const rows = db
          .prepare(
            `SELECT title, category, content, topic_key, status, superseded_by
             FROM observations WHERE project_id = ? ORDER BY rowid ASC`
          )
          .iterate(projectId);
        for (const row of rows) {
          const supersededLabel =
            row.status === "superseded"
              ? ` — SUPERSEDED${
                  row.superseded_by
                    ? ` (replaced by \`${row.superseded_by}\`)`
                    : ""
                }`
              : "";
          const lines = [
            `- **${row.title}** \`[${row.category}]\`${supersededLabel}`,
          ];
          if (row.topic_key) {
            lines.push(`  Topic key: \`${row.topic_key}\``);
          }
          for (const contentLine of String(row.content ?? "").split(/\r?\n/)) {
            lines.push(`  ${contentLine}`);
          }
          const block = lines.join("\n");
          addChunk(block);
          lastBlock = block;
        }
      }

      if (lastBlock) {
        const trailing = lastBlock.match(/\s+$/u);
        if (trailing) {
          acc.chars -= trailing[0].length;
          acc.bytes -= Buffer.byteLength(trailing[0], "utf8");
        }
      }

      const diagnostics =
        `_Full brief: ${groupDigits(acc.chars)} characters of content` +
        ` · ${pluralLabel(activeDecisionCount ?? 0, "active decision")}` +
        ` · ${pluralLabel(obsCount, "recent observation")}` +
        ` · 0 indexed symbols · 0 related symbols · 0 global preferences_`;
      const fullBytes =
        acc.bytes + 2 + Buffer.byteLength(diagnostics, "utf8");
      return {
        tokens: Math.ceil(fullBytes / 4),
        bytes: fullBytes,
        characters: acc.chars,
        observations: obsCount,
        streamed: true,
      };
    }
  }

  const markdown =
    service?.getSessionBrief?.({ budgetChars: "all", detail: "full" })
      ?.markdown ?? "";
  const bytes = Buffer.byteLength(markdown, "utf8");
  return {
    tokens: Math.ceil(bytes / 4),
    bytes,
    characters: markdown.length,
    observations: null,
    streamed: false,
  };
}

function contentToString(content) {
  if (typeof content === "string") return content;
  if (content === null || content === undefined) return "";
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object" && typeof part.text === "string") {
          return part.text;
        }
        return JSON.stringify(part);
      })
      .join("\n");
  }
  if (typeof content === "object") {
    if (typeof content.text === "string") return content.text;
    return JSON.stringify(content);
  }
  return String(content);
}

export function serializeSessionMessages(messages) {
  if (!Array.isArray(messages)) return "";
  return messages
    .map((message) => {
      if (message && typeof message === "object") {
        const role =
          typeof message.role === "string" && message.role.trim()
            ? message.role.trim()
            : "unknown";
        return `${role}: ${contentToString(message.content)}`;
      }
      return `unknown: ${contentToString(message)}`;
    })
    .join("\n");
}

function extractSession(session, fallbackId, index, questionId) {
  let messages;
  let sessionId =
    typeof fallbackId === "string" && fallbackId.trim()
      ? fallbackId.trim()
      : null;

  if (Array.isArray(session)) {
    messages = session;
  } else if (session && typeof session === "object") {
    if (Array.isArray(session.messages)) messages = session.messages;
    else if (Array.isArray(session.turns)) messages = session.turns;
    else if (Array.isArray(session.session)) messages = session.session;
    else if ("content" in session || "role" in session) messages = [session];
    else messages = [];
    const candidate =
      session.session_id ?? session.sessionId ?? session.id ?? null;
    if (
      !sessionId &&
      typeof candidate === "string" &&
      candidate.trim().length > 0
    ) {
      sessionId = candidate.trim();
    }
  } else {
    throw new Error(
      `Question ${questionId}: haystack session ${index + 1} has unsupported shape`
    );
  }

  if (!sessionId) sessionId = `session-${index + 1}`;
  return {
    id: sessionId,
    messages,
    text: serializeSessionMessages(messages),
  };
}

export function parseLongMemEval(raw, options = {}) {
  const questionsRaw = Array.isArray(raw)
    ? raw
    : raw && typeof raw === "object" && Array.isArray(raw.questions)
      ? raw.questions
      : null;
  if (!questionsRaw) {
    throw new Error(
      "Dataset must be a JSON array of LongMemEval-S questions (or { questions: [...] })"
    );
  }

  const sessionsById = new Map();
  const sessions = [];
  const questions = [];
  const warnings = [];
  const seenQuestionIds = new Set();

  questionsRaw.forEach((entry, questionIndex) => {
    if (!entry || typeof entry !== "object") {
      throw new Error(`Question #${questionIndex + 1} is not an object`);
    }
    const id =
      typeof entry.question_id === "string" && entry.question_id.trim()
        ? entry.question_id.trim()
        : `question-${questionIndex + 1}`;
    if (seenQuestionIds.has(id)) {
      warnings.push(`duplicate question_id "${id}" at index ${questionIndex + 1}`);
    }
    seenQuestionIds.add(id);

    const question =
      typeof entry.question === "string" ? entry.question.trim() : "";
    if (!question) {
      throw new Error(`Question ${id} is missing "question"`);
    }
    const answer =
      entry.answer === undefined || entry.answer === null
        ? null
        : typeof entry.answer === "string"
          ? entry.answer
          : String(entry.answer);

    if (!Array.isArray(entry.haystack_sessions)) {
      throw new Error(`Question ${id} is missing "haystack_sessions" array`);
    }
    const haystackIdsRaw = Array.isArray(entry.haystack_session_ids)
      ? entry.haystack_session_ids
      : [];
    const answerRaw = Array.isArray(entry.answer_session_ids)
      ? entry.answer_session_ids
      : typeof entry.answer_session_id === "string"
        ? [entry.answer_session_id]
        : [];
    const answerSessionIds = [
      ...new Set(answerRaw.map((value) => String(value).trim()).filter(Boolean)),
    ];

    const haystackSessionIds = [];
    const seenInQuestion = new Set();
    entry.haystack_sessions.forEach((rawSession, sessionIndex) => {
      const fallbackId =
        haystackIdsRaw[sessionIndex] !== undefined &&
        haystackIdsRaw[sessionIndex] !== null
          ? String(haystackIdsRaw[sessionIndex]).trim()
          : null;
      const session = extractSession(rawSession, fallbackId, sessionIndex, id);
      if (seenInQuestion.has(session.id)) {
        warnings.push(
          `Question ${id} repeats haystack session ${session.id}; duplicate skipped`
        );
        return;
      }
      seenInQuestion.add(session.id);
      haystackSessionIds.push(session.id);

      const existing = sessionsById.get(session.id);
      if (!existing) {
        sessionsById.set(session.id, session);
        sessions.push(session);
      } else if (existing.text !== session.text) {
        warnings.push(
          `Session ${session.id} has different content across questions; keeping the first occurrence for ingestion`
        );
      }
    });

    questions.push({
      id,
      question,
      answer,
      answerSessionIds,
      haystackSessionIds,
    });
  });

  return {
    name: options.name ?? "dataset.json",
    sha256: options.sha256 ?? null,
    questions,
    sessions,
    sessionsById,
    warnings,
  };
}

export function loadDataset(datasetPath) {
  const resolved = path.resolve(datasetPath);
  let bytes;
  try {
    bytes = fs.readFileSync(resolved);
  } catch (error) {
    throw new Error(
      `Cannot read dataset "${resolved}": ${error instanceof Error ? error.message : String(error)}`
    );
  }
  const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
  let raw;
  try {
    raw = JSON.parse(bytes.toString("utf8"));
  } catch (error) {
    throw new Error(
      `Dataset "${resolved}" is not valid JSON: ${error instanceof Error ? error.message : String(error)}`
    );
  }
  return parseLongMemEval(raw, {
    name: path.basename(resolved),
    sha256,
  });
}

export function resolveIsolatedPaths({ dataset, home, project }) {
  const hashSource =
    dataset?.sha256 ??
    crypto
      .createHash("sha256")
      .update(dataset?.name ?? "dataset")
      .digest("hex");
  const slug = hashSource.slice(0, 12);
  const base = path.join(os.tmpdir(), "muninn-memory-retrieval", slug);
  return {
    base,
    home: path.resolve(home ?? path.join(base, "home")),
    project: path.resolve(project ?? path.join(base, "project")),
  };
}

export function prepareIsolatedEnv(paths) {
  fs.mkdirSync(paths.home, { recursive: true });
  fs.mkdirSync(paths.project, { recursive: true });
  const env = { ...process.env, MUNINN_HOME: paths.home };
  delete env.MUNINN_LEGACY_STORAGE;
  return env;
}

function createIsolatedService(api, env, project) {
  if (!api || typeof api.MemoryService !== "function") {
    throw new Error(
      "Muninn public API (MemoryService) is unavailable; run `npm run build` before running the harness"
    );
  }
  return new api.MemoryService({ projectRoot: project, env });
}

export function ingestDataset(dataset, service, options = {}) {
  const clock = options.clock ?? (() => performance.now());
  const started = clock();
  let ingested = 0;
  let updated = 0;
  let skipped = 0;
  const entries = [];

  for (const session of dataset.sessions) {
    const topicKey = `${TOPIC_KEY_PREFIX}${session.id}`;
    const title = `LongMemEval session ${session.id}`;
    const content = session.text;
    const existing = service
      .listObservations({
        key: topicKey,
        category: "note",
        scope: "project",
        limit: 5,
      })
      .find((row) => row.topic_key === topicKey && row.is_current !== false);

    if (existing && existing.title === title && existing.content === content) {
      skipped += 1;
      entries.push({ sessionId: session.id, topicKey, action: "skipped" });
      continue;
    }

    const input = {
      category: "note",
      title,
      content,
      topicKey,
      scope: "project",
      agent: "muninn-retrieval-bench",
      sessionId: session.id,
      tags: ["longmemeval"],
    };
    let action = "created";
    if (existing) {
      input.supersedes = topicKey;
      updated += 1;
      action = "updated";
    } else {
      ingested += 1;
    }
    service.saveObservation(input);
    entries.push({ sessionId: session.id, topicKey, action });
  }

  return {
    sessions: dataset.sessions.length,
    ingested,
    updated,
    skipped,
    durationMs: clock() - started,
    entries,
  };
}

export function sessionIdFromTopicKey(topicKey) {
  if (typeof topicKey !== "string" || !topicKey.startsWith(TOPIC_KEY_PREFIX)) {
    return null;
  }
  const id = topicKey.slice(TOPIC_KEY_PREFIX.length);
  return id || null;
}

export function formatSearchContext(results) {
  if (!Array.isArray(results) || results.length === 0) return "";
  return results
    .map(
      (result, index) =>
        `[${index + 1}] ${result.topic_key ?? ""}\n${result.title ?? ""}\n${result.content ?? ""}`
    )
    .join("\n\n");
}

export function computeRetrievalMetrics({
  retrievedSessionIds,
  answerSessionIds,
  k,
}) {
  const evidence = new Set((answerSessionIds ?? []).map(String));
  const topK = (retrievedSessionIds ?? []).slice(0, k);
  const found = new Set();
  let firstRank = null;
  let hits = 0;
  topK.forEach((sessionId, index) => {
    if (sessionId && evidence.has(sessionId)) {
      if (firstRank === null) firstRank = index + 1;
      hits += 1;
      found.add(sessionId);
    }
  });
  return {
    recallAtK: hits > 0 ? 1 : 0,
    mrr: firstRank !== null ? 1 / firstRank : 0,
    precisionAtK: k > 0 ? hits / k : 0,
    evidenceHits: hits,
    evidenceCoverageAtK:
      evidence.size > 0 ? found.size / evidence.size : 0,
    firstEvidenceRank: firstRank,
  };
}

function containsTopicKey(text, topicKey) {
  if (typeof text !== "string" || !topicKey) return false;
  let from = 0;
  for (;;) {
    const index = text.indexOf(topicKey, from);
    if (index < 0) return false;
    const after = text[index + topicKey.length] ?? "";
    if (!/[A-Za-z0-9_.-]/.test(after)) return true;
    from = index + 1;
  }
}

function coverageFromContextText(text, answerSessionIds) {
  const ids = [...new Set((answerSessionIds ?? []).map(String))];
  if (ids.length === 0) return { coverage: 0, hit: 0, matched: 0 };
  let matched = 0;
  for (const id of ids) {
    if (containsTopicKey(text, `${TOPIC_KEY_PREFIX}${id}`)) matched += 1;
  }
  return {
    coverage: matched / ids.length,
    hit: matched > 0 ? 1 : 0,
    matched,
  };
}

const METRIC_DEFINITIONS = {
  recallAtK:
    "1 when at least one answer_session_ids value appears among the top-k search results, else 0; aggregated as the mean (hit rate).",
  mrr:
    "Reciprocal rank (1/rank) of the first evidence session in the top-k search results, 0 when none; aggregated as the mean (MRR@k).",
  precisionAtK:
    "Evidence results in the top-k list divided by k; aggregated as the mean.",
  evidenceCoverageAtK:
    "Unique evidence sessions present in top-k divided by the number of answer_session_ids.",
  returnedResults:
    "Number of results actually returned by the search after evidence budgeting (<= k); aggregated as mean/min/max.",
  rankingReference:
    "When --max-tokens is set, a second unbudgeted MemoryService.search() call (maxTokens disabled) measures pure ranking on the full top-k: recall@k, MRR, precision, evidence coverage, results returned, injected tokens and answer presence. The top-level metrics remain measured on the budgeted evidence actually returned.",
  injectedTokens: `${SEARCH_CONTEXT_RULE}`,
  answerStringPresence:
    "1 when the normalized question answer string appears in the returned top-k evidence content, else 0; aggregated as the mean.",
  answerTermPresence:
    "1 when at least one normalized answer term appears in the returned top-k evidence content, else 0; aggregated as the mean.",
  answerTermCoverage:
    "Fraction of normalized answer terms present in the returned top-k evidence content; aggregated as the mean.",
  baselines: {
    fullHaystackDump:
      "Per-question complete haystack serialized as role/content transcripts; tokens = ceil(UTF-8 bytes / 4) accumulated incrementally without joining the transcript; evidence coverage is 1.0 by construction (answer_session_ids are selected from that haystack) and is reported as N/A.",
    memoryBriefFull:
      'Complete project `memory brief` (budgetChars="all", detail full) Markdown; tokens = ceil(UTF-8 bytes / 4) estimated by streaming observation rows without joining the full brief text; evidence coverage is 1.0 by construction for the project holding the haystack and is reported as N/A.',
    memoryKernel:
      "Budgeted project `memory kernel --budget N` Markdown; per-question evaluates one kernel on each question's isolated project, while pooled evaluates the shared corpus only when it is memory-bounded and carries evidence (otherwise N/A); tokens = ceil(UTF-8 bytes / 4); coverage approximates evidence via `longmemeval.<id>` topic keys present in the kernel text.",
  },
};

function tokenStats(values) {
  const nums = values.filter((value) => Number.isFinite(value));
  return {
    mean: roundNumber(mean(nums)),
    total: sum(nums),
    min: nums.length > 0 ? Math.min(...nums) : 0,
    max: nums.length > 0 ? Math.max(...nums) : 0,
  };
}

function buildQueryTiming(perQuestion, latencySamples) {
  return {
    count: latencySamples.length,
    perQuestion: perQuestion.map((question, index) => ({
      questionId: question.questionId,
      latencyMs: roundNumber(latencySamples[index], 3),
    })),
    p50Ms: roundNumber(nearestRankPercentile(latencySamples, 0.5), 3),
    p95Ms: roundNumber(nearestRankPercentile(latencySamples, 0.95), 3),
    meanMs: roundNumber(mean(latencySamples), 3),
  };
}

function evaluateQuestionOnService({
  question,
  k,
  service,
  dataset,
  clock,
  briefInfo,
  kernelInfo,
  kernelBudget,
  mode,
  maxTokens = null,
}) {
  const started = clock();
  const searchOptions = { query: question.question, limit: k };
  if (maxTokens !== null && maxTokens !== undefined) {
    searchOptions.maxTokens = maxTokens;
  }
  const results = service.search(searchOptions);
  const latencyMs = clock() - started;

  const top = results.slice(0, k);
  const retrievedSessionIds = top.map((result) =>
    sessionIdFromTopicKey(result.topic_key)
  );
  const retrieved = top.map((result, index) => ({
    rank: index + 1,
    sessionId: sessionIdFromTopicKey(result.topic_key),
    topicKey: result.topic_key ?? null,
    title: result.title ?? "",
  }));

  const metrics = computeRetrievalMetrics({
    retrievedSessionIds,
    answerSessionIds: question.answerSessionIds,
    k,
  });
  const injected = estimateSearchContextTokens(top);
  const evidenceText = top.map((result) => result.content ?? "").join("\n");
  const answerPresence = computeAnswerPresence(evidenceText, question.answer);

  let rankingReference = null;
  if (maxTokens !== null && maxTokens !== undefined) {
    const rankingResults = service.search({
      query: question.question,
      limit: k,
    });
    const rankingTop = rankingResults.slice(0, k);
    const rankingSessionIds = rankingTop.map((result) =>
      sessionIdFromTopicKey(result.topic_key)
    );
    const rankingRetrieved = rankingTop.map((result, index) => ({
      rank: index + 1,
      sessionId: sessionIdFromTopicKey(result.topic_key),
      topicKey: result.topic_key ?? null,
      title: result.title ?? "",
    }));
    const rankingMetrics = computeRetrievalMetrics({
      retrievedSessionIds: rankingSessionIds,
      answerSessionIds: question.answerSessionIds,
      k,
    });
    const rankingInjected = estimateSearchContextTokens(rankingTop);
    const rankingEvidenceText = rankingTop
      .map((result) => result.content ?? "")
      .join("\n");
    const rankingAnswerPresence = computeAnswerPresence(
      rankingEvidenceText,
      question.answer
    );
    rankingReference = {
      retrieved: rankingRetrieved,
      metrics: {
        recallAtK: rankingMetrics.recallAtK,
        mrr: roundNumber(rankingMetrics.mrr),
        precisionAtK: roundNumber(rankingMetrics.precisionAtK),
        evidenceHits: rankingMetrics.evidenceHits,
        evidenceCoverageAtK: roundNumber(rankingMetrics.evidenceCoverageAtK),
        firstEvidenceRank: rankingMetrics.firstEvidenceRank,
        answerStringPresent: rankingAnswerPresence.answerStringPresent,
        answerTermPresent: rankingAnswerPresence.answerTermPresent,
        answerTermCoverage: roundNumber(
          rankingAnswerPresence.answerTermCoverage
        ),
        returnedResults: rankingTop.length,
        injectedTokens: rankingInjected.tokens,
        returnedBytes: rankingInjected.bytes,
      },
    };
  }

  const dump = estimateHaystackDump(dataset, question);

  let memoryKernel;
  if (kernelInfo?.available) {
    const kernelCoverage = coverageFromContextText(
      kernelInfo.markdown,
      question.answerSessionIds
    );
    memoryKernel = {
      tokens: kernelInfo.tokens,
      bytes: kernelInfo.bytes,
      budgetTokens: kernelBudget,
      available: true,
      evidenceCoverage: roundNumber(kernelCoverage.coverage),
      evidenceHit: kernelCoverage.hit,
    };
  } else {
    memoryKernel = {
      tokens: null,
      bytes: null,
      budgetTokens: kernelBudget,
      available: false,
      evidenceCoverage: null,
      evidenceHit: null,
      reason:
        kernelInfo?.reason ??
        "memory kernel baseline is not available for this protocol",
    };
  }

  return {
    latencyMs,
    record: {
      questionId: question.id,
      question: question.question,
      answer: question.answer,
      answerSessionIds: question.answerSessionIds,
      k,
      protocol: mode,
      retrieved,
      metrics: {
        recallAtK: metrics.recallAtK,
        mrr: roundNumber(metrics.mrr),
        precisionAtK: roundNumber(metrics.precisionAtK),
        evidenceHits: metrics.evidenceHits,
        evidenceCoverageAtK: roundNumber(metrics.evidenceCoverageAtK),
        firstEvidenceRank: metrics.firstEvidenceRank,
        answerStringPresent: answerPresence.answerStringPresent,
        answerTermPresent: answerPresence.answerTermPresent,
        answerTermCoverage: roundNumber(answerPresence.answerTermCoverage),
        injectedTokens: injected.tokens,
        returnedBytes: injected.bytes,
        returnedResults: top.length,
      },
      ...(rankingReference ? { ranking: rankingReference } : {}),
      baselines: {
        fullHaystackDump: {
          tokens: dump.tokens,
          bytes: dump.bytes,
          byConstruction: true,
          evidenceCoverage: null,
          evidenceHit: null,
        },
        memoryBriefFull: {
          tokens: briefInfo?.tokens ?? 0,
          bytes: briefInfo?.bytes ?? 0,
          byConstruction: true,
          evidenceCoverage: null,
          evidenceHit: null,
        },
        memoryKernel,
      },
    },
  };
}

function buildAggregate({
  mode,
  perQuestion,
  briefWhole,
  kernelWhole,
  kernelBudget,
}) {
  const injectedTokensList = perQuestion.map(
    (question) => question.metrics.injectedTokens
  );
  const dumpTokensList = perQuestion.map(
    (question) => question.baselines.fullHaystackDump.tokens
  );
  const briefTokensList = perQuestion.map(
    (question) => question.baselines.memoryBriefFull.tokens
  );
  const kernelBaselines = perQuestion.map(
    (question) => question.baselines.memoryKernel
  );
  const kernelAvailable =
    mode === MODE_PER_QUESTION
      ? true
      : Boolean(kernelWhole?.available) &&
        kernelBaselines.some((baseline) => baseline.available !== false);
  const kernelTokensList = kernelBaselines
    .filter(
      (baseline) => baseline.available !== false && Number.isFinite(baseline.tokens)
    )
    .map((baseline) => baseline.tokens);
  const kernelBytesList = kernelBaselines
    .filter(
      (baseline) => baseline.available !== false && Number.isFinite(baseline.bytes)
    )
    .map((baseline) => baseline.bytes);

  let memoryKernel;
  if (kernelAvailable) {
    const tokens =
      mode === MODE_POOLED
        ? {
            value: kernelWhole?.tokens ?? kernelTokensList[0] ?? 0,
            bytes: kernelWhole?.bytes ?? kernelBytesList[0] ?? 0,
          }
        : tokenStats(kernelTokensList);
    memoryKernel = {
      description: METRIC_DEFINITIONS.baselines.memoryKernel,
      budgetTokens: kernelBudget,
      available: true,
      tokens,
      evidenceCoverageMean: roundNumber(
        mean(kernelBaselines.map((baseline) => baseline.evidenceCoverage ?? 0))
      ),
      evidenceHitRate: roundNumber(
        mean(kernelBaselines.map((baseline) => baseline.evidenceHit ?? 0))
      ),
    };
  } else {
    memoryKernel = {
      description: METRIC_DEFINITIONS.baselines.memoryKernel,
      budgetTokens: kernelBudget,
      available: false,
      tokens: null,
      evidenceCoverageMean: null,
      evidenceHitRate: null,
      reason:
        kernelWhole?.reason ??
        kernelBaselines.find((baseline) => baseline.reason)?.reason ??
        "No evidence signal for the memory kernel baseline in this protocol.",
    };
  }

  const briefTokens =
    mode === MODE_POOLED
      ? {
          value: briefWhole?.tokens ?? 0,
          bytes: briefWhole?.bytes ?? 0,
        }
      : tokenStats(briefTokensList);

  const rankingRows = perQuestion
    .map((question) => question.ranking)
    .filter((ranking) => ranking && ranking.metrics);
  const ranking =
    rankingRows.length > 0
      ? {
          description: METRIC_DEFINITIONS.rankingReference,
          questions: rankingRows.length,
          recallAtK: roundNumber(
            mean(rankingRows.map((row) => row.metrics.recallAtK))
          ),
          mrr: roundNumber(mean(rankingRows.map((row) => row.metrics.mrr))),
          precisionAtK: roundNumber(
            mean(rankingRows.map((row) => row.metrics.precisionAtK))
          ),
          evidenceCoverageAtK: roundNumber(
            mean(rankingRows.map((row) => row.metrics.evidenceCoverageAtK))
          ),
          answerStringPresence: roundNumber(
            mean(rankingRows.map((row) => row.metrics.answerStringPresent))
          ),
          answerTermPresence: roundNumber(
            mean(rankingRows.map((row) => row.metrics.answerTermPresent))
          ),
          answerTermCoverage: roundNumber(
            mean(rankingRows.map((row) => row.metrics.answerTermCoverage))
          ),
          returnedResults: tokenStats(
            rankingRows.map((row) => row.metrics.returnedResults)
          ),
          injectedTokens: tokenStats(
            rankingRows.map((row) => row.metrics.injectedTokens)
          ),
        }
      : null;

  return {
    questions: perQuestion.length,
    recallAtK: roundNumber(
      mean(perQuestion.map((question) => question.metrics.recallAtK))
    ),
    mrr: roundNumber(
      mean(perQuestion.map((question) => question.metrics.mrr))
    ),
    precisionAtK: roundNumber(
      mean(perQuestion.map((question) => question.metrics.precisionAtK))
    ),
    returnedResults: tokenStats(
      perQuestion.map(
        (question) =>
          question.metrics.returnedResults ?? question.retrieved?.length ?? 0
      )
    ),
    ...(ranking ? { ranking } : {}),
    evidenceCoverageAtK: roundNumber(
      mean(perQuestion.map((question) => question.metrics.evidenceCoverageAtK))
    ),
    answerStringPresence: roundNumber(
      mean(perQuestion.map((question) => question.metrics.answerStringPresent))
    ),
    answerTermPresence: roundNumber(
      mean(perQuestion.map((question) => question.metrics.answerTermPresent))
    ),
    answerTermCoverage: roundNumber(
      mean(perQuestion.map((question) => question.metrics.answerTermCoverage))
    ),
    injectedTokens: tokenStats(injectedTokensList),
    baselines: {
      fullHaystackDump: {
        description: METRIC_DEFINITIONS.baselines.fullHaystackDump,
        byConstruction: true,
        coverageNote:
          "Evidence coverage is 1.0 by construction because answer_session_ids are selected from this question's haystack; reported as N/A.",
        tokens: tokenStats(dumpTokensList),
        evidenceCoverageMean: null,
        evidenceHitRate: null,
      },
      memoryBriefFull: {
        description: METRIC_DEFINITIONS.baselines.memoryBriefFull,
        byConstruction: true,
        coverageNote:
          "Evidence coverage is 1.0 by construction for the project that holds the question haystack; reported as N/A.",
        tokens: briefTokens,
        evidenceCoverageMean: null,
        evidenceHitRate: null,
      },
      memoryKernel,
    },
  };
}

function buildResults({
  dataset,
  mode,
  k,
  modelName,
  perQuestion,
  briefWhole,
  kernelWhole,
  kernelBudget,
  maxTokens = null,
}) {
  const aggregate = buildAggregate({
    mode,
    perQuestion,
    briefWhole,
    kernelWhole,
    kernelBudget,
  });
  const datasetInfo = {
    name: dataset.name,
    sha256: dataset.sha256 ?? null,
    questionCount: dataset.questions.length,
    sessionCount: dataset.sessions.length,
  };
  if (mode === MODE_PER_QUESTION) {
    datasetInfo.perQuestionSessionCount = sum(
      dataset.questions.map((question) => question.haystackSessionIds.length)
    );
  }
  return {
    schema: RESULTS_SCHEMA,
    mode,
    dataset: datasetInfo,
    k,
    maxTokens: maxTokens ?? null,
    rankingModel: modelName,
    ranking: {
      implementation: "MemoryService.search",
      model: modelName,
      description: RANKING_MODEL_DESCRIPTION,
      config: {
        queryMode: "smart-tiered",
        scope: "project",
        protocol: mode,
      },
    },
    metricDefinitions: METRIC_DEFINITIONS,
    timingsFile: "timings.json",
    aggregate,
    perQuestion,
  };
}

export function evaluatePooledDataset({
  dataset,
  service,
  k = DEFAULT_K,
  kernelBudget = DEFAULT_KERNEL_BUDGET,
  modelName = RANKING_MODEL_ID,
  clock = () => performance.now(),
  maxTokens = null,
}) {
  const briefEstimate = estimateFullBriefTokens(service);
  let kernelInfo;
  if (briefEstimate.tokens <= POOLED_KERNEL_MAX_BRIEF_TOKENS) {
    const kernel = service.getKernel({ budget: kernelBudget });
    const markdown = kernel?.markdown ?? "";
    kernelInfo = {
      available: true,
      tokens: estimateTokens(markdown),
      bytes: Buffer.byteLength(markdown, "utf8"),
      markdown,
      reason: null,
    };
  } else {
    kernelInfo = {
      available: false,
      tokens: null,
      bytes: null,
      markdown: null,
      reason: `pooled project full-brief estimate ${briefEstimate.tokens} tokens exceeds the memory-safe kernel baseline cap (${POOLED_KERNEL_MAX_BRIEF_TOKENS}); a ${kernelBudget}-token kernel covers a negligible fraction of the pooled corpus`,
    };
  }

  const perQuestion = [];
  const latencySamples = [];
  for (const question of dataset.questions) {
    const evaluated = evaluateQuestionOnService({
      question,
      k,
      service,
      dataset,
      clock,
      briefInfo: briefEstimate,
      kernelInfo,
      kernelBudget,
      mode: MODE_POOLED,
      maxTokens,
    });
    latencySamples.push(evaluated.latencyMs);
    perQuestion.push(evaluated.record);
  }

  if (kernelInfo.available) {
    const hasEvidenceSignal = perQuestion.some((question) => {
      const baseline = question.baselines.memoryKernel;
      return (
        Number(baseline.evidenceCoverage) > 0 ||
        Number(baseline.evidenceHit) > 0
      );
    });
    if (!hasEvidenceSignal) {
      const reason =
        "computed pooled memory kernel contained no evidence hits for any question (no evidence signal with the pooled haystack); reported as N/A";
      for (const question of perQuestion) {
        question.baselines.memoryKernel = {
          tokens: null,
          bytes: null,
          budgetTokens: kernelBudget,
          available: false,
          evidenceCoverage: null,
          evidenceHit: null,
          reason,
        };
      }
      kernelInfo = { ...kernelInfo, available: false, reason };
    }
  }

  const results = buildResults({
    dataset,
    mode: MODE_POOLED,
    k,
    modelName,
    perQuestion,
    briefWhole: briefEstimate,
    kernelWhole: kernelInfo,
    kernelBudget,
    maxTokens,
  });

  return {
    results,
    timing: { query: buildQueryTiming(perQuestion, latencySamples) },
  };
}

function questionProjectFolder(index) {
  return `q-${String(index + 1).padStart(4, "0")}`;
}

export function questionProjectUid(dataset, question, index) {
  const hash = crypto.createHash("sha256");
  hash.update(`${dataset?.sha256 ?? dataset?.name ?? "dataset"}\0${index}\0${question.id}`);
  return `bench-q-${hash.digest("hex").slice(0, 20)}`;
}

function isInsidePath(child, parent) {
  if (!child || !parent) return false;
  const relative = path.relative(path.resolve(parent), path.resolve(child));
  return Boolean(relative) && !relative.startsWith("..") && !path.isAbsolute(relative);
}

function prepareQuestionProject({ api, dataset, question, index, projectBase }) {
  const folder = questionProjectFolder(index);
  const projectRoot = path.join(projectBase, "questions", folder);
  fs.mkdirSync(projectRoot, { recursive: true });
  const uid = questionProjectUid(dataset, question, index);
  if (typeof api.writeProjectMarker === "function") {
    api.writeProjectMarker(projectRoot, {
      uid,
      name: `longmemeval-${folder}`,
    });
  }
  return { folder, projectRoot, uid };
}

function removeQuestionProject({
  api,
  env,
  projectBase,
  projectRoot,
  storageDir,
  uid,
  keepProject,
}) {
  if (keepProject) return;
  const projectsRoot = path.join(env.MUNINN_HOME ?? "", "projects");
  if (storageDir && isInsidePath(storageDir, projectsRoot)) {
    fs.rmSync(storageDir, { recursive: true, force: true });
  }
  if (uid && typeof api?.forgetRegistryEntry === "function") {
    try {
      api.forgetRegistryEntry(uid, env);
    } catch {
      // Best-effort registry cleanup; the project storage is already gone.
    }
  }
  if (projectRoot && isInsidePath(projectRoot, projectBase)) {
    fs.rmSync(projectRoot, { recursive: true, force: true });
  }
}

function runPerQuestionDataset({
  dataset,
  api,
  env,
  projectBase,
  keepProject = false,
  evaluate = true,
  k = DEFAULT_K,
  kernelBudget = DEFAULT_KERNEL_BUDGET,
  modelName = RANKING_MODEL_ID,
  clock = () => performance.now(),
  maxTokens = null,
}) {
  if (!api || typeof api.MemoryService !== "function") {
    throw new Error(
      "Muninn public API (MemoryService) is unavailable; run `npm run build` before running the harness"
    );
  }
  if (!projectBase) {
    throw new Error("projectBase is required for the per-question protocol");
  }

  const perQuestion = [];
  const latencySamples = [];
  const ingestRows = [];
  let totalIngestDuration = 0;
  let totalSaveDuration = 0;
  let totalSessions = 0;
  let totalIngested = 0;
  let totalUpdated = 0;
  let totalSkipped = 0;

  for (let index = 0; index < dataset.questions.length; index += 1) {
    const question = dataset.questions[index];
    const project = prepareQuestionProject({
      api,
      dataset,
      question,
      index,
      projectBase,
    });
    let service = null;
    let storageDir = null;
    let uid = project.uid;
    try {
      const ingestStarted = clock();
      service = createIsolatedService(api, env, project.projectRoot);
      const dbName = typeof service.db?.name === "string" ? service.db.name : null;
      storageDir =
        dbName && dbName !== ":memory:" ? path.dirname(dbName) : null;
      uid = service.projectUid ?? project.uid;

      const sessions = [];
      for (const sessionId of question.haystackSessionIds) {
        const session = dataset.sessionsById.get(sessionId);
        if (session) sessions.push(session);
      }
      const ingestion = ingestDataset(
        { ...dataset, sessions },
        service
      );
      const ingestDuration = clock() - ingestStarted;
      totalIngestDuration += ingestDuration;
      totalSaveDuration += ingestion.durationMs;
      totalSessions += sessions.length;
      totalIngested += ingestion.ingested;
      totalUpdated += ingestion.updated;
      totalSkipped += ingestion.skipped;
      ingestRows.push({
        questionId: question.id,
        project: path.join("questions", project.folder),
        sessions: sessions.length,
        ingested: ingestion.ingested,
        updated: ingestion.updated,
        skipped: ingestion.skipped,
        durationMs: roundNumber(ingestDuration, 3),
        saveDurationMs: roundNumber(ingestion.durationMs, 3),
      });

      if (evaluate) {
        const briefInfo = estimateFullBriefTokens(service);
        const kernel = service.getKernel({ budget: kernelBudget });
        const kernelMarkdown = kernel?.markdown ?? "";
        const kernelInfo = {
          available: true,
          tokens: estimateTokens(kernelMarkdown),
          bytes: Buffer.byteLength(kernelMarkdown, "utf8"),
          markdown: kernelMarkdown,
          reason: null,
        };
        const evaluated = evaluateQuestionOnService({
          question,
          k,
          service,
          dataset,
          clock,
          briefInfo,
          kernelInfo,
          kernelBudget,
          mode: MODE_PER_QUESTION,
          maxTokens,
        });
        latencySamples.push(evaluated.latencyMs);
        perQuestion.push(evaluated.record);
      }
    } finally {
      if (service && typeof service.close === "function") {
        try {
          service.close(true);
        } catch {
          // already closed
        }
      }
      removeQuestionProject({
        api,
        env,
        projectBase,
        projectRoot: project.projectRoot,
        storageDir,
        uid,
        keepProject,
      });
    }
  }

  const ingestDurations = ingestRows.map((row) => row.durationMs);
  const ingestAggregate = {
    mode: MODE_PER_QUESTION,
    questions: dataset.questions.length,
    sessions: totalSessions,
    ingested: totalIngested,
    updated: totalUpdated,
    skipped: totalSkipped,
    durationMs: roundNumber(totalIngestDuration, 3),
    saveDurationMs: roundNumber(totalSaveDuration, 3),
    p50Ms: roundNumber(nearestRankPercentile(ingestDurations, 0.5), 3),
    p95Ms: roundNumber(nearestRankPercentile(ingestDurations, 0.95), 3),
    meanMs: roundNumber(mean(ingestDurations), 3),
    perQuestion: ingestRows,
  };

  if (!evaluate) {
    return { ingest: ingestAggregate };
  }

  const results = buildResults({
    dataset,
    mode: MODE_PER_QUESTION,
    k,
    modelName,
    perQuestion,
    briefWhole: null,
    kernelWhole: { available: true, reason: null },
    kernelBudget,
    maxTokens,
  });

  return {
    results,
    timing: {
      query: buildQueryTiming(perQuestion, latencySamples),
      ingest: ingestAggregate,
    },
    ingest: ingestAggregate,
  };
}

export function evaluatePerQuestionDataset(options) {
  const run = runPerQuestionDataset({ ...options, evaluate: true });
  return { results: run.results, timing: run.timing };
}

export function ingestPerQuestionDataset(options) {
  const run = runPerQuestionDataset({ ...options, evaluate: false });
  return run.ingest;
}

export function evaluateDataset(options) {
  const mode = options.mode ?? DEFAULT_MODE;
  if (mode === MODE_POOLED) return evaluatePooledDataset(options);
  if (mode === MODE_PER_QUESTION) return evaluatePerQuestionDataset(options);
  throw new HarnessUsageError(
    `unknown protocol mode ${JSON.stringify(mode)} (expected ${MODE_PER_QUESTION} or ${MODE_POOLED})`
  );
}

function formatMetric(value, digits = 3) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) {
    return "—";
  }
  return Number(value).toFixed(digits);
}

function formatBaselineMetric(value, digits = 3) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) {
    return "N/A";
  }
  return Number(value).toFixed(digits);
}

function formatInteger(value) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) {
    return "—";
  }
  return String(Math.round(Number(value)));
}

function formatBaselineInteger(value) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) {
    return "N/A";
  }
  return String(Math.round(Number(value)));
}

function formatTokenBaseline(tokens) {
  if (!tokens) return "N/A";
  if (tokens.value !== undefined) return formatBaselineInteger(tokens.value);
  return formatBaselineInteger(tokens.mean);
}

function escapeCell(value) {
  return String(value ?? "")
    .replace(/\|/g, "\\|")
    .replace(/\s+/g, " ")
    .trim();
}

function truncateCell(value, maxChars = 80) {
  const flat = escapeCell(value);
  if (flat.length <= maxChars) return flat;
  return `${flat.slice(0, maxChars - 1)}…`;
}

export function renderResultsMarkdown(results, timing) {
  const lines = [];
  const k = results.k;
  const mode = results.mode ?? MODE_PER_QUESTION;
  const aggregate = results.aggregate;
  const latencyByQuestion = new Map(
    (timing?.query?.perQuestion ?? []).map((entry) => [
      entry.questionId,
      entry.latencyMs,
    ])
  );

  lines.push("# Muninn memory retrieval benchmark", "");
  lines.push(
    `- **Protocol**: ${mode === MODE_POOLED ? "`pooled` (`--pooled`, shared project with all unique haystack sessions)" : "`per-question` (default, each question's haystack isolated in its own project under a shared scratch HOME)"}`
  );
  lines.push(
    `- **Dataset**: \`${results.dataset.name}\`${
      results.dataset.sha256
        ? ` (sha256 \`${results.dataset.sha256.slice(0, 12)}…\`)`
        : ""
    }`
  );
  lines.push(`- **Questions**: ${results.dataset.questionCount}`);
  lines.push(`- **Haystack sessions (unique)**: ${results.dataset.sessionCount}`);
  if (mode === MODE_PER_QUESTION && results.dataset.perQuestionSessionCount !== undefined) {
    lines.push(
      `- **Per-question haystack sessions ingested**: ${results.dataset.perQuestionSessionCount}`
    );
  }
  lines.push(`- **Top-k**: ${k}`);
  if (results.maxTokens !== null && results.maxTokens !== undefined) {
    lines.push(
      `- **Search evidence budget**: ${results.maxTokens} estimated tokens (\`--max-tokens\`)`
    );
  }
  lines.push(
    `- **Ranking model**: \`${results.rankingModel}\` — ${results.ranking.description}`
  );
  lines.push(
    `- **Kernel budget baseline**: ${results.aggregate.baselines.memoryKernel.budgetTokens} tokens${
      results.aggregate.baselines.memoryKernel.available === false ? " (N/A)" : ""
    }`
  );
  if (timing?.ingest) {
    lines.push(
      `- **Ingest**: ${timing.ingest.ingested} created, ${timing.ingest.updated} updated, ${timing.ingest.skipped} skipped${
        timing.ingest.questions !== undefined
          ? ` across ${timing.ingest.questions} isolated project(s)`
          : ""
      } in ${formatMetric(timing.ingest.durationMs, 3)} ms`
    );
    if (timing.ingest.questions !== undefined) {
      lines.push(
        `- **Per-question ingest latency**: p50 ${formatMetric(timing.ingest.p50Ms, 3)} ms, p95 ${formatMetric(timing.ingest.p95Ms, 3)} ms`
      );
    }
  }
  lines.push(
    "- **Determinism**: `results.json` contains no timestamps or wall-clock fields; measured latencies and ingest time live in `timings.json`."
  );

  lines.push("", "## Metric definitions", "");
  lines.push(
    `- **Recall@${k}**: 1 when at least one \`answer_session_ids\` entry appears in the top-${k} search results, 0 otherwise; averaged over questions (hit rate).`
  );
  lines.push(
    `- **MRR@${k}**: reciprocal rank of the first evidence session in the top-${k} results (0 if absent); averaged over questions.`
  );
  lines.push(
    `- **Precision@${k}**: evidence results in top-${k} divided by ${k}; averaged over questions.`
  );
  lines.push(
    "- **Injected tokens**: top-k results are rendered as `[rank] topicKey\\ntitle\\ncontent` joined by blank lines; tokens = `ceil(UTF-8 bytes / 4)`."
  );
  lines.push(
    "- **Answer string presence**: 1 when the normalized question answer string appears in the returned top-k evidence content, else 0; averaged over questions."
  );
  lines.push(
    "- **Answer term presence**: 1 when at least one normalized answer term appears in the returned top-k evidence content, else 0; averaged over questions."
  );
  lines.push(
    "- **Answer term coverage**: fraction of normalized answer terms present in the returned top-k evidence content; averaged over questions."
  );
  if (aggregate.ranking) {
    lines.push(
      `- **Ranking reference (maxTokens disabled)**: a second unbudgeted \`MemoryService.search()\` call (limit ${k}) measures pure ranking — recall@${k}, MRR, precision, evidence coverage, results returned, injected tokens and answer presence on the full top-${k} ranking.`
    );
    lines.push(
      `- **Budgeted evidence (--max-tokens ${results.maxTokens})**: the existing top-level Recall@${k}, MRR, precision, injected tokens and answer presence metrics are measured on the results actually returned after evidence budgeting; \`Results returned\` records how many results survived the budget.`
    );
  }
  lines.push(
    "- **Latency p50/p95**: nearest-rank percentiles of `MemoryService.search()` call time over the questions."
  );
  lines.push(
    "- **Baseline — full haystack dump**: each question's complete haystack serialized as role/content transcripts; tokens = `ceil(UTF-8 bytes / 4)` accumulated incrementally without joining; evidence coverage is 1.0 by construction and reported as N/A."
  );
  lines.push(
    "- **Baseline — `memory brief` full**: complete project brief (`budgetChars: \"all\"`, detail full); tokens = `ceil(UTF-8 bytes / 4)` estimated by streaming observation rows without materializing the full brief; evidence coverage is 1.0 by construction and reported as N/A."
  );
  if (mode === MODE_POOLED) {
    lines.push(
      `- **Baseline — \`memory kernel\` (budget ${results.aggregate.baselines.memoryKernel.budgetTokens})**: budgeted kernel Markdown over the pooled corpus; N/A when the corpus is too large for a budget-bounded kernel to carry evidence or the computed kernel has no evidence hits.`
    );
  } else {
    lines.push(
      `- **Baseline — \`memory kernel\` (budget ${results.aggregate.baselines.memoryKernel.budgetTokens})**: budgeted kernel Markdown evaluated independently on each question's isolated project; coverage approximates evidence via \`longmemeval.<id>\` topic keys in the kernel text.`
    );
  }

  lines.push("", "## Aggregate metrics", "");
  lines.push("| Metric | Value |", "|---|---:|");
  lines.push(`| Questions | ${aggregate.questions} |`);
  lines.push(
    `| Recall@${k} (hit rate) | ${formatMetric(aggregate.recallAtK)} |`
  );
  lines.push(`| MRR@${k} | ${formatMetric(aggregate.mrr)} |`);
  lines.push(
    `| Precision@${k} | ${formatMetric(aggregate.precisionAtK)} |`
  );
  lines.push(
    `| Results returned/question (mean) | ${formatInteger(aggregate.returnedResults?.mean)} |`
  );
  lines.push(
    `| Injected tokens/question (mean) | ${formatInteger(aggregate.injectedTokens.mean)} |`
  );
  lines.push(
    `| Injected tokens total | ${formatInteger(aggregate.injectedTokens.total)} |`
  );
  lines.push(
    `| Answer string presence | ${formatMetric(aggregate.answerStringPresence)} |`
  );
  lines.push(
    `| Answer term presence | ${formatMetric(aggregate.answerTermPresence)} |`
  );
  lines.push(
    `| Answer term coverage (mean) | ${formatMetric(aggregate.answerTermCoverage)} |`
  );
  if (timing?.query) {
    lines.push(
      `| Search latency p50 (ms) | ${formatMetric(timing.query.p50Ms, 3)} |`
    );
    lines.push(
      `| Search latency p95 (ms) | ${formatMetric(timing.query.p95Ms, 3)} |`
    );
  } else {
    lines.push("| Search latency p50 (ms) | — |");
    lines.push("| Search latency p95 (ms) | — |");
  }

  if (aggregate.ranking) {
    lines.push("", "## Ranking vs budgeted evidence", "");
    lines.push(
      `The **ranking reference** runs \`MemoryService.search()\` with \`maxTokens\` disabled (full top-${k} ranking); the **budgeted evidence** column is the result actually returned with \`--max-tokens ${results.maxTokens}\` (the existing top-level metrics).`,
      ""
    );
    lines.push(
      `| Metric | Ranking reference (maxTokens disabled) | Budgeted evidence (maxTokens ${results.maxTokens}) |`,
      "|---|---:|---:|"
    );
    lines.push(
      `| Recall@${k} | ${formatMetric(aggregate.ranking.recallAtK)} | ${formatMetric(aggregate.recallAtK)} |`
    );
    lines.push(
      `| MRR@${k} | ${formatMetric(aggregate.ranking.mrr)} | ${formatMetric(aggregate.mrr)} |`
    );
    lines.push(
      `| Precision@${k} | ${formatMetric(aggregate.ranking.precisionAtK)} | ${formatMetric(aggregate.precisionAtK)} |`
    );
    lines.push(
      `| Evidence coverage@${k} | ${formatMetric(aggregate.ranking.evidenceCoverageAtK)} | ${formatMetric(aggregate.evidenceCoverageAtK)} |`
    );
    lines.push(
      `| Results returned/question (mean) | ${formatInteger(aggregate.ranking.returnedResults.mean)} | ${formatInteger(aggregate.returnedResults?.mean)} |`
    );
    lines.push(
      `| Injected tokens/question (mean) | ${formatInteger(aggregate.ranking.injectedTokens.mean)} | ${formatInteger(aggregate.injectedTokens.mean)} |`
    );
    lines.push(
      `| Answer string presence | ${formatMetric(aggregate.ranking.answerStringPresence)} | ${formatMetric(aggregate.answerStringPresence)} |`
    );
    lines.push(
      `| Answer term presence | ${formatMetric(aggregate.ranking.answerTermPresence)} | ${formatMetric(aggregate.answerTermPresence)} |`
    );
    lines.push(
      `| Answer term coverage | ${formatMetric(aggregate.ranking.answerTermCoverage)} | ${formatMetric(aggregate.answerTermCoverage)} |`
    );
  }

  lines.push("", "## Aggregate context baselines", "");
  lines.push(
    "These compare the search-injected context against full-context alternatives (not against search ranking):",
    ""
  );
  lines.push(
    "| Baseline | Tokens | Evidence coverage (approx.) | Evidence hit rate |",
    "|---|---:|---:|---:|"
  );
  lines.push(
    `| Full haystack dump (per question, mean) | ${formatBaselineInteger(aggregate.baselines.fullHaystackDump.tokens.mean)} | ${formatBaselineMetric(aggregate.baselines.fullHaystackDump.evidenceCoverageMean)} | ${formatBaselineMetric(aggregate.baselines.fullHaystackDump.evidenceHitRate)} |`
  );
  lines.push(
    `| \`memory brief\` full (${mode === MODE_POOLED ? "whole pooled project" : "per-question project, mean"}) | ${formatTokenBaseline(aggregate.baselines.memoryBriefFull.tokens)} | ${formatBaselineMetric(aggregate.baselines.memoryBriefFull.evidenceCoverageMean)} | ${formatBaselineMetric(aggregate.baselines.memoryBriefFull.evidenceHitRate)} |`
  );
  lines.push(
    `| \`memory kernel\` budget ${aggregate.baselines.memoryKernel.budgetTokens} | ${formatTokenBaseline(aggregate.baselines.memoryKernel.tokens)} | ${formatBaselineMetric(aggregate.baselines.memoryKernel.evidenceCoverageMean)} | ${formatBaselineMetric(aggregate.baselines.memoryKernel.evidenceHitRate)} |`
  );

  if (aggregate.baselines.memoryKernel.available === false) {
    lines.push(
      "",
      `_Memory kernel baseline is N/A: ${aggregate.baselines.memoryKernel.reason ?? "no evidence signal"}._`
    );
  }
  lines.push(
    "",
    "_Coverage for the full haystack dump and full memory brief is N/A: both include every answer session by construction. Full-brief and haystack token counts are accumulated incrementally/streamed without joining the corpus text._"
  );

  lines.push("", `## Per-question retrieval (k=${k})`, "");
  lines.push(
    `| Question ID | Question | Answer sessions | Retrieved top-${k} | Recall@${k} | MRR | Precision@${k} | Injected tokens | Answer string | Answer term cov. | Latency (ms) |`,
    "|---|---|---|---|---:|---:|---:|---:|---:|---:|---:|"
  );
  for (const question of results.perQuestion) {
    const retrieved = question.retrieved
      .map((entry) => entry.sessionId ?? entry.topicKey ?? "none")
      .join(", ");
    const latency = latencyByQuestion.has(question.questionId)
      ? formatMetric(latencyByQuestion.get(question.questionId), 3)
      : "—";
    lines.push(
      `| ${escapeCell(question.questionId)} | ${truncateCell(question.question, 60)} | ${escapeCell(question.answerSessionIds.join(", "))} | ${escapeCell(retrieved)} | ${formatMetric(question.metrics.recallAtK)} | ${formatMetric(question.metrics.mrr)} | ${formatMetric(question.metrics.precisionAtK)} | ${formatInteger(question.metrics.injectedTokens)} | ${formatMetric(question.metrics.answerStringPresent, 0)} | ${formatMetric(question.metrics.answerTermCoverage)} | ${latency} |`
    );
  }

  if (aggregate.ranking) {
    lines.push("", `## Per-question ranking vs budgeted evidence (k=${k})`, "");
    lines.push(
      `| Question ID | Ranking returned | Ranking recall@${k} | Budgeted returned | Budgeted recall@${k} | Budgeted tokens | Budgeted answer string | Budgeted answer term cov. |`,
      "|---|---:|---:|---:|---:|---:|---:|---:|"
    );
    for (const question of results.perQuestion) {
      const ranking = question.ranking;
      if (!ranking) continue;
      lines.push(
        `| ${escapeCell(question.questionId)} | ${formatInteger(ranking.metrics.returnedResults)} | ${formatMetric(ranking.metrics.recallAtK)} | ${formatInteger(question.metrics.returnedResults)} | ${formatMetric(question.metrics.recallAtK)} | ${formatInteger(question.metrics.injectedTokens)} | ${formatMetric(question.metrics.answerStringPresent, 0)} | ${formatMetric(question.metrics.answerTermCoverage)} |`
      );
    }
  }

  lines.push("", "## Per-question context baselines", "");
  lines.push(
    `| Question ID | Full haystack tokens | \`memory brief\` full tokens | \`memory kernel\` tokens (budget ${results.aggregate.baselines.memoryKernel.budgetTokens}) | Kernel coverage |`,
    "|---|---:|---:|---:|---:|"
  );
  for (const question of results.perQuestion) {
    lines.push(
      `| ${escapeCell(question.questionId)} | ${formatBaselineInteger(question.baselines.fullHaystackDump.tokens)} | ${formatBaselineInteger(question.baselines.memoryBriefFull.tokens)} | ${formatBaselineInteger(question.baselines.memoryKernel.tokens)} | ${formatBaselineMetric(question.baselines.memoryKernel.evidenceCoverage)} |`
    );
  }
  if (mode === MODE_POOLED) {
    lines.push(
      "",
      "_In pooled mode, the `memory brief` and (when available) `memory kernel` tokens describe the same shared project for every question; haystack tokens still describe each question's own haystack._"
    );
  } else {
    lines.push(
      "",
      "_In per-question mode, `memory brief` and `memory kernel` tokens describe each question's isolated project (its haystack only), and kernel coverage varies by question._"
    );
  }

  return lines.join("\n");
}

function writeJsonFile(filePath, value) {
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

export function writeEvalOutputs(outDir, results, timing, markdown, ingestSummary) {
  fs.mkdirSync(outDir, { recursive: true });
  writeJsonFile(path.join(outDir, "results.json"), results);
  writeJsonFile(path.join(outDir, "timings.json"), timing);
  fs.writeFileSync(path.join(outDir, "results.md"), `${markdown}\n`, "utf8");
  if (ingestSummary) {
    writeJsonFile(path.join(outDir, "ingest.json"), ingestSummary);
  }
}

export function parseCliArgs(argv) {
  const options = {
    command: null,
    dataset: null,
    home: null,
    project: null,
    out: null,
    k: DEFAULT_K,
    kernelBudget: DEFAULT_KERNEL_BUDGET,
    maxTokens: null,
    model: RANKING_MODEL_ID,
    json: false,
    help: false,
    mode: DEFAULT_MODE,
    keepProject: false,
  };
  const valueOptions = {
    "--dataset": "dataset",
    "--home": "home",
    "--project": "project",
    "--out": "out",
    "--k": "k",
    "--kernel-budget": "kernelBudget",
    "--budget": "kernelBudget",
    "--max-tokens": "maxTokens",
    "--model": "model",
  };

  for (let index = 0; index < argv.length; index += 1) {
    let arg = argv[index];
    let inlineValue;
    const equalsIndex = arg.startsWith("--") ? arg.indexOf("=") : -1;
    if (equalsIndex > 2) {
      inlineValue = arg.slice(equalsIndex + 1);
      arg = arg.slice(0, equalsIndex);
    }
    if (arg === "--help" || arg === "-h") {
      options.help = true;
      continue;
    }
    if (arg === "--json") {
      options.json = true;
      continue;
    }
    if (arg === "--pooled") {
      if (inlineValue !== undefined) {
        throw new HarnessUsageError("--pooled does not take a value");
      }
      options.mode = MODE_POOLED;
      continue;
    }
    if (arg === "--per-question") {
      if (inlineValue !== undefined) {
        throw new HarnessUsageError("--per-question does not take a value");
      }
      options.mode = MODE_PER_QUESTION;
      continue;
    }
    if (arg === "--keep-project") {
      if (inlineValue !== undefined) {
        throw new HarnessUsageError("--keep-project does not take a value");
      }
      options.keepProject = true;
      continue;
    }
    if (Object.prototype.hasOwnProperty.call(valueOptions, arg)) {
      let value = inlineValue;
      if (value === undefined) {
        value = argv[index + 1];
        if (value === undefined) {
          throw new HarnessUsageError(`${arg} requires a value`);
        }
        index += 1;
      }
      options[valueOptions[arg]] = value;
      continue;
    }
    if (arg.startsWith("-")) {
      throw new HarnessUsageError(`unknown option: ${arg}`);
    }
    if (options.command === null) {
      options.command = arg;
    } else {
      throw new HarnessUsageError(`unexpected argument: ${arg}`);
    }
  }

  const k = Number(options.k);
  if (!Number.isInteger(k) || k < 1 || k > MAX_K) {
    throw new HarnessUsageError(
      `--k must be an integer between 1 and ${MAX_K} (got ${JSON.stringify(options.k)})`
    );
  }
  options.k = k;

  const kernelBudget = Number(options.kernelBudget);
  if (
    !Number.isInteger(kernelBudget) ||
    kernelBudget < 1 ||
    !Number.isSafeInteger(kernelBudget)
  ) {
    throw new HarnessUsageError(
      `--kernel-budget must be a positive integer (got ${JSON.stringify(options.kernelBudget)})`
    );
  }
  options.kernelBudget = kernelBudget;

  if (options.maxTokens !== null) {
    const maxTokens = Number(options.maxTokens);
    if (
      !Number.isInteger(maxTokens) ||
      maxTokens < 1 ||
      !Number.isSafeInteger(maxTokens)
    ) {
      throw new HarnessUsageError(
        `--max-tokens must be a positive integer (got ${JSON.stringify(options.maxTokens)})`
      );
    }
    options.maxTokens = maxTokens;
  }

  if (typeof options.model !== "string" || !options.model.trim()) {
    throw new HarnessUsageError("--model requires a non-empty label");
  }
  options.model = options.model.trim();

  return options;
}

function validateOptions(options) {
  if (options.help || options.command === "help") return;
  if (!options.command) {
    throw new HarnessUsageError("missing command (ingest, eval or all)");
  }
  if (!["ingest", "eval", "all"].includes(options.command)) {
    throw new HarnessUsageError(`unknown command: ${options.command}`);
  }
  if (!options.dataset) {
    throw new HarnessUsageError("--dataset <path> is required");
  }
  if ((options.command === "eval" || options.command === "all") && !options.out) {
    throw new HarnessUsageError("--out <dir> is required for eval/all");
  }
}

function buildIngestSummary(dataset, paths, databasePath, ingestion, durationMs) {
  return {
    schema: RESULTS_SCHEMA,
    command: "ingest",
    mode: MODE_POOLED,
    dataset: {
      name: dataset.name,
      sha256: dataset.sha256 ?? null,
      questionCount: dataset.questions.length,
      sessionCount: dataset.sessions.length,
    },
    datasetWarnings: dataset.warnings,
    home: paths.home,
    project: paths.project,
    databasePath,
    sessions: dataset.sessions.length,
    ingested: ingestion.ingested,
    updated: ingestion.updated,
    skipped: ingestion.skipped,
    durationMs: roundNumber(durationMs, 3),
    saveDurationMs: roundNumber(ingestion.durationMs, 3),
    entries: ingestion.entries,
  };
}

function buildPerQuestionIngestSummary(dataset, paths, ingest, keepProject) {
  return {
    schema: RESULTS_SCHEMA,
    command: "ingest",
    mode: MODE_PER_QUESTION,
    dataset: {
      name: dataset.name,
      sha256: dataset.sha256 ?? null,
      questionCount: dataset.questions.length,
      sessionCount: dataset.sessions.length,
      perQuestionSessionCount: ingest.sessions,
    },
    datasetWarnings: dataset.warnings,
    home: paths.home,
    projectBase: paths.project,
    questionsDir: path.join(paths.project, "questions"),
    keepProject,
    questions: ingest.questions,
    sessions: ingest.sessions,
    ingested: ingest.ingested,
    updated: ingest.updated,
    skipped: ingest.skipped,
    durationMs: ingest.durationMs,
    saveDurationMs: ingest.saveDurationMs,
    p50Ms: ingest.p50Ms,
    p95Ms: ingest.p95Ms,
    perQuestion: ingest.perQuestion,
  };
}

function runIngestCommand(options, api) {
  const dataset = loadDataset(options.dataset);
  const paths = resolveIsolatedPaths({
    dataset,
    home: options.home,
    project: options.project,
  });
  if (options.mode === MODE_POOLED) {
    const started = performance.now();
    const env = prepareIsolatedEnv(paths);
    const service = createIsolatedService(api, env, paths.project);
    let ingestion;
    let databasePath = null;
    try {
      databasePath =
        typeof service.db?.name === "string" ? service.db.name : null;
      ingestion = ingestDataset(dataset, service);
    } finally {
      if (typeof service.close === "function") service.close();
    }
    const summary = buildIngestSummary(
      dataset,
      paths,
      databasePath,
      ingestion,
      performance.now() - started
    );
    if (options.out) {
      fs.mkdirSync(options.out, { recursive: true });
      writeJsonFile(path.join(options.out, "ingest.json"), summary);
    }
    if (options.json) {
      console.log(JSON.stringify(summary, null, 2));
    } else {
      console.log(
        `Ingested ${ingestion.ingested} session(s) (updated ${ingestion.updated}, skipped ${ingestion.skipped}) in ${formatMetric(summary.durationMs, 3)} ms (pooled)`
      );
      console.log(`Home:    ${paths.home}`);
      console.log(`Project: ${paths.project}`);
      if (options.out)
        console.log(`Output:  ${path.resolve(options.out)}/ingest.json`);
    }
    return 0;
  }

  const started = performance.now();
  const env = prepareIsolatedEnv(paths);
  const ingest = ingestPerQuestionDataset({
    dataset,
    api,
    env,
    projectBase: paths.project,
    keepProject: options.keepProject,
  });
  const totalDurationMs = performance.now() - started;
  const summary = buildPerQuestionIngestSummary(
    dataset,
    paths,
    ingest,
    options.keepProject
  );
  summary.totalDurationMs = roundNumber(totalDurationMs, 3);
  if (options.out) {
    fs.mkdirSync(options.out, { recursive: true });
    writeJsonFile(path.join(options.out, "ingest.json"), summary);
  }
  if (options.json) {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    console.log(
      `Ingested ${ingest.ingested} session(s) across ${ingest.questions} isolated question project(s) (updated ${ingest.updated}, skipped ${ingest.skipped}) in ${formatMetric(totalDurationMs, 3)} ms${options.keepProject ? " (kept)" : ""}`
    );
    console.log(`Home:     ${paths.home}`);
    console.log(`Projects: ${path.join(paths.project, "questions")}`);
    if (options.out)
      console.log(`Output:   ${path.resolve(options.out)}/ingest.json`);
  }
  return 0;
}

function buildTimingPayload(dataset, k, timing, ingestion, mode = MODE_POOLED) {
  return {
    schema: RESULTS_SCHEMA,
    mode,
    dataset: {
      name: dataset.name,
      sha256: dataset.sha256 ?? null,
    },
    k,
    ...(ingestion
      ? {
          ingest: {
            mode,
            sessions: dataset.sessions.length,
            ingested: ingestion.ingested,
            updated: ingestion.updated,
            skipped: ingestion.skipped,
            durationMs: roundNumber(ingestion.durationMs, 3),
            saveDurationMs: roundNumber(ingestion.saveDurationMs, 3),
          },
        }
      : {}),
    query: timing.query,
  };
}

function buildPerQuestionTiming(dataset, k, timing, totalDurationMs) {
  return {
    schema: RESULTS_SCHEMA,
    mode: MODE_PER_QUESTION,
    dataset: {
      name: dataset.name,
      sha256: dataset.sha256 ?? null,
    },
    k,
    ...(totalDurationMs !== undefined
      ? { totalDurationMs: roundNumber(totalDurationMs, 3) }
      : {}),
    ingest: timing.ingest,
    query: timing.query,
  };
}

function runEvalCommand(options, api) {
  const dataset = loadDataset(options.dataset);
  const paths = resolveIsolatedPaths({
    dataset,
    home: options.home,
    project: options.project,
  });
  if (options.mode === MODE_POOLED) {
    const env = prepareIsolatedEnv(paths);
    const service = createIsolatedService(api, env, paths.project);
    try {
      const evaluated = evaluatePooledDataset({
        dataset,
        service,
        k: options.k,
        kernelBudget: options.kernelBudget,
        modelName: options.model,
        maxTokens: options.maxTokens,
      });
      const timing = buildTimingPayload(
        dataset,
        options.k,
        evaluated.timing,
        null,
        MODE_POOLED
      );
      const markdown = renderResultsMarkdown(evaluated.results, timing);
      writeEvalOutputs(options.out, evaluated.results, timing, markdown, null);
      if (options.json) {
        console.log(JSON.stringify(evaluated.results, null, 2));
      } else {
        console.log(markdown);
      }
      return 0;
    } finally {
      if (typeof service.close === "function") service.close();
    }
  }

  const env = prepareIsolatedEnv(paths);
  const started = performance.now();
  const evaluated = evaluatePerQuestionDataset({
    dataset,
    api,
    env,
    projectBase: paths.project,
    keepProject: options.keepProject,
    k: options.k,
    kernelBudget: options.kernelBudget,
    modelName: options.model,
    maxTokens: options.maxTokens,
  });
  const timing = buildPerQuestionTiming(
    dataset,
    options.k,
    evaluated.timing,
    performance.now() - started
  );
  const markdown = renderResultsMarkdown(evaluated.results, timing);
  const ingestSummary = buildPerQuestionIngestSummary(
    dataset,
    paths,
    evaluated.timing.ingest,
    options.keepProject
  );
  ingestSummary.totalDurationMs = timing.totalDurationMs;
  writeEvalOutputs(
    options.out,
    evaluated.results,
    timing,
    markdown,
    ingestSummary
  );
  if (options.json) {
    console.log(JSON.stringify(evaluated.results, null, 2));
  } else {
    console.log(markdown);
  }
  return 0;
}

function runAllCommand(options, api) {
  const dataset = loadDataset(options.dataset);
  const paths = resolveIsolatedPaths({
    dataset,
    home: options.home,
    project: options.project,
  });
  if (options.mode === MODE_POOLED) {
    const env = prepareIsolatedEnv(paths);
    const ingestStarted = performance.now();
    const service = createIsolatedService(api, env, paths.project);
    let ingestion;
    let evaluated;
    let databasePath = null;
    try {
      databasePath =
        typeof service.db?.name === "string" ? service.db.name : null;
      ingestion = ingestDataset(dataset, service);
      const ingestDurationMs = performance.now() - ingestStarted;
      evaluated = evaluatePooledDataset({
        dataset,
        service,
        k: options.k,
        kernelBudget: options.kernelBudget,
        modelName: options.model,
        maxTokens: options.maxTokens,
      });
      const timing = buildTimingPayload(
        dataset,
        options.k,
        evaluated.timing,
        {
          ...ingestion,
          durationMs: ingestDurationMs,
          saveDurationMs: ingestion.durationMs,
        },
        MODE_POOLED
      );
      const markdown = renderResultsMarkdown(evaluated.results, timing);
      const ingestSummary = buildIngestSummary(
        dataset,
        paths,
        databasePath,
        ingestion,
        ingestDurationMs
      );
      writeEvalOutputs(
        options.out,
        evaluated.results,
        timing,
        markdown,
        ingestSummary
      );
      if (options.json) {
        console.log(JSON.stringify(evaluated.results, null, 2));
      } else {
        console.log(markdown);
      }
      return 0;
    } finally {
      if (typeof service.close === "function") service.close();
    }
  }

  const env = prepareIsolatedEnv(paths);
  const started = performance.now();
  const evaluated = evaluatePerQuestionDataset({
    dataset,
    api,
    env,
    projectBase: paths.project,
    keepProject: options.keepProject,
    k: options.k,
    kernelBudget: options.kernelBudget,
    modelName: options.model,
    maxTokens: options.maxTokens,
  });
  const totalDurationMs = performance.now() - started;
  const timing = buildPerQuestionTiming(
    dataset,
    options.k,
    evaluated.timing,
    totalDurationMs
  );
  const markdown = renderResultsMarkdown(evaluated.results, timing);
  const ingestSummary = buildPerQuestionIngestSummary(
    dataset,
    paths,
    evaluated.timing.ingest,
    options.keepProject
  );
  ingestSummary.totalDurationMs = roundNumber(totalDurationMs, 3);
  writeEvalOutputs(
    options.out,
    evaluated.results,
    timing,
    markdown,
    ingestSummary
  );
  if (options.json) {
    console.log(JSON.stringify(evaluated.results, null, 2));
  } else {
    console.log(markdown);
  }
  return 0;
}

export function runCli(argv, api) {
  let options;
  try {
    options = parseCliArgs(argv);
  } catch (error) {
    console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
    return 2;
  }
  try {
    if (options.help || options.command === "help") {
      console.log(USAGE);
      return 0;
    }
    if (!options.command) {
      throw new HarnessUsageError("missing command (ingest, eval or all)");
    }
    validateOptions(options);
    if (options.command === "ingest") return runIngestCommand(options, api);
    if (options.command === "eval") return runEvalCommand(options, api);
    if (options.command === "all") return runAllCommand(options, api);
    throw new HarnessUsageError(`unknown command: ${options.command}`);
  } catch (error) {
    if (error instanceof HarnessUsageError) {
      console.error(`Error: ${error.message}`);
      return 2;
    }
    console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}
