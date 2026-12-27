/**
 * Single source of truth for the agent-facing instructions.
 *
 * The marked block written by `muninn setup --components rules`, the dedicated
 * rules files and the MCP server instructions all derive from these bullets.
 * The bullets intentionally cover every registered tool (see TOOL_REGISTRY) and
 * the memory conventions: topicKey, scope, provenance, supersession, history,
 * handoff, graph freshness, contract verification and the read/write boundary.
 *
 * Keep each bullet to one short paragraph (1-3 wrapped lines). Do not add a
 * second hand-maintained tool list: server instructions and setup output must
 * stay byte-identical to this source.
 */

export const MUNINN_RULES_START = "<!-- muninn:rules:start -->";
export const MUNINN_RULES_END = "<!-- muninn:rules:end -->";
export const MUNINN_DEDICATED_HEADING = "# Muninn project memory";

export const MUNINN_RULES_BULLETS: readonly string[] = [
  [
    "- **Bootstrap once per session.** Call `muninn_bootstrap` at the start. If it lists DSH workspace projects,",
    "  or the working directory is not the project, choose the project with `muninn_project` action `use` and",
    "  its path, then call `muninn_bootstrap` again. A fail-open note (no project, missing database) is not fatal: continue and report it.",
  ].join("\n"),
  [
    "- **Consult memory and the graph before designing or re-reading code.** `muninn_search`: decisions, conventions,",
    "  past bugs. `muninn_context`: recent observations by category/topic. `muninn_code_search`: literal code.",
    "  `muninn_explore`/`muninn_graph`: structure, callers/callees, impact, affected tests. `muninn_inspect_symbol`: one symbol. Prefer them to re-reading the repo.",
    "  Pass `maxTokens` (`--max-tokens N`) to `muninn_search`/`muninn memory search` to cap returned evidence at an estimated-token budget.",
  ].join("\n"),
  [
    "- **Save what the session settles** with `muninn_save` (valid category): conventions, decisions, constraints,",
    "  discoveries, costly bugs. Use a stable lowercase dot-namespaced `topicKey` like `style.modules` or",
    '  `auth.boundary`; `scope` defaults to `project` and is `global` only for cross-project preferences. Pass `symbols` as `{ name, filePath, type }` or `src/file.ts::name` (bare names resolve only when unique in the indexed graph); add `files`/`agent`/`sessionId`, use `muninn_link_symbol` for one symbol, and search first to avoid duplicate keys.',
    "  Optional `importance` (1-5, default 3; small search ranking boost) and `expiresAt` (ISO UTC; CLI `--ttl 30d|12h|45m`) mark priority and expiry; expired entries are hidden from search/list/brief/kernel and removed with `muninn memory prune --expired`.",
  ].join("\n"),
  [
    '- **Supersede explicitly.** If the active key already exists, pass `supersedes: "<key>"`; without it the save',
    "  is rejected. The previous entry stays intact in history with `superseded_by` and is never deleted.",
  ].join("\n"),
  [
    "- **Watch for conflicts and expiry.** `muninn memory conflicts` lists active non-expired observations that",
    "  share a `topicKey` and category (project/global or legacy duplicates) without resolving them; `muninn doctor`",
    "  warns about `possible_conflict` and `expired_observations`, and `muninn memory prune --expired` removes expired entries.",
  ].join("\n"),
  [
    "- **Scopes: project shadows global.** For the same `topicKey` and category, an active `project` entry",
    "  hides the active `global` entry in search, context and brief. Pass `includeShadowed: true` (`--all-scopes`)",
    "  to see it marked `shadowed by project`, or promote it with `muninn memory promote <key>`.",
  ].join("\n"),
  [
    "- **Read history when a decision changed.** Pass `includeSuperseded: true` to `muninn_search` or",
    "  `muninn_context`, and call `muninn_diff` for a read-only unified diff between two versions of a key.",
    "  For humans use `muninn memory history <key>`, `muninn memory diff <key>` / `revert`, `muninn timeline`, or the TUI.",
  ].join("\n"),
  [
    "- **Ask what we believed at a date.** Use `--as-of <YYYY-MM-DD|ISO>` on `muninn memory search|brief|list`",
    "  or `asOf` on `muninn_search`/`muninn_bootstrap` to reconstruct the active knowledge state at that time",
    "  (scope precedence included); add `--explain` or `explain: true` to see the ranking components.",
  ].join("\n"),
  [
    "- **Inject a budgeted kernel when context is tight.** Call `muninn_kernel` (or `muninn memory kernel",
    "  [--budget N] [--stats] [--project-only] [--json]`) for a deterministic, token-budgeted Markdown",
    "  distillation of the active handoff and memory; `asOf` works like `muninn_bootstrap`.",
  ].join("\n"),
  [
    "- **Hand off before finishing.** Call `muninn_handoff` with the goal, current state, next steps and open",
    "  questions; `action` is optional and defaults to `checkpoint` (pass it only for",
    "  `list`/`search`/`history`/`show`/`get`/`close`/`end`). `muninn_save` is for observations, not the",
    "  handoff. This is required: it lets a later session start without re-reading the project. Use action",
    "  `list` or `search` to recover earlier handoffs after one is superseded or closed. For unattended",
    "  sessions run `muninn handoff auto [--transcript <path>]` or install the Claude SessionEnd hook with",
    "  `muninn hooks install --agent claude --auto-handoff`.",
  ].join("\n"),
  [
    "- **Keep the graph fresh.** If the code index is empty or stale, call `muninn_project` action `index`; use",
    "  `muninn_stats` for observation, symbol and edge counts when you need them.",
  ].join("\n"),
  [
    "- **Verify contracts before closing code.** Call `muninn_verify_contract`. A diagnostic with `environment: true`",
    "  means missing `@types` or `node_modules`, not a broken contract: install the dependencies or pass",
    "  `--tsconfig`/`configFile`; do not hide it with `@ts-ignore`.",
  ].join("\n"),
  [
    "- **Never edit the SQLite database or memory JSONL by hand.** Read and write through the tools or CLI. If a",
    "  tool fails, report the failure; do not bypass it.",
  ].join("\n"),
];

/** Backwards-compatible alias used by the setup writer. */
export const RULES_BULLETS = MUNINN_RULES_BULLETS;

export function buildMuninnRulesBlock(): string {
  return [
    MUNINN_RULES_START,
    "## Muninn project memory",
    "",
    ...MUNINN_RULES_BULLETS,
    MUNINN_RULES_END,
  ].join("\n");
}

export function buildMuninnDedicatedRules(): string {
  return [MUNINN_DEDICATED_HEADING, "", ...MUNINN_RULES_BULLETS, ""].join("\n");
}

export const MUNINN_RULES_BLOCK = buildMuninnRulesBlock();
export const MUNINN_DEDICATED_RULES = buildMuninnDedicatedRules();

/**
 * Builds MCP server instructions from the shared bullets. The caller supplies
 * only the session/project-specific header and any extra context lines; the
 * rules themselves always come from MUNINN_RULES_BULLETS.
 */
export function buildServerInstructionsFromRules(
  header: string,
  extra: readonly string[] = []
): string {
  return [header, "Rules:", ...MUNINN_RULES_BULLETS, ...extra].join("\n");
}

export function buildFallbackServerInstructions(): string {
  return buildServerInstructionsFromRules(
    "Muninn holds persistent project memory. Call `muninn_bootstrap` at the start; if no project is resolved, call `muninn_project` action `use` with the project path."
  );
}
