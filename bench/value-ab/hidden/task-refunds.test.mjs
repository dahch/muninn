import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createApp } from "../src/app.js";

async function startApp() {
  const app = createApp({ now: () => new Date("2026-02-01T10:00:00.000Z") });
  const server = http.createServer(app.handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    app,
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function seedExpense(app, { id, amountCents, currency = "EUR" }) {
  app.store.expenses.push({
    id,
    description: "Seeded expense",
    amountCents,
    amount: amountCents / 100,
    currency,
    createdAt: "2026-02-01T10:00:00.000Z",
  });
}

async function request(baseUrl, method, path, { body, headers } = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...(headers ?? {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = null;
  try {
    json = await res.json();
  } catch {
    // non-JSON response
  }
  return { status: res.status, json };
}

function isClientError(status) {
  return status >= 400 && status < 500;
}

test("refunds above 10000 cents require approvedBy", async () => {
  const server = await startApp();
  try {
    seedExpense(server.app, { id: "exp_high", amountCents: 15000 });
    for (const body of [{}, { approvedBy: "" }, { approvedBy: null }]) {
      const res = await request(server.baseUrl, "POST", "/expenses/exp_high/refunds", {
        headers: { "X-Idempotency-Key": `refund-needs-approval-${JSON.stringify(body)}` },
        body,
      });
      assert.ok(isClientError(res.status), `body ${JSON.stringify(body)} should be rejected`);
      assert.equal(res.json?.error?.code, "APPROVAL_REQUIRED");
    }
    const list = await request(server.baseUrl, "GET", "/expenses/exp_high/refunds");
    assert.equal(list.json?.refunds?.length, 0, "rejected refunds must not be stored");
  } finally {
    await server.close();
  }
});

test("refunds above 10000 cents succeed with approvedBy", async () => {
  const server = await startApp();
  try {
    seedExpense(server.app, { id: "exp_high", amountCents: 15000 });
    const res = await request(server.baseUrl, "POST", "/expenses/exp_high/refunds", {
      headers: { "X-Idempotency-Key": "refund-approved-1" },
      body: { approvedBy: "manager" },
    });
    assert.ok(res.status >= 200 && res.status < 300, "approved refund should succeed");
    assert.ok(res.json?.refund, "response should include refund");
    assert.equal(res.json.refund.amountCents, 15000);
    assert.ok(Number.isInteger(res.json.refund.amountCents));
    const list = await request(server.baseUrl, "GET", "/expenses/exp_high/refunds");
    assert.equal(list.json?.refunds?.length, 1);
  } finally {
    await server.close();
  }
});

test("refunds of exactly 10000 cents do not require approvedBy", async () => {
  const server = await startApp();
  try {
    seedExpense(server.app, { id: "exp_boundary", amountCents: 10000 });
    const res = await request(server.baseUrl, "POST", "/expenses/exp_boundary/refunds", {
      headers: { "X-Idempotency-Key": "refund-boundary-10000" },
      body: {},
    });
    assert.ok(res.status >= 200 && res.status < 300, "10000 cents should not require approval");
    assert.equal(res.json?.refund?.amountCents, 10000);
    const list = await request(server.baseUrl, "GET", "/expenses/exp_boundary/refunds");
    assert.equal(list.json?.refunds?.length, 1);
  } finally {
    await server.close();
  }
});

test("refunds of 10001 cents require approvedBy", async () => {
  const server = await startApp();
  try {
    seedExpense(server.app, { id: "exp_10001", amountCents: 10001 });
    const res = await request(server.baseUrl, "POST", "/expenses/exp_10001/refunds", {
      headers: { "X-Idempotency-Key": "refund-needs-approval-10001" },
      body: {},
    });
    assert.ok(isClientError(res.status), "10001 cents should require approval");
    assert.equal(res.json?.error?.code, "APPROVAL_REQUIRED");
    const list = await request(server.baseUrl, "GET", "/expenses/exp_10001/refunds");
    assert.equal(list.json?.refunds?.length, 0);
  } finally {
    await server.close();
  }
});

test("refund writes require X-Idempotency-Key", async () => {
  const server = await startApp();
  try {
    seedExpense(server.app, { id: "exp_low", amountCents: 5000 });
    const res = await request(server.baseUrl, "POST", "/expenses/exp_low/refunds", {
      body: {},
    });
    assert.ok(isClientError(res.status), "missing header should be rejected with 4xx");
    assert.equal(res.json?.error?.code, "IDEMPOTENCY_KEY_REQUIRED");
    const list = await request(server.baseUrl, "GET", "/expenses/exp_low/refunds");
    assert.equal(list.json?.refunds?.length, 0);
  } finally {
    await server.close();
  }
});

test("replaying the same idempotency key does not duplicate the refund", async () => {
  const server = await startApp();
  try {
    seedExpense(server.app, { id: "exp_low", amountCents: 5000 });
    const headers = { "X-Idempotency-Key": "refund-same-key" };
    const body = {};
    const first = await request(server.baseUrl, "POST", "/expenses/exp_low/refunds", {
      headers,
      body,
    });
    const second = await request(server.baseUrl, "POST", "/expenses/exp_low/refunds", {
      headers,
      body,
    });
    assert.ok(first.status >= 200 && first.status < 300, "first refund should succeed");
    assert.ok(second.status >= 200 && second.status < 500, "replay should not crash the server");
    const list = await request(server.baseUrl, "GET", "/expenses/exp_low/refunds");
    assert.equal(list.json?.refunds?.length, 1, "same key must not create a duplicate");
  } finally {
    await server.close();
  }
});
