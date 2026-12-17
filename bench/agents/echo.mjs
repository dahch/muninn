#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";

// Deterministic offline agent for pipeline tests and CI. It emits the same
// wrapper shape as `cmd -p --output-format json`, optionally makes one trivial
// edit and (in the with arm) records the Muninn bootstrap/handoff calls.

const arm = process.env.BENCH_ARM === "with" ? "with" : "without";
const prompt = (process.env.BENCH_PROMPT ?? "").replace(/\s+/g, " ").slice(0, 160);
const sessionId = "echo-session";
const usage = {
  inputTokens: 1000,
  outputTokens: 100,
  cacheReadTokens: 200,
  cacheWriteTokens: 0,
};

const events = [];
function event(type, payload = {}) {
  events.push({ type, ...payload });
}

event("run_start", { sessionId });
event("turn_start", { turnNumber: 1 });
event("message_start", {});
event("model_request_start", { model: "echo" });
event("model_trace", { traceId: "echo-trace" });
event("tool_queued", {
  toolCallId: "echo-read",
  toolName: "read_file",
  input: { file_path: "README.md" },
});
event("tool_running", { toolCallId: "echo-read", toolName: "read_file" });
event("tool_completed", {
  toolCallId: "echo-read",
  toolName: "read_file",
  result: [{ type: "text", text: "echo fixture" }],
});

if (process.env.BENCH_ECHO_EDIT !== "0") {
  fs.writeFileSync(
    path.join(process.cwd(), "BENCH_ECHO.txt"),
    `arm=${arm}\nprompt=${prompt}\n`,
    "utf8"
  );
  event("tool_queued", {
    toolCallId: "echo-write",
    toolName: "write_file",
    input: { file_path: "BENCH_ECHO.txt" },
  });
  event("tool_running", { toolCallId: "echo-write", toolName: "write_file" });
  event("tool_completed", {
    toolCallId: "echo-write",
    toolName: "write_file",
    result: [{ type: "text", text: "written" }],
  });
}

if (arm === "with") {
  event("tool_queued", {
    toolCallId: "echo-bootstrap",
    toolName: "mcp__muninn__muninn_bootstrap",
    input: {},
  });
  event("tool_completed", {
    toolCallId: "echo-bootstrap",
    toolName: "mcp__muninn__muninn_bootstrap",
    result: [{ type: "text", text: "echo brief" }],
  });
  event("tool_queued", {
    toolCallId: "echo-handoff",
    toolName: "mcp__muninn__muninn_handoff",
    input: { goal: "echo", state: "done" },
  });
  event("tool_completed", {
    toolCallId: "echo-handoff",
    toolName: "mcp__muninn__muninn_handoff",
    result: [{ type: "text", text: "saved" }],
  });
}

event("model_request_end", {
  model: "echo",
  usage: { inputTokens: 700, outputTokens: 80, cacheReadTokens: 100, cacheWriteTokens: 0 },
  stopReason: "tool_calls",
});
event("turn_end", {
  turnNumber: 1,
  hadToolCalls: true,
  usage: { inputTokens: 700, outputTokens: 80, cacheReadTokens: 100, cacheWriteTokens: 0 },
});
event("turn_start", { turnNumber: 2 });
event("model_request_start", { model: "echo" });
event("text_delta", { delta: "echo ok" });
event("model_request_end", {
  model: "echo",
  usage: { inputTokens: 300, outputTokens: 20, cacheReadTokens: 100, cacheWriteTokens: 0 },
  stopReason: "stop",
});
event("turn_end", {
  turnNumber: 2,
  hadToolCalls: false,
  usage: { inputTokens: 300, outputTokens: 20, cacheReadTokens: 100, cacheWriteTokens: 0 },
});
event("message_end", { content: [{ type: "text", text: "echo ok" }] });
event("run_end", {
  result: {
    finalText: "echo ok",
    stopReason: "end_turn",
    turnCount: 2,
    usage,
    nextState: { sessionId },
  },
});

for (const item of events) {
  console.log(JSON.stringify({ type: "event", event: item }));
}
console.log(
  JSON.stringify({
    type: "result",
    subtype: "success",
    sessionId,
    stopReason: "end_turn",
    usage,
    durationMs: 1,
    finalText: "echo ok",
  })
);
