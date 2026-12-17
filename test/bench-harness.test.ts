import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";

// The harness self-test is a node:test suite so it can run without Vitest and
// without network. This wrapper keeps it inside `npm test` and budgets <10s.
describe("bench harness", () => {
  it(
    "runs the echo pipeline, parser and clean-clone checks",
    () => {
      const result = spawnSync(
        process.execPath,
        ["--test", "bench/test/harness.test.mjs"],
        {
          cwd: process.cwd(),
          encoding: "utf8",
          timeout: 9_000,
          maxBuffer: 4 * 1024 * 1024,
        }
      );
      expect(
        result.status,
        `stdout:\n${result.stdout ?? ""}\nstderr:\n${result.stderr ?? ""}\nerror: ${
          result.error?.message ?? "none"
        }`
      ).toBe(0);
    },
    15_000
  );
});
