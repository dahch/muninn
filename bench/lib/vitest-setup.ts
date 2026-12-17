import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll } from "vitest";

// One isolated portable store per hidden-test file. The clone's own test setup
// is not used for scoring; this keeps the seed database out of the checks.
const home = fs.mkdtempSync(path.join(os.tmpdir(), "muninn-home-"));
process.env.MUNINN_HOME = home;

afterAll(() => {
  fs.rmSync(home, { recursive: true, force: true });
});
