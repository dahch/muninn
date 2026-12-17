# Centralize the agent-facing instructions

Muninn writes agent rules into `AGENTS.md` (a marked block), dedicated rules files and the MCP initialize instructions. The text is duplicated, and a tool added to the registry can be missing from one surface.

## Required surface

- Add `src/agent-rules.ts` as the single source of truth. It must export:
  - `MUNINN_RULES_START`, `MUNINN_RULES_END`, `MUNINN_DEDICATED_HEADING`
  - `MUNINN_RULES_BULLETS` (readonly string array) and the `RULES_BULLETS` alias
  - `MUNINN_RULES_BLOCK` (marked block) and `MUNINN_DEDICATED_RULES` (dedicated file)
  - `buildMuninnRulesBlock()`, `buildMuninnDedicatedRules()`
  - `buildServerInstructionsFromRules(header, extra?)` and `buildFallbackServerInstructions()`
- The bullets must name every registered MCP tool in `TOOL_REGISTRY` (13 tools) in backticks and keep the memory conventions: bootstrap, topicKey, scope, provenance, explicit supersession, history, handoff, graph freshness, contract verification and the read/write boundary. Keep each bullet to one short paragraph.
- The marked block wraps `## Muninn project memory` and the bullets between the start/end markers. The dedicated file starts with `# Muninn project memory`, has no markers, and contains the same bullets.
- Update `src/mcp/server.ts` so the normal, session-aware and fallback instructions are derived from `buildServerInstructionsFromRules` and the shared bullets. Do not keep a second hand-maintained tool list.
- The setup writer still has its own copy at this base. Leave its behavior intact; a follow-up task migrates it. Do not break `muninn setup`.
- Keep `npm test` and `npm run typecheck` green.
