import { defineConfig } from "vitest/config";

const root = process.env.BENCH_CLONE_ROOT;
const setupFiles = process.env.BENCH_HOST_SETUP;

if (!root) throw new Error("BENCH_CLONE_ROOT is required");
if (!setupFiles) throw new Error("BENCH_HOST_SETUP is required");

// The benchmark runs the clone's source but keeps the runner, setup and hidden
// checks outside the agent's worktree. The setup file isolates MUNINN_HOME; the
// clone's own vitest.config.ts is never trusted for scoring.
export default defineConfig({
  root,
  test: {
    include: ["test/bench-hidden-*.test.ts"],
    setupFiles: [setupFiles],
    testTimeout: 20_000,
    hookTimeout: 20_000,
  },
});
