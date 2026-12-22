import type Database from "better-sqlite3";
import type { Entity, Observation } from "../db/client.js";

export type ChainScope = "project" | "global";

export interface ObservationChain {
  key: string;
  category: string;
  scope: ChainScope;
  entries: Observation[];
}

export interface ChainVersion {
  id: string;
  version: number;
  created_at: string;
  title: string;
  content: string;
}

export interface ObservationDiffResult {
  key: string;
  category: string;
  scope: ChainScope;
  from: ChainVersion;
  to: ChainVersion;
  titleChanged: boolean;
  contentChanged: boolean;
  diff: string;
}

export interface ObservationDiffOptions {
  from?: string | null;
  to?: string | null;
  category?: string | null;
  scope?: ChainScope | null;
}

export interface RevertObservationOptions {
  to: string;
  reason?: string | null;
  category?: string | null;
  scope?: ChainScope | null;
}

export interface RevertObservationResult {
  key: string;
  category: string;
  scope: ChainScope;
  changed: boolean;
  target: ChainVersion;
  superseded: ChainVersion | null;
  observation: (Observation & { entities: Entity[] }) | null;
  reason: string | null;
  message: string;
}

export type MemoryIntegrityIssueType =
  | "multiple_active"
  | "dangling_supersedes"
  | "cycle"
  | "superseded_by_mismatch";

export interface MemoryIntegrityIssue {
  type: MemoryIntegrityIssueType;
  message: string;
  ids: string[];
  key?: string | null;
  category?: string | null;
  scope?: string | null;
}

export interface MemoryIntegrityReport {
  ok: boolean;
  issues: MemoryIntegrityIssue[];
}

interface ObservationRowWithId extends Observation {
  row_id: number;
}

function timestampMillis(value: string | null | undefined): number {
  if (!value) return 0;
  const text = String(value).trim();
  if (!text) return 0;
  const withT = text.includes("T") ? text : text.replace(" ", "T");
  const withZone = /[zZ]|[+-]\d{2}:?\d{2}$/.test(withT) ? withT : `${withT}Z`;
  const parsed = Date.parse(withZone);
  return Number.isFinite(parsed) ? parsed : 0;
}

function observationColumns(db: Database.Database): string {
  const columns = tableColumns(db, "observations");
  const supersedes = columns.has("supersedes")
    ? "supersedes"
    : "NULL AS supersedes";
  const supersededBy = columns.has("superseded_by")
    ? "superseded_by"
    : "NULL AS superseded_by";
  const scope = columns.has("scope")
    ? "scope"
    : "'project' AS scope";
  const importance = columns.has("importance")
    ? "importance"
    : "3 AS importance";
  const expiresAt = columns.has("expires_at")
    ? "expires_at"
    : "NULL AS expires_at";
  return `id, project_id, category, title, content, topic_key, status,
          ${supersededBy}, ${supersedes}, ${scope}, agent, session_id, tags,
          files, ${importance}, ${expiresAt}, created_at, updated_at`;
}

function tableColumns(db: Database.Database, table: string): Set<string> {
  const rows = db
    .prepare<[], { name: string }>(`PRAGMA table_info(${table})`)
    .all();
  return new Set(rows.map((row) => row.name));
}

function scopeWhere(
  scope: ChainScope,
  projectId: string | null
): { clause: string; params: string[] } {
  if (scope === "project") {
    return {
      clause: "project_id = ? AND scope = 'project'",
      params: [projectId ?? ""],
    };
  }
  return { clause: "scope = 'global'", params: [] };
}

export interface BuildObservationChainInput {
  db: Database.Database;
  key: string;
  category?: string | null;
  scope: ChainScope;
  projectId?: string | null;
}

/**
 * Resolves one version chain for `(key, category, scope)` oldest first.
 * When the category is omitted it is inferred only if the key belongs to a
 * single category; an ambiguous key asks the caller to choose one.
 */
export function buildObservationChain(
  input: BuildObservationChainInput
): ObservationChain {
  const key = typeof input.key === "string" ? input.key.trim() : "";
  if (!key) {
    throw new Error("A topic key is required for the version chain");
  }
  if (input.scope !== "project" && input.scope !== "global") {
    throw new Error(`Invalid scope "${input.scope}"; expected "project" or "global"`);
  }

  const { clause, params } = scopeWhere(input.scope, input.projectId ?? null);
  let category =
    typeof input.category === "string" ? input.category.trim() || null : null;

  if (!category) {
    const categories = input.db
      .prepare<string[], { category: string }>(
        `SELECT DISTINCT category FROM observations
         WHERE ${clause} AND topic_key = ?
         ORDER BY category ASC`
      )
      .all(...params, key)
      .map((row) => row.category)
      .filter((value) => typeof value === "string" && value.length > 0);
    if (categories.length === 0) {
      throw new Error(
        `No observations found for key "${key}" in ${input.scope} scope`
      );
    }
    if (categories.length > 1) {
      throw new Error(
        `Key "${key}" exists in multiple categories (${categories.join(", ")}); pass --category <cat>`
      );
    }
    category = categories[0];
  }

  const columns = observationColumns(input.db);
  const seed = input.db
    .prepare<string[], ObservationRowWithId>(
      `SELECT ${columns}, rowid AS row_id FROM observations
       WHERE ${clause} AND topic_key = ? AND category = ?
       ORDER BY created_at ASC, rowid ASC`
    )
    .all(...params, key, category);
  if (seed.length === 0) {
    throw new Error(
      `No observations found for key "${key}" (${category}, ${input.scope})`
    );
  }

  const byId = new Map<string, ObservationRowWithId>();
  const queue: string[] = [];
  const remember = (row: ObservationRowWithId | undefined): void => {
    if (!row || byId.has(row.id)) return;
    byId.set(row.id, row);
    queue.push(row.id);
  };
  for (const row of seed) remember(row);

  const selectById = input.db.prepare<string[], ObservationRowWithId>(
    `SELECT ${columns}, rowid AS row_id FROM observations
     WHERE ${clause} AND category = ? AND id = ?`
  );
  const selectPredecessors = input.db.prepare<string[], ObservationRowWithId>(
    `SELECT ${columns}, rowid AS row_id FROM observations
     WHERE ${clause} AND category = ? AND superseded_by = ?
     ORDER BY created_at ASC, rowid ASC`
  );

  while (queue.length > 0 && byId.size < 200) {
    const id = queue.shift()!;
    const row = byId.get(id);
    if (!row) continue;
    for (const linked of [row.superseded_by, row.supersedes]) {
      if (!linked || byId.has(linked)) continue;
      remember(selectById.get(...params, category, linked));
    }
    for (const predecessor of selectPredecessors.all(
      ...params,
      category,
      id
    )) {
      remember(predecessor);
    }
  }

  const sorted = [...byId.values()].sort((left, right) => {
    const byCreated =
      timestampMillis(left.created_at) - timestampMillis(right.created_at);
    if (byCreated !== 0) return byCreated;
    if (left.row_id !== right.row_id) return left.row_id - right.row_id;
    return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
  });

  return {
    key,
    category,
    scope: input.scope,
    entries: sorted.map(({ row_id: _rowId, ...observation }) => ({
      ...observation,
      supersedes: observation.supersedes ?? null,
    })),
  };
}

/**
 * Resolves a `vN` version, a full id or a unique id prefix to a 0-based index
 * inside the chronological chain.
 */
export function resolveChainSelector(
  entries: Observation[],
  selector: string | null | undefined,
  label = "version"
): number {
  const trimmed = typeof selector === "string" ? selector.trim() : "";
  if (!trimmed) {
    throw new Error(`${label} selector cannot be empty`);
  }
  const exact = entries.findIndex((entry) => entry.id === trimmed);
  if (exact !== -1) return exact;

  const versionMatch = /^v(\d+)$/i.exec(trimmed);
  if (versionMatch) {
    const version = Number(versionMatch[1]);
    if (!Number.isInteger(version) || version < 1 || version > entries.length) {
      throw new Error(
        `Version "${trimmed}" does not exist; the chain has ${entries.length} version(s) (v1..v${entries.length})`
      );
    }
    return version - 1;
  }

  const matches = entries
    .map((entry, index) => ({ id: entry.id, index }))
    .filter(({ id }) => id.startsWith(trimmed));
  if (matches.length === 1) return matches[0].index;
  if (matches.length > 1) {
    throw new Error(
      `Ambiguous version id prefix "${trimmed}" matches: ${matches.map((match) => match.id).join(", ")}`
    );
  }
  throw new Error(
    `Version "${trimmed}" was not found in the chain (available: v1..v${entries.length})`
  );
}

export function chainVersionAt(
  entries: Observation[],
  index: number
): ChainVersion {
  const entry = entries[index];
  if (!entry) {
    throw new Error(`Version index ${index + 1} is outside the chain`);
  }
  return {
    id: entry.id,
    version: index + 1,
    created_at: entry.created_at,
    title: entry.title,
    content: entry.content,
  };
}

type DiffOpType = "equal" | "delete" | "insert";

interface DiffOp {
  type: DiffOpType;
  line: string;
}

function splitLines(text: string): string[] {
  if (text === "") return [];
  return text.split(/\r?\n/);
}

function lcsFallbackDeletesThenInserts(
  oldLines: string[],
  newLines: string[]
): DiffOp[] {
  return [
    ...oldLines.map((line): DiffOp => ({ type: "delete", line })),
    ...newLines.map((line): DiffOp => ({ type: "insert", line })),
  ];
}

function diffMiddleLines(oldLines: string[], newLines: string[]): DiffOp[] {
  const n = oldLines.length;
  const m = newLines.length;
  if (n === 0) {
    return newLines.map((line): DiffOp => ({ type: "insert", line }));
  }
  if (m === 0) {
    return oldLines.map((line): DiffOp => ({ type: "delete", line }));
  }
  if (n * m > 4_000_000) {
    return lcsFallbackDeletesThenInserts(oldLines, newLines);
  }
  const width = m + 1;
  const dp = new Uint32Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i * width + j] =
        oldLines[i] === newLines[j]
          ? dp[(i + 1) * width + (j + 1)] + 1
          : Math.max(
              dp[(i + 1) * width + j],
              dp[i * width + (j + 1)]
            );
    }
  }
  const ops: DiffOp[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (oldLines[i] === newLines[j]) {
      ops.push({ type: "equal", line: oldLines[i] });
      i++;
      j++;
    } else if (
      dp[(i + 1) * width + j] >= dp[i * width + (j + 1)]
    ) {
      ops.push({ type: "delete", line: oldLines[i] });
      i++;
    } else {
      ops.push({ type: "insert", line: newLines[j] });
      j++;
    }
  }
  while (i < n) {
    ops.push({ type: "delete", line: oldLines[i] });
    i++;
  }
  while (j < m) {
    ops.push({ type: "insert", line: newLines[j] });
    j++;
  }
  return ops;
}

function diffLines(oldLines: string[], newLines: string[]): DiffOp[] {
  let prefix = 0;
  const minLength = Math.min(oldLines.length, newLines.length);
  while (prefix < minLength && oldLines[prefix] === newLines[prefix]) {
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < minLength - prefix &&
    oldLines[oldLines.length - 1 - suffix] ===
      newLines[newLines.length - 1 - suffix]
  ) {
    suffix++;
  }
  const oldMiddle = oldLines.slice(prefix, oldLines.length - suffix);
  const newMiddle = newLines.slice(prefix, newLines.length - suffix);
  return [
    ...oldLines
      .slice(0, prefix)
      .map((line): DiffOp => ({ type: "equal", line })),
    ...diffMiddleLines(oldMiddle, newMiddle),
    ...oldLines
      .slice(oldLines.length - suffix)
      .map((line): DiffOp => ({ type: "equal", line })),
  ];
}

function formatRange(start: number, count: number): string {
  if (count === 1) return String(start);
  return `${start},${count}`;
}

function unifiedHunks(
  oldLines: string[],
  newLines: string[],
  context: number
): string[] {
  const ops = diffLines(oldLines, newLines);
  const changedIndices: number[] = [];
  for (let index = 0; index < ops.length; index++) {
    if (ops[index].type !== "equal") changedIndices.push(index);
  }
  if (changedIndices.length === 0) return [];

  const ranges: Array<{ start: number; end: number }> = [];
  for (const index of changedIndices) {
    const start = Math.max(0, index - context);
    const end = Math.min(ops.length, index + context + 1);
    const previous = ranges[ranges.length - 1];
    if (previous && start <= previous.end) {
      previous.end = Math.max(previous.end, end);
    } else {
      ranges.push({ start, end });
    }
  }

  const output: string[] = [];
  for (const range of ranges) {
    let oldBefore = 0;
    let newBefore = 0;
    for (let index = 0; index < range.start; index++) {
      if (ops[index].type !== "insert") oldBefore++;
      if (ops[index].type !== "delete") newBefore++;
    }
    let oldCount = 0;
    let newCount = 0;
    for (let index = range.start; index < range.end; index++) {
      if (ops[index].type !== "insert") oldCount++;
      if (ops[index].type !== "delete") newCount++;
    }
    const oldStart = oldCount === 0 ? oldBefore : oldBefore + 1;
    const newStart = newCount === 0 ? newBefore : newBefore + 1;
    output.push(
      `@@ -${formatRange(oldStart, oldCount)} +${formatRange(newStart, newCount)} @@`
    );
    for (let index = range.start; index < range.end; index++) {
      const op = ops[index];
      const marker =
        op.type === "equal" ? " " : op.type === "delete" ? "-" : "+";
      output.push(`${marker}${op.line}`);
    }
  }
  return output;
}

function buildObservationDiffText(
  from: ChainVersion,
  to: ChainVersion,
  titleChanged: boolean,
  contentChanged: boolean
): string {
  if (!titleChanged && !contentChanged) return "";
  const lines: string[] = [
    `--- v${from.version} (${from.id})`,
    `+++ v${to.version} (${to.id})`,
  ];
  if (titleChanged) {
    lines.push("Title:");
    lines.push(
      ...unifiedHunks(splitLines(from.title), splitLines(to.title), 0)
    );
  }
  if (contentChanged) {
    lines.push("Content:");
    lines.push(
      ...unifiedHunks(splitLines(from.content), splitLines(to.content), 3)
    );
  }
  return lines.join("\n");
}

export function computeObservationDiff(
  chain: ObservationChain,
  fromIndex: number,
  toIndex: number
): ObservationDiffResult {
  const from = chainVersionAt(chain.entries, fromIndex);
  const to = chainVersionAt(chain.entries, toIndex);
  const titleChanged = from.title !== to.title;
  const contentChanged = from.content !== to.content;
  return {
    key: chain.key,
    category: chain.category,
    scope: chain.scope,
    from,
    to,
    titleChanged,
    contentChanged,
    diff: buildObservationDiffText(from, to, titleChanged, contentChanged),
  };
}

interface IntegrityRow {
  id: string;
  project_id: string | null;
  category: string | null;
  topic_key: string | null;
  status: string | null;
  supersedes: string | null;
  superseded_by: string | null;
  scope: string | null;
}

function uniqueSorted(ids: string[]): string[] {
  return [...new Set(ids.filter(Boolean))].sort();
}

function findDirectedCycles(
  rows: IntegrityRow[],
  link: "supersedes" | "superseded_by",
  byId: Map<string, IntegrityRow>
): string[][] {
  const next = new Map<string, string>();
  for (const row of rows) {
    const target = row[link];
    if (target && byId.has(target)) next.set(row.id, target);
  }
  const finished = new Set<string>();
  const cycles: string[][] = [];
  for (const start of next.keys()) {
    if (finished.has(start)) continue;
    const path: string[] = [];
    const seenAt = new Map<string, number>();
    let current: string | undefined = start;
    while (current && !finished.has(current)) {
      const at = seenAt.get(current);
      if (at !== undefined) {
        cycles.push(path.slice(at));
        break;
      }
      seenAt.set(current, path.length);
      path.push(current);
      current = next.get(current);
    }
    for (const node of path) finished.add(node);
  }
  return cycles;
}

const ISSUE_ORDER: Record<MemoryIntegrityIssueType, number> = {
  multiple_active: 0,
  dangling_supersedes: 1,
  cycle: 2,
  superseded_by_mismatch: 3,
};

/**
 * Read-only integrity analysis of the observation supersession chains.
 * Legacy successors whose `supersedes` is NULL are tolerated because
 * `getObservationHistory` derives that link from `superseded_by`.
 */
export function analyzeObservationIntegrity(
  db: Database.Database
): MemoryIntegrityReport {
  const hasObservations = db
    .prepare<[], { name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'observations'"
    )
    .get();
  if (!hasObservations) {
    return { ok: true, issues: [] };
  }

  const columns = tableColumns(db, "observations");
  const supersedesExpr = columns.has("supersedes")
    ? "supersedes"
    : "NULL AS supersedes";
  const supersededByExpr = columns.has("superseded_by")
    ? "superseded_by"
    : "NULL AS superseded_by";
  const scopeExpr = columns.has("scope") ? "scope" : "'project' AS scope";
  const statusExpr = columns.has("status") ? "status" : "'active' AS status";
  const rows = db
    .prepare<[], IntegrityRow>(
      `SELECT id, project_id, category, topic_key, ${statusExpr},
              ${supersedesExpr}, ${supersededByExpr}, ${scopeExpr}
       FROM observations
       ORDER BY rowid ASC`
    )
    .all();
  const byId = new Map(rows.map((row) => [row.id, row]));
  const issues: MemoryIntegrityIssue[] = [];

  const activeGroups = new Map<string, IntegrityRow[]>();
  for (const row of rows) {
    const key = typeof row.topic_key === "string" ? row.topic_key.trim() : "";
    if (!key || row.status !== "active") continue;
    const scope = row.scope || "project";
    const groupKey = `${row.project_id ?? ""}\u0000${row.category ?? ""}\u0000${scope}\u0000${key}`;
    const group = activeGroups.get(groupKey);
    if (group) group.push(row);
    else activeGroups.set(groupKey, [row]);
  }
  for (const group of activeGroups.values()) {
    if (group.length < 2) continue;
    const first = group[0];
    const ids = uniqueSorted(group.map((row) => row.id));
    const scope = first.scope || "project";
    issues.push({
      type: "multiple_active",
      message: `Multiple active observations for key "${first.topic_key}" (${first.category}, ${scope}): ${ids.join(", ")}`,
      ids,
      key: first.topic_key,
      category: first.category,
      scope,
    });
  }

  for (const row of rows) {
    if (row.supersedes && !byId.has(row.supersedes)) {
      const ids = uniqueSorted([row.id, row.supersedes]);
      issues.push({
        type: "dangling_supersedes",
        message: `Observation ${row.id} supersedes missing id ${row.supersedes}`,
        ids,
        key: row.topic_key,
        category: row.category,
        scope: row.scope || "project",
      });
    }
  }

  for (const row of rows) {
    if (!row.superseded_by) continue;
    const successor = byId.get(row.superseded_by);
    if (!successor) {
      const ids = uniqueSorted([row.id, row.superseded_by]);
      issues.push({
        type: "superseded_by_mismatch",
        message: `Observation ${row.id} has superseded_by pointing to missing id ${row.superseded_by}`,
        ids,
        key: row.topic_key,
        category: row.category,
        scope: row.scope || "project",
      });
      continue;
    }
    if (
      successor.supersedes &&
      successor.supersedes !== row.id
    ) {
      const ids = uniqueSorted([
        row.id,
        successor.id,
        successor.supersedes,
      ]);
      issues.push({
        type: "superseded_by_mismatch",
        message: `Observation ${row.id}.superseded_by=${successor.id} but ${successor.id}.supersedes=${successor.supersedes}`,
        ids,
        key: row.topic_key,
        category: row.category,
        scope: row.scope || "project",
      });
    }
  }

  for (const row of rows) {
    if (!row.supersedes) continue;
    const predecessor = byId.get(row.supersedes);
    if (!predecessor) continue;
    if (predecessor.superseded_by !== row.id) {
      const ids = uniqueSorted([
        row.id,
        predecessor.id,
        ...(predecessor.superseded_by ? [predecessor.superseded_by] : []),
      ]);
      issues.push({
        type: "superseded_by_mismatch",
        message: `Observation ${row.id} supersedes ${predecessor.id} but ${predecessor.id}.superseded_by=${predecessor.superseded_by ?? "NULL"}`,
        ids,
        key: row.topic_key,
        category: row.category,
        scope: row.scope || "project",
      });
    }
  }

  const seenCycles = new Map<string, string[]>();
  for (const link of ["supersedes", "superseded_by"] as const) {
    for (const cycle of findDirectedCycles(rows, link, byId)) {
      const sorted = uniqueSorted(cycle);
      const cycleKey = sorted.join("\u0000");
      if (!seenCycles.has(cycleKey)) {
        seenCycles.set(cycleKey, cycle);
      }
    }
  }
  for (const cycle of seenCycles.values()) {
    const sorted = uniqueSorted(cycle);
    const path = [...cycle, cycle[0]].join(" -> ");
    issues.push({
      type: "cycle",
      message: `Supersession cycle detected: ${path}`,
      ids: sorted,
    });
  }

  issues.sort((left, right) => {
    const order = ISSUE_ORDER[left.type] - ISSUE_ORDER[right.type];
    if (order !== 0) return order;
    if (left.message !== right.message) {
      return left.message < right.message ? -1 : 1;
    }
    return 0;
  });

  return { ok: issues.length === 0, issues };
}
