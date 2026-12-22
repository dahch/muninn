#!/usr/bin/env node
import { runCli } from "./lib.mjs";

async function main() {
  let muninn;
  try {
    muninn = await import(new URL("../../dist/index.js", import.meta.url));
  } catch (error) {
    console.error(
      "bench/memory-retrieval: cannot load the built Muninn API from ../../dist/index.js.\n" +
        "Run `npm run build` in the repository root first, then retry.\n" +
        `Cause: ${error instanceof Error ? error.message : String(error)}`
    );
    process.exitCode = 1;
    return;
  }
  process.exitCode = runCli(process.argv.slice(2), muninn);
}

main();
