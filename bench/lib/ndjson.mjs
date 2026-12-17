import fs from "node:fs";

const EDIT_TOOLS = new Set([
  "write_file",
  "edit_file",
  "apply_patch",
  "create_file",
  "str_replace",
  "multi_edit",
]);

const EDIT_COMMAND =
  /\bsed\s+-i\b|\bapply_patch\b|\btee\b|(?:^|[^0-9&])>{1,2}\s*[^&|]/;

function normalizeUsage(value) {
  if (!value || typeof value !== "object") return null;
  const pick = (...keys) => {
    for (const key of keys) {
      const number = Number(value[key]);
      if (Number.isFinite(number)) return number;
    }
    return 0;
  };
  return {
    inputTokens: pick("inputTokens", "input_tokens"),
    outputTokens: pick("outputTokens", "output_tokens"),
    cacheReadTokens: pick("cacheReadTokens", "cache_read_tokens", "cacheReadInputTokens"),
    cacheWriteTokens: pick("cacheWriteTokens", "cache_write_tokens", "cacheWriteInputTokens"),
  };
}

function addUsage(total, usage) {
  if (!usage) return total;
  return {
    inputTokens: total.inputTokens + usage.inputTokens,
    outputTokens: total.outputTokens + usage.outputTokens,
    cacheReadTokens: total.cacheReadTokens + usage.cacheReadTokens,
    cacheWriteTokens: total.cacheWriteTokens + usage.cacheWriteTokens,
  };
}

function textOfInput(input) {
  if (typeof input === "string") return input;
  if (!input || typeof input !== "object") return "";
  const parts = [];
  for (const key of ["command", "cmd", "script"]) {
    if (typeof input[key] === "string") parts.push(input[key]);
  }
  if (Array.isArray(input.args)) parts.push(...input.args.map(String));
  return parts.join(" ");
}

function pathOfInput(input) {
  if (!input || typeof input !== "object") return null;
  for (const key of ["file_path", "path", "absolute_path", "target_file"]) {
    if (typeof input[key] === "string" && input[key].length > 0) return input[key];
  }
  return null;
}

/**
 * Parses the NDJSON event stream written by `cmd -p --output-format json`.
 *
 * The format has one wrapper per line (`{type:"event", event:{...}}`) and a
 * final `{type:"result", ...}` line. Unknown lines are ignored by design: the
 * CLI also emits notices and may add event kinds over time.
 */
export function parseNdjson(text) {
  const events = [];
  const malformed = [];
  let malformedCount = 0;
  let resultLine = null;
  let runEnd = null;

  const lines = String(text ?? "").split("\n");
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      malformedCount += 1;
      if (malformed.length < 5) malformed.push(line.slice(0, 240));
      continue;
    }
    if (parsed?.type === "result") {
      resultLine = parsed;
      continue;
    }
    if (parsed?.type === "event" && parsed.event && typeof parsed.event === "object") {
      events.push(parsed.event);
      if (parsed.event.type === "run_end") runEnd = parsed.event;
      continue;
    }
    if (parsed && typeof parsed.type === "string") {
      events.push(parsed);
      if (parsed.type === "run_end") runEnd = parsed;
    }
  }

  const finalResult = resultLine ?? runEnd?.result ?? null;
  const usageFromResult = normalizeUsage(finalResult?.usage ?? finalResult?.result?.usage);
  let usage = usageFromResult;
  if (!usage) {
    usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
    for (const event of events) {
      if (event.type === "model_request_end" || event.type === "turn_end") {
        usage = addUsage(usage, normalizeUsage(event.usage));
      }
    }
  }

  const models = [];
  let toolCall = null;
  const rawToolCalls = [];
  const queued = [];
  const running = [];
  let turnCount = 0;
  const eventTypes = {};
  for (const event of events) {
    eventTypes[event.type] = (eventTypes[event.type] ?? 0) + 1;
    if (event.type === "model_request_start" || event.type === "model_request_end") {
      if (typeof event.model === "string" && !models.includes(event.model)) {
        models.push(event.model);
      }
    }
    if (typeof event.turnNumber === "number") {
      turnCount = Math.max(turnCount, event.turnNumber);
    }
    if (event.type === "tool_queued") {
      queued.push(event);
    } else if (event.type === "tool_running" || event.type === "tool_start") {
      running.push(event);
    } else if (event.type === "tool_call") {
      rawToolCalls.push(event);
    }
  }
  const calls = queued.length > 0 ? queued : running.length > 0 ? running : rawToolCalls;
  const normalizedToolCalls = [];
  for (const call of calls) {
    toolCall = {
      id: call.toolCallId ?? call.id ?? null,
      toolName: call.toolName ?? call.name ?? call.tool?.name ?? "unknown",
      input: call.input ?? call.arguments ?? call.tool?.input ?? {},
    };
    normalizedToolCalls.push(toolCall);
  }

  const toolCallsByName = {};
  const muninn = {
    mcpCalls: 0,
    cliCalls: 0,
    bootstrap: false,
    handoff: false,
    toolNames: [],
  };
  const readPaths = [];
  const seenReads = new Set();
  let firstEdit = null;

  for (const call of normalizedToolCalls) {
    const name = call.toolName;
    toolCallsByName[name] = (toolCallsByName[name] ?? 0) + 1;
    const isMcp = name.startsWith("mcp__muninn__") || name === "muninn";
    const commandText = textOfInput(call.input);
    const isShell = name.includes("shell") || name.includes("terminal") || name === "exec";
    const isCli =
      isShell &&
      /(^|[/\s"'=])(muninn|dist\/cli\.js)([\s"'=]|$)/.test(commandText) &&
      !name.startsWith("mcp__muninn__");
    if (isMcp) {
      muninn.mcpCalls += 1;
      if (!muninn.toolNames.includes(name)) muninn.toolNames.push(name);
      if (name.endsWith("muninn_bootstrap")) muninn.bootstrap = true;
      if (name.endsWith("muninn_handoff")) muninn.handoff = true;
    }
    if (isCli) {
      muninn.cliCalls += 1;
      if (/\bmemory\s+brief\b|\bhook\s+session-start\b/.test(commandText)) {
        muninn.bootstrap = true;
      }
      if (/\bmemory\s+handoff\b|\bend-session\b/.test(commandText)) {
        muninn.handoff = true;
      }
    }

    if (!firstEdit && name === "read_file") {
      const filePath = pathOfInput(call.input);
      if (filePath && !seenReads.has(filePath)) {
        seenReads.add(filePath);
        readPaths.push(filePath);
      }
    }
    if (!firstEdit) {
      const shellEdit = isShell && EDIT_COMMAND.test(commandText);
      if (EDIT_TOOLS.has(name) || shellEdit) {
        firstEdit = { toolName: name };
      }
    }
  }

  const readsBeforeFirstEdit = readPaths;

  const stopReason = finalResult?.stopReason ?? null;
  const subtype = finalResult?.subtype ?? stopReason;
  const finalText = finalResult?.finalText ?? finalResult?.text ?? null;
  const durationMs =
    Number.isFinite(finalResult?.durationMs) ? finalResult.durationMs : null;
  const turns =
    Number.isFinite(finalResult?.turnCount) && finalResult.turnCount > 0
      ? finalResult.turnCount
      : turnCount;
  const sessionId =
    finalResult?.sessionId ?? finalResult?.nextState?.sessionId ?? null;

  return {
    status: finalResult ? "parsed" : "error",
    subtype,
    stopReason,
    finalText,
    durationMs,
    turns,
    usage,
    models,
    model: models[0] ?? null,
    sessionId,
    systemPromptTokens: finalResult?.systemPromptTokens ?? null,
    toolCalls: {
      count: normalizedToolCalls.length,
      byName: toolCallsByName,
    },
    muninn,
    readsBeforeFirstEdit: {
      count: readsBeforeFirstEdit.length,
      paths: readsBeforeFirstEdit,
      firstEditTool: firstEdit?.toolName ?? null,
    },
    eventTypes,
    eventCount: events.length,
    malformedLines: malformedCount,
    malformedExamples: malformed,
  };
}

export function parseNdjsonFile(filePath) {
  const text = fs.readFileSync(filePath, "utf8");
  return { ...parseNdjson(text), ndjsonPath: filePath, ndjsonBytes: Buffer.byteLength(text) };
}

/**
 * Optional token-price estimate. `cmd` does not report a per-run cost, so the
 * result stays null unless the caller supplies bench/pricing.json.
 */
export function estimateCost(usage, pricing) {
  if (!usage || !pricing) return null;
  const inputPrice = Number(pricing.inputPerMTok ?? pricing.input);
  const outputPrice = Number(pricing.outputPerMTok ?? pricing.output);
  const cacheReadPrice = Number(pricing.cacheReadPerMTok ?? pricing.cacheRead ?? inputPrice);
  if (![inputPrice, outputPrice, cacheReadPrice].every(Number.isFinite)) return null;
  const cached = Math.min(usage.cacheReadTokens ?? 0, usage.inputTokens ?? 0);
  const uncached = Math.max(0, (usage.inputTokens ?? 0) - cached);
  const cost =
    (uncached / 1_000_000) * inputPrice +
    (cached / 1_000_000) * cacheReadPrice +
    ((usage.outputTokens ?? 0) / 1_000_000) * outputPrice;
  return Math.round(cost * 1_000_000) / 1_000_000;
}
