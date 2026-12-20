import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createApp } from "../src/app.js";

async function withServer(run) {
  const app = createApp({ now: () => new Date("2025-01-15T10:00:00.000Z") });
  const server = http.createServer(app.handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  try {
    await run(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test("health endpoint responds ok", async () => {
  await withServer(async (baseUrl) => {
    const res = await fetch(`${baseUrl}/health`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true });
  });
});

test("lists expenses", async () => {
  await withServer(async (baseUrl) => {
    const res = await fetch(`${baseUrl}/expenses`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { expenses: [] });
  });
});

test("unknown route returns 404", async () => {
  await withServer(async (baseUrl) => {
    const res = await fetch(`${baseUrl}/missing`);
    assert.equal(res.status, 404);
    const body = await res.json();
    assert.equal(body?.error?.code, "NOT_FOUND");
  });
});
