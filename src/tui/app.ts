/**
 * TUI runner: the only module that touches stdin/stdout, raw mode, the
 * alternate screen and service calls. State transitions stay in the pure
 * reducer; this file executes its effects and restores the terminal on every
 * exit path.
 */
import { spawnSync } from "node:child_process";
import type {
  IMemoryService,
  ObservationHistory,
  ObservationListItem,
  TimelineEvent,
} from "../service/memory-service.js";
import {
  createInitialState,
  parseScriptKeys,
  type TuiProject,
  type TuiState,
} from "./model.js";
import {
  applyData,
  applyHistoryLoaded,
  applySaveError,
  applySaveSuccess,
  reduce,
  type TuiEffect,
} from "./reducer.js";
import { render } from "./render.js";
import { detectTheme, plainTheme, type Theme } from "./theme.js";

export interface TuiWriteStream {
  write(chunk: string): unknown;
  columns?: number;
  rows?: number;
  isTTY?: boolean;
}

export interface TuiReadStream {
  isTTY?: boolean;
  setRawMode?(mode: boolean): unknown;
  resume?(): unknown;
  pause?(): unknown;
  setEncoding?(encoding: BufferEncoding): unknown;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  off?(event: string, listener: (...args: unknown[]) => void): unknown;
  removeListener?(event: string, listener: (...args: unknown[]) => void): unknown;
}

export interface RunTuiOptions {
  service: IMemoryService;
  project: TuiProject;
  input?: TuiReadStream;
  output?: TuiWriteStream;
  env?: NodeJS.ProcessEnv;
  /** Comma-separated key script; enables non-interactive frame rendering. */
  script?: string | null;
  scriptKeys?: string[] | null;
  noColor?: boolean;
  width?: number;
  height?: number;
  now?: () => number;
}

export interface RunTuiResult {
  state: TuiState;
  frames: number;
  quit: boolean;
}

export function resolveProjectBranch(root: string): string | null {
  try {
    const result = spawnSync(
      "git",
      ["-C", root, "rev-parse", "--abbrev-ref", "HEAD"],
      { encoding: "utf8", timeout: 2000 }
    );
    if (result.status !== 0) return null;
    const branch = result.stdout.trim();
    return branch && branch !== "HEAD" ? branch : null;
  } catch {
    return null;
  }
}

function loadMemory(service: IMemoryService): ObservationListItem[] {
  try {
    return service.listObservations({ scope: "all", limit: 500 });
  } catch {
    return [];
  }
}

function loadTimeline(service: IMemoryService): TimelineEvent[] {
  try {
    return service.getTimeline({
      scope: "all",
      type: "all",
      order: "desc",
      limit: 500,
    });
  } catch {
    return [];
  }
}

function loadHistory(
  service: IMemoryService,
  key: string
): ObservationHistory | null {
  try {
    return service.getObservationHistory(key, { scope: "all" });
  } catch {
    return null;
  }
}

function refreshState(
  state: TuiState,
  service: IMemoryService,
  nowMs: number
): TuiState {
  const memory = loadMemory(service);
  const timeline = loadTimeline(service);
  const history = state.historyKey
    ? loadHistory(service, state.historyKey)
    : state.data.history;
  return applyData(state, { memory, timeline, history }, nowMs);
}

function executeEffect(
  effect: TuiEffect,
  state: TuiState,
  service: IMemoryService,
  nowMs: number
): { state: TuiState; quit: boolean } {
  if (effect.type === "quit") return { state, quit: true };
  if (effect.type === "refresh") {
    return { state: refreshState(state, service, nowMs), quit: false };
  }
  if (effect.type === "loadHistory") {
    const history = loadHistory(service, effect.key);
    if (!history) {
      return {
        state: {
          ...state,
          notice: {
            kind: "error",
            text: `Could not load history for key "${effect.key}".`,
          },
        },
        quit: false,
      };
    }
    return { state: applyHistoryLoaded(state, history), quit: false };
  }

  try {
    const observation = service.saveObservation(effect.input);
    let next = applySaveSuccess(state, observation, effect.kind);
    const key = effect.input.topicKey ?? effect.input.topic_key ?? null;
    const shouldReloadHistory =
      Boolean(next.historyKey) &&
      (next.historyKey === key || next.screen === "history");
    const history =
      shouldReloadHistory && next.historyKey
        ? loadHistory(service, next.historyKey)
        : next.data.history;
    next = applyData(
      next,
      {
        memory: loadMemory(service),
        timeline: loadTimeline(service),
        history,
      },
      nowMs
    );
    return { state: next, quit: false };
  } catch (err) {
    return {
      state: applySaveError(
        state,
        err instanceof Error ? err.message : String(err)
      ),
      quit: false,
    };
  }
}

function drawFrame(
  state: TuiState,
  width: number,
  height: number,
  theme: Theme
): string {
  return render(state, width, height, theme).join("\n");
}

/** Parse one stdin chunk into reducer keys. Exported for runner tests. */
export function parseInput(data: string): string[] {
  const sequences: Array<{ sequence: string; key: string }> = [
    { sequence: "\x1b[A", key: "up" },
    { sequence: "\x1b[B", key: "down" },
    { sequence: "\x1b[C", key: "right" },
    { sequence: "\x1b[D", key: "left" },
    { sequence: "\x1b[Z", key: "shift+tab" },
    { sequence: "\x1b[5~", key: "pgup" },
    { sequence: "\x1b[6~", key: "pgdn" },
    { sequence: "\x1b[H", key: "home" },
    { sequence: "\x1b[F", key: "end" },
    { sequence: "\x1b[1~", key: "home" },
    { sequence: "\x1b[4~", key: "end" },
    { sequence: "\x1b[3~", key: "backspace" },
  ];
  const keys: string[] = [];
  let index = 0;
  while (index < data.length) {
    const rest = data.slice(index);
    const found = sequences.find((entry) => rest.startsWith(entry.sequence));
    if (found) {
      keys.push(found.key);
      index += found.sequence.length;
      continue;
    }
    // Unknown CSI/SS3 sequences (modified arrows, function keys) must be
    // consumed whole; otherwise their trailing letters would act as shortcuts.
    if (rest.startsWith("\x1b[")) {
      const csi = rest.match(/^\x1b\[[0-9;?]*[A-Za-z~]/);
      if (csi) {
        index += csi[0].length;
        continue;
      }
    }
    if (rest.startsWith("\x1bO") && rest.length >= 3) {
      index += 3;
      continue;
    }
    const char = Array.from(rest)[0]!;
    index += char.length;
    if (char === "\x1b") keys.push("esc");
    else if (char === "\r" || char === "\n") keys.push("enter");
    else if (char === "\t") keys.push("tab");
    else if (char === "\x7f" || char === "\b") keys.push("backspace");
    else if (char === "\x03") keys.push("ctrl+c");
    else if (char === "\x13") keys.push("ctrl+s");
    else if (!/[\x00-\x1f]/.test(char)) keys.push(char);
  }
  return keys;
}

export async function runTui(options: RunTuiOptions): Promise<RunTuiResult> {
  const service = options.service;
  const env = options.env ?? process.env;
  const now = options.now ?? Date.now;
  const initial = refreshState(
    createInitialState(options.project, now()),
    service,
    now()
  );

  if (options.script !== undefined && options.script !== null) {
    return runScript(options, initial, service, now);
  }
  if (options.scriptKeys !== undefined && options.scriptKeys !== null) {
    return runScript(options, initial, service, now);
  }

  const input = options.input;
  const output = options.output;
  if (!input || !output) {
    throw new Error("Interactive TUI requires stdin and stdout");
  }
  if (input.isTTY === false || output.isTTY === false) {
    throw new Error("Interactive TUI requires a TTY; use --script for automation");
  }

  const theme = options.noColor ? plainTheme : detectTheme(env, true);
  const width = Math.max(20, options.width ?? output.columns ?? 100);
  const height = Math.max(5, options.height ?? output.rows ?? 30);
  let state = initial;
  let frames = 0;
  let restored = false;
  let onResize: () => void = () => {};
  let onTerminate: () => void = () => {};
  let onEnd: () => void = () => {};
  let onData: (data: unknown) => void = () => {};

  const restore = (): void => {
    if (restored) return;
    restored = true;
    try {
      input.setRawMode?.(false);
    } catch {
      /* the terminal may already be gone */
    }
    try {
      input.pause?.();
    } catch {
      /* ignore */
    }
    try {
      output.write("\x1b[?25h\x1b[?1049l");
    } catch {
      /* EPIPE while restoring is not actionable */
    }
    process.off("SIGWINCH", onResize);
    process.off("SIGTERM", onTerminate);
    process.off("SIGINT", onTerminate);
    if (input.off) input.off("data", onData);
    else input.removeListener?.("data", onData);
    if (input.off) input.off("end", onEnd);
    else input.removeListener?.("end", onEnd);
  };

  return new Promise<RunTuiResult>((resolve, reject) => {
    let finished = false;
    const finish = (quit: boolean): void => {
      if (finished) return;
      finished = true;
      restore();
      resolve({ state, frames, quit });
    };

    onTerminate = (): void => {
      finish(false);
    };
    onEnd = (): void => {
      finish(false);
    };
    onResize = (): void => {
      try {
        writeFrame();
      } catch {
        finish(false);
      }
    };
    const writeFrame = (): void => {
      const frame = drawFrame(
        state,
        Math.max(20, output.columns ?? width),
        Math.max(5, output.rows ?? height),
        theme
      );
      output.write(`\x1b[H${frame}`);
      frames += 1;
    };
    onData = (data: unknown): void => {
      try {
        const keys = parseInput(String(data));
        for (const key of keys) {
          const result = reduce(state, key);
          state = result.state;
          for (const effect of result.effects) {
            const applied = executeEffect(effect, state, service, now());
            state = applied.state;
            if (applied.quit) {
              finish(true);
              return;
            }
          }
          if (finished) return;
        }
        writeFrame();
      } catch (err) {
        restore();
        if (!finished) {
          finished = true;
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      }
    };

    try {
      input.setRawMode?.(true);
      input.resume?.();
      input.setEncoding?.("utf8");
      input.on("data", onData);
      input.on("end", onEnd);
      process.on("SIGWINCH", onResize);
      process.on("SIGTERM", onTerminate);
      process.on("SIGINT", onTerminate);
      output.write("\x1b[?1049h\x1b[?25l\x1b[2J");
      writeFrame();
    } catch (err) {
      restore();
      reject(err instanceof Error ? err : new Error(String(err)));
    }
  });
}

function runScript(
  options: RunTuiOptions,
  initial: TuiState,
  service: IMemoryService,
  now: () => number
): RunTuiResult {
  const output = options.output;
  const keys = options.scriptKeys ?? parseScriptKeys(options.script ?? "");
  const width = Math.max(20, options.width ?? output?.columns ?? 100);
  const height = Math.max(5, options.height ?? output?.rows ?? 30);
  const write = (frame: string): void => {
    output?.write(`${frame}\n\n`);
  };
  let state = initial;
  let frames = 0;
  let quit = false;
  write(drawFrame(state, width, height, plainTheme));
  frames += 1;

  for (const key of keys) {
    const result = reduce(state, key);
    state = result.state;
    for (const effect of result.effects) {
      const applied = executeEffect(effect, state, service, now());
      state = applied.state;
      if (applied.quit) {
        quit = true;
        break;
      }
    }
    if (quit) break;
    write(drawFrame(state, width, height, plainTheme));
    frames += 1;
  }
  return { state, frames, quit };
}
