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
export const RESULTS_SCHEMA = 1;
export const RANKING_MODEL_ID = "muninn-search-lexical-tiered-v1";
export const RANKING_MODEL_DESCRIPTION =
  "MemoryService.search() — tiered FTS5 BM25 + topic-key boost + recency + entity boost (project scope)";
export const TOKEN_RULE = "ceil(UTF-8 bytes / 4)";
export const SEARCH_CONTEXT_RULE =
  "Top-k search results rendered as '[rank] topicKey\\ntitle\\ncontent', joined by blank lines; tokens = ceil(UTF-8 bytes / 4).";
export const USAGE = `Muninn memory-retrieval harness

Usage:
  node bench/memory-retrieval/run.mjs ingest --dataset <dataset.json>
        [--home <dir>] [--project <dir>] [--out <dir>] [--json]
  node bench/memory-retrieval/run.mjs eval --dataset <dataset.json> --out <dir>
        [--home <dir>] [--project <dir>] [--k <1..20>] [--kernel-budget <tokens>]
        [--model <label>] [--json]
  node bench/memory-retrieval/run.mjs all --dataset <dataset.json> --out <dir>
        [--home <dir>] [--project <dir>] [--k <1..20>] [--kernel-budget <tokens>]
        [--model <label>] [--json]
  node bench/memory-retrieval/run.mjs help

Dataset format: LongMemEval-S JSON array of questions with question_id, question,
answer, haystack_sessions (list of {role, content} message lists),
haystack_session_ids and answer_session_ids.

Commands:
  ingest  Ingest every unique haystack session as one Muninn observation (category
          note, topicKey longmemeval.<session_id>, scope project) into an isolated
          MUNINN_HOME/project and measure elapsed time.
  eval    Run MemoryService.search() for each question at top-k (default 5) and
          report recall@k, MRR, precision@k, injected tokens, query latency
          p50/p95 and full-context baselines (haystack dump, memory brief, kernel).
  all     Run ingest followed by eval in one isolated home/project.

Options:
  --dataset <path>       LongMemEval-S JSON dataset (required)
  --home <dir>           Isolated MUNINN_HOME (default: tmp/muninn-memory-retrieval/<sha>)
  --project <dir>        Isolated project root (default: tmp/muninn-memory-retrieval/<sha>)
  --out <dir>            Output directory for results.md, results.json, timings.json
                         (required for eval/all; optional ingest.json for ingest)
  --k <n>                Top-k for search ranking, integer 1..20 (default ${DEFAULT_K})
  --kernel-budget <n>    memory kernel token budget (default ${DEFAULT_KERNEL_BUDGET})
  --budget <n>           Alias of --kernel-budget
  --model <label>        Ranking model label written to results.json (default ${RANKING_MODEL_ID})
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

function coverageFromSessionIds(answerSessionIds, sessionIds) {
  const ids = [...new Set((answerSessionIds ?? []).map(String))];
  if (ids.length === 0) return { coverage: 0, hit: 0, matched: 0 };
  const available = new Set((sessionIds ?? []).map(String));
  let matched = 0;
  for (const id of ids) {
    if (available.has(id)) matched += 1;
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
  injectedTokens: `${SEARCH_CONTEXT_RULE}`,
  baselines: {
    fullHaystackDump:
      "Per-question complete haystack serialized as role/content transcripts; tokens = ceil(UTF-8 bytes / 4); evidence coverage is exact membership of answer_session_ids in that question's haystack.",
    memoryBriefFull:
      'Complete project `memory brief` (budgetChars="all", detail full) Markdown; same full-memory context for every question; tokens = ceil(UTF-8 bytes / 4); coverage is approximate via `longmemeval.<id>` topic keys present in the brief text.',
    memoryKernel:
      "Budgeted project `memory kernel --budget N` Markdown; same full-memory context for every question; tokens = ceil(UTF-8 bytes / 4); coverage is approximate via topic keys present in the kernel text.",
  },
};

export function evaluateDataset({
  dataset,
  service,
  k = DEFAULT_K,
  kernelBudget = DEFAULT_KERNEL_BUDGET,
  modelName = RANKING_MODEL_ID,
  clock = () => performance.now(),
}) {
  const brief = service.getSessionBrief({ budgetChars: "all", detail: "full" });
  const briefMarkdown = brief?.markdown ?? "";
  const briefBytes = Buffer.byteLength(briefMarkdown, "utf8");
  const briefTokens = Math.ceil(briefBytes / 4);

  const kernel = service.getKernel({ budget: kernelBudget });
  const kernelMarkdown = kernel?.markdown ?? "";
  const kernelBytes = Buffer.byteLength(kernelMarkdown, "utf8");
  const kernelTokens = Math.ceil(kernelBytes / 4);

  const perQuestion = [];
  const latencySamples = [];

  for (const question of dataset.questions) {
    const started = clock();
    const results = service.search({ query: question.question, limit: k });
    const latencyMs = clock() - started;
    latencySamples.push(latencyMs);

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
    const contextText = formatSearchContext(top);
    const returnedBytes = Buffer.byteLength(contextText, "utf8");
    const injectedTokens = Math.ceil(returnedBytes / 4);

    const dumpText = question.haystackSessionIds
      .map((sessionId) => dataset.sessionsById.get(sessionId)?.text ?? "")
      .join("\n\n");
    const dumpBytes = Buffer.byteLength(dumpText, "utf8");
    const dumpTokens = Math.ceil(dumpBytes / 4);
    const dumpCoverage = coverageFromSessionIds(
      question.answerSessionIds,
      question.haystackSessionIds
    );
    const briefCoverage = coverageFromContextText(
      briefMarkdown,
      question.answerSessionIds
    );
    const kernelCoverage = coverageFromContextText(
      kernelMarkdown,
      question.answerSessionIds
    );

    perQuestion.push({
      questionId: question.id,
      question: question.question,
      answer: question.answer,
      answerSessionIds: question.answerSessionIds,
      k,
      retrieved,
      metrics: {
        recallAtK: metrics.recallAtK,
        mrr: roundNumber(metrics.mrr),
        precisionAtK: roundNumber(metrics.precisionAtK),
        evidenceHits: metrics.evidenceHits,
        evidenceCoverageAtK: roundNumber(metrics.evidenceCoverageAtK),
        firstEvidenceRank: metrics.firstEvidenceRank,
        injectedTokens,
        returnedBytes,
      },
      baselines: {
        fullHaystackDump: {
          tokens: dumpTokens,
          bytes: dumpBytes,
          evidenceCoverage: roundNumber(dumpCoverage.coverage),
          evidenceHit: dumpCoverage.hit,
        },
        memoryBriefFull: {
          tokens: briefTokens,
          bytes: briefBytes,
          evidenceCoverage: roundNumber(briefCoverage.coverage),
          evidenceHit: briefCoverage.hit,
        },
        memoryKernel: {
          tokens: kernelTokens,
          bytes: kernelBytes,
          budgetTokens: kernelBudget,
          evidenceCoverage: roundNumber(kernelCoverage.coverage),
          evidenceHit: kernelCoverage.hit,
        },
      },
    });
  }

  const dumpTokensList = perQuestion.map(
    (question) => question.baselines.fullHaystackDump.tokens
  );
  const injectedTokensList = perQuestion.map(
    (question) => question.metrics.injectedTokens
  );
  const aggregate = {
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
    evidenceCoverageAtK: roundNumber(
      mean(perQuestion.map((question) => question.metrics.evidenceCoverageAtK))
    ),
    injectedTokens: {
      mean: roundNumber(mean(injectedTokensList)),
      total: sum(injectedTokensList),
      min: injectedTokensList.length > 0 ? Math.min(...injectedTokensList) : 0,
      max: injectedTokensList.length > 0 ? Math.max(...injectedTokensList) : 0,
    },
    baselines: {
      fullHaystackDump: {
        description: METRIC_DEFINITIONS.baselines.fullHaystackDump,
        tokens: {
          mean: roundNumber(mean(dumpTokensList)),
          total: sum(dumpTokensList),
          min: dumpTokensList.length > 0 ? Math.min(...dumpTokensList) : 0,
          max: dumpTokensList.length > 0 ? Math.max(...dumpTokensList) : 0,
        },
        evidenceCoverageMean: roundNumber(
          mean(
            perQuestion.map(
              (question) =>
                question.baselines.fullHaystackDump.evidenceCoverage
            )
          )
        ),
        evidenceHitRate: roundNumber(
          mean(
            perQuestion.map(
              (question) => question.baselines.fullHaystackDump.evidenceHit
            )
          )
        ),
      },
      memoryBriefFull: {
        description: METRIC_DEFINITIONS.baselines.memoryBriefFull,
        tokens: {
          value: briefTokens,
          bytes: briefBytes,
        },
        evidenceCoverageMean: roundNumber(
          mean(
            perQuestion.map(
              (question) =>
                question.baselines.memoryBriefFull.evidenceCoverage
            )
          )
        ),
        evidenceHitRate: roundNumber(
          mean(
            perQuestion.map(
              (question) => question.baselines.memoryBriefFull.evidenceHit
            )
          )
        ),
      },
      memoryKernel: {
        description: METRIC_DEFINITIONS.baselines.memoryKernel,
        budgetTokens: kernelBudget,
        tokens: {
          value: kernelTokens,
          bytes: kernelBytes,
        },
        evidenceCoverageMean: roundNumber(
          mean(
            perQuestion.map(
              (question) =>
                question.baselines.memoryKernel.evidenceCoverage
            )
          )
        ),
        evidenceHitRate: roundNumber(
          mean(
            perQuestion.map(
              (question) => question.baselines.memoryKernel.evidenceHit
            )
          )
        ),
      },
    },
  };

  const results = {
    schema: RESULTS_SCHEMA,
    dataset: {
      name: dataset.name,
      sha256: dataset.sha256 ?? null,
      questionCount: dataset.questions.length,
      sessionCount: dataset.sessions.length,
    },
    k,
    rankingModel: modelName,
    ranking: {
      implementation: "MemoryService.search",
      model: modelName,
      description: RANKING_MODEL_DESCRIPTION,
      config: {
        queryMode: "smart-tiered",
        scope: "project",
      },
    },
    metricDefinitions: METRIC_DEFINITIONS,
    timingsFile: "timings.json",
    aggregate,
    perQuestion,
  };

  const timing = {
    query: {
      count: latencySamples.length,
      perQuestion: perQuestion.map((question, index) => ({
        questionId: question.questionId,
        latencyMs: roundNumber(latencySamples[index], 3),
      })),
      p50Ms: roundNumber(nearestRankPercentile(latencySamples, 0.5), 3),
      p95Ms: roundNumber(nearestRankPercentile(latencySamples, 0.95), 3),
      meanMs: roundNumber(mean(latencySamples), 3),
    },
  };

  return { results, timing, brief, kernel };
}

function formatMetric(value, digits = 3) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) {
    return "—";
  }
  return Number(value).toFixed(digits);
}

function formatInteger(value) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) {
    return "—";
  }
  return String(Math.round(Number(value)));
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
  const aggregate = results.aggregate;
  const latencyByQuestion = new Map(
    (timing?.query?.perQuestion ?? []).map((entry) => [
      entry.questionId,
      entry.latencyMs,
    ])
  );

  lines.push("# Muninn memory retrieval benchmark", "");
  lines.push(
    `- **Dataset**: \`${results.dataset.name}\`${
      results.dataset.sha256
        ? ` (sha256 \`${results.dataset.sha256.slice(0, 12)}…\`)`
        : ""
    }`
  );
  lines.push(`- **Questions**: ${results.dataset.questionCount}`);
  lines.push(`- **Haystack sessions ingested**: ${results.dataset.sessionCount}`);
  lines.push(`- **Top-k**: ${k}`);
  lines.push(
    `- **Ranking model**: \`${results.rankingModel}\` — ${results.ranking.description}`
  );
  lines.push(
    `- **Kernel budget baseline**: ${results.aggregate.baselines.memoryKernel.budgetTokens} tokens`
  );
  if (timing?.ingest) {
    lines.push(
      `- **Ingest**: ${timing.ingest.ingested} created, ${timing.ingest.updated} updated, ${timing.ingest.skipped} skipped in ${formatMetric(timing.ingest.durationMs, 3)} ms`
    );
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
    "- **Latency p50/p95**: nearest-rank percentiles of `MemoryService.search()` call time over the questions."
  );
  lines.push(
    `- **Baseline — full haystack dump**: each question's complete haystack serialized as role/content transcripts; tokens = \`ceil(UTF-8 bytes / 4)\`; coverage = fraction of \`answer_session_ids\` present in that haystack.`
  );
  lines.push(
    "- **Baseline — `memory brief` full**: complete project brief (`budgetChars: \"all\"`, detail full), identical full-memory context for every question; coverage approximates evidence via `longmemeval.<id>` topic keys in the brief text."
  );
  lines.push(
    `- **Baseline — \`memory kernel\` (budget ${results.aggregate.baselines.memoryKernel.budgetTokens})**: budgeted kernel Markdown, identical full-memory context for every question; coverage approximates evidence via topic keys in the kernel text.`
  );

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
    `| Injected tokens/question (mean) | ${formatInteger(aggregate.injectedTokens.mean)} |`
  );
  lines.push(
    `| Injected tokens total | ${formatInteger(aggregate.injectedTokens.total)} |`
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
    `| Full haystack dump (per question, mean) | ${formatInteger(aggregate.baselines.fullHaystackDump.tokens.mean)} | ${formatMetric(aggregate.baselines.fullHaystackDump.evidenceCoverageMean)} | ${formatMetric(aggregate.baselines.fullHaystackDump.evidenceHitRate)} |`
  );
  lines.push(
    `| \`memory brief\` full (whole project) | ${formatInteger(aggregate.baselines.memoryBriefFull.tokens.value)} | ${formatMetric(aggregate.baselines.memoryBriefFull.evidenceCoverageMean)} | ${formatMetric(aggregate.baselines.memoryBriefFull.evidenceHitRate)} |`
  );
  lines.push(
    `| \`memory kernel\` budget ${aggregate.baselines.memoryKernel.budgetTokens} | ${formatInteger(aggregate.baselines.memoryKernel.tokens.value)} | ${formatMetric(aggregate.baselines.memoryKernel.evidenceCoverageMean)} | ${formatMetric(aggregate.baselines.memoryKernel.evidenceHitRate)} |`
  );

  lines.push("", `## Per-question retrieval (k=${k})`, "");
  lines.push(
    `| Question ID | Question | Answer sessions | Retrieved top-${k} | Recall@${k} | MRR | Precision@${k} | Injected tokens | Latency (ms) |`,
    "|---|---|---|---|---:|---:|---:|---:|---:|"
  );
  for (const question of results.perQuestion) {
    const retrieved = question.retrieved
      .map((entry) => entry.sessionId ?? entry.topicKey ?? "none")
      .join(", ");
    const latency = latencyByQuestion.has(question.questionId)
      ? formatMetric(latencyByQuestion.get(question.questionId), 3)
      : "—";
    lines.push(
      `| ${escapeCell(question.questionId)} | ${truncateCell(question.question, 60)} | ${escapeCell(question.answerSessionIds.join(", "))} | ${escapeCell(retrieved)} | ${formatMetric(question.metrics.recallAtK)} | ${formatMetric(question.metrics.mrr)} | ${formatMetric(question.metrics.precisionAtK)} | ${formatInteger(question.metrics.injectedTokens)} | ${latency} |`
    );
  }

  lines.push("", "## Per-question context baselines", "");
  lines.push(
    `| Question ID | Full haystack tokens | Dump coverage | \`memory brief\` full tokens | Brief coverage | \`memory kernel\` tokens (budget ${results.aggregate.baselines.memoryKernel.budgetTokens}) | Kernel coverage |`,
    "|---|---:|---:|---:|---:|---:|---:|"
  );
  for (const question of results.perQuestion) {
    lines.push(
      `| ${escapeCell(question.questionId)} | ${formatInteger(question.baselines.fullHaystackDump.tokens)} | ${formatMetric(question.baselines.fullHaystackDump.evidenceCoverage)} | ${formatInteger(question.baselines.memoryBriefFull.tokens)} | ${formatMetric(question.baselines.memoryBriefFull.evidenceCoverage)} | ${formatInteger(question.baselines.memoryKernel.tokens)} | ${formatMetric(question.baselines.memoryKernel.evidenceCoverage)} |`
    );
  }
  lines.push("", "_Full-token counts for `memory brief` and `memory kernel` describe the same whole-project context for every question; coverage varies by question._");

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
    model: RANKING_MODEL_ID,
    json: false,
    help: false,
  };
  const valueOptions = {
    "--dataset": "dataset",
    "--home": "home",
    "--project": "project",
    "--out": "out",
    "--k": "k",
    "--kernel-budget": "kernelBudget",
    "--budget": "kernelBudget",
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

function runIngestCommand(options, api) {
  const dataset = loadDataset(options.dataset);
  const paths = resolveIsolatedPaths({
    dataset,
    home: options.home,
    project: options.project,
  });
  const started = performance.now();
  const env = prepareIsolatedEnv(paths);
  const service = createIsolatedService(api, env, paths.project);
  let ingestion;
  let databasePath = null;
  try {
    databasePath = typeof service.db?.name === "string" ? service.db.name : null;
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
      `Ingested ${ingestion.ingested} session(s) (updated ${ingestion.updated}, skipped ${ingestion.skipped}) in ${formatMetric(summary.durationMs, 3)} ms`
    );
    console.log(`Home:    ${paths.home}`);
    console.log(`Project: ${paths.project}`);
    if (options.out) console.log(`Output:  ${path.resolve(options.out)}/ingest.json`);
  }
  return 0;
}

function buildTimingPayload(dataset, k, timing, ingestion) {
  return {
    schema: RESULTS_SCHEMA,
    dataset: {
      name: dataset.name,
      sha256: dataset.sha256 ?? null,
    },
    k,
    ...(ingestion
      ? {
          ingest: {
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

function runEvalCommand(options, api) {
  const dataset = loadDataset(options.dataset);
  const paths = resolveIsolatedPaths({
    dataset,
    home: options.home,
    project: options.project,
  });
  const env = prepareIsolatedEnv(paths);
  const service = createIsolatedService(api, env, paths.project);
  try {
    const evaluated = evaluateDataset({
      dataset,
      service,
      k: options.k,
      kernelBudget: options.kernelBudget,
      modelName: options.model,
    });
    const timing = buildTimingPayload(dataset, options.k, evaluated.timing, null);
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

function runAllCommand(options, api) {
  const dataset = loadDataset(options.dataset);
  const paths = resolveIsolatedPaths({
    dataset,
    home: options.home,
    project: options.project,
  });
  const env = prepareIsolatedEnv(paths);
  const ingestStarted = performance.now();
  const service = createIsolatedService(api, env, paths.project);
  let ingestion;
  let evaluated;
  let databasePath = null;
  try {
    databasePath = typeof service.db?.name === "string" ? service.db.name : null;
    ingestion = ingestDataset(dataset, service);
    const ingestDurationMs = performance.now() - ingestStarted;
    evaluated = evaluateDataset({
      dataset,
      service,
      k: options.k,
      kernelBudget: options.kernelBudget,
      modelName: options.model,
    });
    const timing = buildTimingPayload(dataset, options.k, evaluated.timing, {
      ...ingestion,
      durationMs: ingestDurationMs,
      saveDurationMs: ingestion.durationMs,
    });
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
