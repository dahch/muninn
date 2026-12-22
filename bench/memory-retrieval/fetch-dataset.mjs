#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

export const LONGMEMEVAL_S_URL =
  "https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned/resolve/main/longmemeval_s_cleaned.json";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_OUT = path.join(
  SCRIPT_DIR,
  "datasets",
  "longmemeval_s_cleaned.json"
);

const USAGE = `Download the LongMemEval-S dataset from HuggingFace.

Usage:
  node bench/memory-retrieval/fetch-dataset.mjs [--out <path>] [--url <url>]
        [--force] [--timeout <seconds>]

Defaults:
  --out      bench/memory-retrieval/datasets/longmemeval_s_cleaned.json
  --url      ${LONGMEMEVAL_S_URL} (also LONGMEMEVAL_URL)
  --timeout  600 seconds

The download is streamed to an exclusive temporary file and renamed on success.
The memory-retrieval harness works offline with the bundled fixture; network
failure here does not affect it.
`;

function parseArgs(argv) {
  const options = {
    out: DEFAULT_OUT,
    url: process.env.LONGMEMEVAL_URL?.trim() || LONGMEMEVAL_S_URL,
    force: false,
    timeoutSeconds: 600,
    help: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = () => {
      const value = argv[index + 1];
      if (value === undefined) throw new Error(`${arg} requires a value`);
      index += 1;
      return value;
    };
    if (arg === "--help" || arg === "-h") {
      options.help = true;
    } else if (arg === "--force") {
      options.force = true;
    } else if (arg === "--out") {
      options.out = next();
    } else if (arg === "--url") {
      options.url = next();
    } else if (arg === "--timeout") {
      const parsed = Number(next());
      if (!Number.isFinite(parsed) || parsed <= 0) {
        throw new Error("--timeout expects a positive number of seconds");
      }
      options.timeoutSeconds = parsed;
    } else {
      throw new Error(`unknown option: ${arg}`);
    }
  }
  return options;
}

async function download({ url, out, force, timeoutSeconds }) {
  const target = path.resolve(out);
  if (fs.existsSync(target) && !force) {
    console.log(`Already exists: ${target} (use --force to download again)`);
    return 0;
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const temp = `${target}.download-${process.pid}`;
  let bytes = 0;
  try {
    const response = await fetch(url, {
      redirect: "follow",
      signal: AbortSignal.timeout(timeoutSeconds * 1000),
    });
    if (!response.ok || !response.body) {
      throw new Error(`HTTP ${response.status} ${response.statusText}`.trim());
    }
    const source = Readable.fromWeb(response.body);
    await pipeline(source, fs.createWriteStream(temp, { flags: "wx" }));
    bytes = fs.statSync(temp).size;
    fs.renameSync(temp, target);
  } catch (error) {
    fs.rmSync(temp, { force: true });
    const reason = error instanceof Error ? error.message : String(error);
    console.error(
      `fetch-dataset: download failed (${reason}).\n` +
        "The memory-retrieval harness works offline with the bundled fixture " +
        "(`--dataset bench/memory-retrieval/fixtures/mini-longmemeval.json`); retry when network is available."
    );
    return 1;
  }
  console.log(
    `Downloaded ${bytes.toLocaleString("en-US")} bytes to ${target}`
  );
  return 0;
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(
      `Error: ${error instanceof Error ? error.message : String(error)}`
    );
    console.error(USAGE);
    process.exitCode = 2;
    return;
  }
  if (options.help) {
    console.log(USAGE);
    return;
  }
  process.exitCode = await download(options);
}

main();
