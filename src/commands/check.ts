import path from "node:path";
import chalk from "chalk";
import {
  MAX_CONTRACT_DIAGNOSTICS,
  contractDiagnosticTotal,
  formatDiagnosticSummary,
  summarizeDiagnostics,
  verifyTypeScriptContracts,
} from "../contracts/compiler.js";
import { TYPESCRIPT_REQUIRED_MESSAGE } from "../util/typescript.js";

export function printCheckUsage(): void {
  console.log(`muninn check — Static TypeScript execution contract verification

Usage:
  muninn check [files...] [--project <path>] [--tsconfig <path>]

Options:
  --project <path>   Target project root (default: cwd)
  --tsconfig <path>  Explicit tsconfig override (relative to the project root)

Each file uses the nearest tsconfig that includes it (test files prefer
tsconfig.test.json/tsconfig.spec.json). Missing type libraries are reported as
one consolidated environment error; real contract errors are never hidden.
`);
}

function printDiagnostics(
  diagnostics: ReturnType<typeof verifyTypeScriptContracts>["diagnostics"],
  write: (line: string) => void
): void {
  for (const d of diagnostics) {
    const loc = chalk.cyan(`${d.filePath}:${d.line}:${d.character}`);
    const code = chalk.yellow(`[${d.code}]`);
    const category =
      d.category === "error"
        ? chalk.red(`ERROR${d.environment ? " · ENVIRONMENT" : ""}`)
        : chalk.yellow(
            `${d.category.toUpperCase()}${d.environment ? " · ENVIRONMENT" : ""}`
          );
    write(`- ${loc} ${code} ${category}: ${d.message}`);
    if (d.snippet) write(chalk.dim(d.snippet) + "\n");
  }
}

export async function handleCheckCommand(
  files: string[],
  args: Record<string, string | boolean | undefined>
): Promise<void> {
  if (args["--help"] || args["-h"]) {
    printCheckUsage();
    return;
  }

  if (args["--tsconfig"] === true) {
    console.error(chalk.red("Error: --tsconfig requires a path."));
    process.exitCode = 1;
    return;
  }

  const projectRoot =
    typeof args["--project"] === "string"
      ? path.resolve(args["--project"])
      : typeof args["--root"] === "string"
        ? path.resolve(args["--root"])
        : process.cwd();
  const configFile =
    typeof args["--tsconfig"] === "string" ? args["--tsconfig"] : undefined;
  const targetFiles = files.length > 0 ? files : undefined;
  let result: ReturnType<typeof verifyTypeScriptContracts>;
  try {
    result = verifyTypeScriptContracts(projectRoot, targetFiles, {
      configFile,
    });
  } catch (error) {
    if (
      error instanceof Error &&
      error.message.startsWith(TYPESCRIPT_REQUIRED_MESSAGE)
    ) {
      console.error(chalk.red(`Error: ${error.message}`));
      process.exitCode = 1;
      return;
    }
    throw error;
  }
  const summary =
    result.summary ?? summarizeDiagnostics(result.diagnostics);
  const total = contractDiagnosticTotal(summary);
  const summaryText = formatDiagnosticSummary(summary);
  const omitted = result.truncated
    ? Math.max(0, total - result.diagnostics.length)
    : 0;

  if (result.valid) {
    console.log(
      chalk.green(
        `✔ TypeScript contracts verified: 0 errors (${result.diagnostics.length} diagnostic(s)).`
      )
    );
    if (result.diagnostics.length > 0) {
      if (summaryText) console.log(chalk.dim(`Summary: ${summaryText}`));
      console.log(chalk.yellow("\nDiagnostics:"));
      printDiagnostics(result.diagnostics, (line) => console.log(line));
      if (omitted > 0) {
        console.log(
          chalk.dim(
            `+${omitted} more diagnostic(s) omitted; see the summary above.`
          )
        );
      }
    }
    return;
  }

  console.error(
    chalk.red.bold(
      `✖ TypeScript contracts check failed with ${result.errorsCount} error(s):\n`
    )
  );
  if (summaryText) {
    console.error(chalk.dim(`Summary: ${summaryText}`));
  }
  printDiagnostics(result.diagnostics, (line) => console.error(line));
  if (result.truncated) {
    console.error(
      chalk.dim(
        `+${omitted} more diagnostic(s) omitted; see the summary above (max ${MAX_CONTRACT_DIAGNOSTICS} shown).`
      )
    );
  }

  process.exitCode = 1;
}
