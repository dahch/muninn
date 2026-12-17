import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";

/** Child processes that may still own a process group when the harness exits. */
const activeChildren = new Set();

export function nowIso() {
  return new Date().toISOString();
}

export function mkdirp(directory) {
  fs.mkdirSync(directory, { recursive: true });
  return directory;
}

export function rmrf(target) {
  fs.rmSync(target, { recursive: true, force: true });
}

export function writeJson(filePath, value) {
  mkdirp(path.dirname(filePath));
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

export function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

export function hashString(value) {
  let hash = 0;
  for (let index = 0; index < value.length; index += 1) {
    hash = (hash * 31 + value.charCodeAt(index)) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

export function truncate(value, max = 4000) {
  if (typeof value !== "string") return value;
  if (value.length <= max) return value;
  return `${value.slice(0, max)}\n… [${value.length - max} chars truncated]`;
}

export function findExecutable(name, env = process.env) {
  const pathValue = env.PATH ?? "";
  const extensions =
    process.platform === "win32"
      ? (env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM").split(";").filter(Boolean)
      : [""];
  for (const directory of pathValue.split(path.delimiter)) {
    if (!directory) continue;
    for (const extension of extensions) {
      const candidate = path.join(directory, `${name}${extension}`);
      try {
        if (!fs.statSync(candidate).isFile()) continue;
        fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      } catch {
        // Try the next directory or extension.
      }
    }
  }
  return null;
}

/**
 * Removes directories that expose a `muninn` executable from PATH.
 *
 * The control arm must not be able to invoke a globally installed Muninn. If a
 * directory contains both the agent binary and Muninn, the whole directory is
 * dropped; the README documents that a clean control needs a PATH without a
 * global Muninn.
 */
export function pathWithoutMuninn(pathValue) {
  return (pathValue ?? "")
    .split(path.delimiter)
    .filter((directory) => {
      if (!directory) return false;
      const names =
        process.platform === "win32"
          ? ["muninn.exe", "muninn.cmd", "muninn.bat", "muninn"]
          : ["muninn"];
      return !names.some((name) => {
        try {
          return fs.statSync(path.join(directory, name)).isFile();
        } catch {
          return false;
        }
      });
    })
    .join(path.delimiter);
}

export function pathWithPrefix(prefix, pathValue) {
  return [prefix, pathValue].filter(Boolean).join(path.delimiter);
}

export function killProcessTree(child, signal = "SIGTERM") {
  if (!child?.pid) return;
  if (process.platform === "win32") {
    const killer = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
    });
    killer.on("error", () => {});
    return;
  }
  try {
    process.kill(-child.pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      // The process already exited.
    }
  }
}

export function killAllChildren() {
  for (const child of activeChildren) killProcessTree(child, "SIGKILL");
}

/**
 * Runs a process, optionally streaming stdout/stderr to files.
 *
 * The child gets its own process group on POSIX so a timeout also stops the MCP
 * server and any shell commands it spawned.
 */
export function runProcess({
  command,
  args = [],
  cwd,
  env,
  timeoutMs = 0,
  stdoutPath,
  stderrPath,
  capture = false,
  label = command,
}) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    if (stdoutPath) mkdirp(path.dirname(stdoutPath));
    if (stderrPath) mkdirp(path.dirname(stderrPath));
    const outStream = stdoutPath ? fs.createWriteStream(stdoutPath) : null;
    const errStream = stderrPath ? fs.createWriteStream(stderrPath) : null;
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    let exitInfo = { code: null, signal: null };
    let timeoutTimer = null;
    let hardTimer = null;
    let streamTimer = null;

    let child;
    try {
      child = spawn(command, args, {
        cwd,
        env,
        stdio: ["ignore", "pipe", "pipe"],
        detached: process.platform !== "win32",
        windowsHide: true,
      });
    } catch (error) {
      resolve({
        command,
        args,
        label,
        cwd,
        exitCode: null,
        signal: null,
        timedOut: false,
        wallMs: Date.now() - startedAt,
        stdout,
        stderr,
        error,
      });
      return;
    }
    activeChildren.add(child);

    const finish = (error) => {
      if (settled) return;
      settled = true;
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (hardTimer) clearTimeout(hardTimer);
      if (streamTimer) clearTimeout(streamTimer);
      activeChildren.delete(child);
      // The agent may leave an MCP server or shell child behind in its process
      // group after the CLI exits. Stop the group so ports/files do not linger.
      if (process.platform !== "win32" && child.pid) {
        try {
          process.kill(-child.pid, "SIGTERM");
        } catch {
          // The group is already gone.
        }
      }
      outStream?.end();
      errStream?.end();
      resolve({
        command,
        args,
        label,
        cwd,
        exitCode: exitInfo.code,
        signal: exitInfo.signal,
        timedOut,
        wallMs: Date.now() - startedAt,
        stdout,
        stderr,
        error,
      });
    };

    const armHardTimer = () => {
      if (hardTimer) return;
      hardTimer = setTimeout(() => finish(new Error("process did not exit after SIGKILL")), 5000);
      hardTimer.unref?.();
    };

    if (timeoutMs > 0) {
      timeoutTimer = setTimeout(() => {
        timedOut = true;
        killProcessTree(child, "SIGTERM");
        armHardTimer();
        setTimeout(() => killProcessTree(child, "SIGKILL"), 2000).unref?.();
      }, timeoutMs);
      timeoutTimer.unref?.();
    }

    child.stdout?.on("data", (chunk) => {
      if (outStream) outStream.write(chunk);
      if (capture) stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk) => {
      if (errStream) errStream.write(chunk);
      if (capture) stderr += chunk.toString("utf8");
    });
    child.on("error", (error) => {
      if (errStream) errStream.write(`${error.stack ?? error.message}\n`);
      finish(error);
    });
    child.on("exit", (code, signal) => {
      exitInfo = { code, signal };
      // A grandchild may keep the pipes open; do not wait forever for `close`.
      streamTimer = setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        finish();
      }, 2000);
      streamTimer.unref?.();
    });
    child.on("close", (code, signal) => {
      exitInfo = { code, signal };
      if (streamTimer) clearTimeout(streamTimer);
      finish();
    });
  });
}

export async function runCaptured(options) {
  const result = await runProcess({ ...options, capture: true });
  return result;
}

export function requireSuccessful(result, what) {
  if (result.timedOut) {
    throw new Error(`${what} timed out after ${result.wallMs} ms`);
  }
  if (result.error) {
    throw new Error(`${what} failed: ${result.error.message}`);
  }
  if (result.exitCode !== 0) {
    const detail = `${result.stderr || result.stdout || ""}`.trim();
    throw new Error(`${what} exited ${result.exitCode}${detail ? `: ${truncate(detail, 4000)}` : ""}`);
  }
  return result;
}
