/**
 * `muninn tui` — interactive memory inspector.
 *
 * The command is intentionally thin: input parsing, service construction and
 * error reporting live here; the pure state/reducer/renderer and the IO runner
 * live under `src/tui/`.
 */
import chalk from "chalk";
import { MemoryService } from "../service/memory-service.js";
import {
  resolveProjectBranch,
  runTui,
} from "../tui/app.js";

export function printTuiUsage(): void {
  console.log(`muninn tui — interactive memory, history and timeline inspector

Usage:
  muninn tui [--project <path>] [--db <path>] [--no-color]
  muninn tui --script "j,enter,h,q" [--project <path>] [--db <path>]

Screens:
  1 Memory    active entries; / search, c category, o scope, Enter details,
              n new, s supersede, h history
  2 History   one key's full chain; [ ] change key, Enter details
  3 Timeline  derived activity; t type, o scope, a order
  4 Help      shortcuts and the append-only model

Global keys: Tab/Shift+Tab or 1..4 switch, r refresh, ? help, q quit.
Forms: Tab/Shift+Tab fields, ←/→ category, Ctrl+S save, Esc cancel.

Script mode renders plain frames without a TTY and exits 0. Named keys are
enter, tab, esc, up, down, left, right, pgup, pgdn, home, end, backspace,
ctrl+s and ctrl+c; type:text types literal text (\\n and \\t are supported).
`);
}

export async function handleTuiCommand(
  args: Record<string, string | boolean | undefined>
): Promise<void> {
  if (args["--help"] || args["-h"]) {
    printTuiUsage();
    return;
  }

  const dbPath = typeof args["--db"] === "string" ? args["--db"] : undefined;
  const projectRoot =
    typeof args["--project"] === "string"
      ? args["--project"]
      : typeof args["--root"] === "string"
        ? args["--root"]
        : undefined;
  const script =
    typeof args["--script"] === "string"
      ? args["--script"]
      : typeof args["--keys"] === "string"
        ? args["--keys"]
        : undefined;

  if (args["--script"] === true || args["--keys"] === true) {
    console.error(chalk.red("Error: --script requires a key sequence."));
    process.exitCode = 1;
    return;
  }
  if (script === undefined && (!process.stdin.isTTY || !process.stdout.isTTY)) {
    console.error(
      chalk.red(
        'Error: `muninn tui` needs a TTY. Use --script "j,enter,h,q" for non-interactive rendering.'
      )
    );
    process.exitCode = 1;
    return;
  }

  const service = new MemoryService({ dbPath, projectRoot });
  try {
    const root = service.currentProject.root_path || process.cwd();
    await runTui({
      service,
      project: {
        name: service.currentProject.name,
        root,
        branch: resolveProjectBranch(root),
      },
      input: process.stdin,
      output: process.stdout,
      env: process.env,
      script,
      noColor: args["--no-color"] === true,
    });
  } catch (err: unknown) {
    console.error(
      chalk.red(`Error: ${err instanceof Error ? err.message : String(err)}`)
    );
    process.exitCode = 1;
  } finally {
    service.close?.();
  }
}
