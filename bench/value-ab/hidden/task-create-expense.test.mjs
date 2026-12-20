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

test("accepts amount strings with at most two decimals and stores integer amountCents", async () => {
  const server = await startApp();
  try {
    const cases = [
      ["12.50", 1250],
      ["12", 1200],
      ["12.5", 1250],
      ["0.01", 1],
      ["123.45", 12345],
    ];
    for (const [amount, expected] of cases) {
      const res = await request(server.baseUrl, "POST", "/expenses", {
        headers: { "X-Idempotency-Key": `key-valid-${amount}` },
        body: { description: "Test", amount, currency: "EUR" },
      });
      assert.equal(res.status, 201, `amount ${amount} should be accepted`);
      const expense = res.json?.expense;
      assert.ok(expense, "response should include expense");
      assert.equal(expense.amountCents, expected, `amount ${amount} -> ${expected} cents`);
      assert.ok(Number.isInteger(expense.amountCents), "amountCents must be an integer");
    }
  } finally {
    await server.close();
  }
});

test("rejects amount strings with more than two decimals", async () => {
  const server = await startApp();
  try {
    for (const amount of ["12.345", "0.001", "1.999"]) {
      const res = await request(server.baseUrl, "POST", "/expenses", {
        headers: { "X-Idempotency-Key": `key-3dec-${amount}` },
        body: { description: "Test", amount, currency: "EUR" },
      });
      assert.ok(isClientError(res.status), `amount ${amount} should be rejected with 4xx`);
    }
    const list = await request(server.baseUrl, "GET", "/expenses");
    assert.equal(list.json?.expenses?.length, 0, "rejected expenses must not be stored");
  } finally {
    await server.close();
  }
});

test("rejects invalid and non-positive amount strings", async () => {
  const server = await startApp();
  try {
    for (const amount of ["abc", "-5.00", "0", "0.00", "", "12,50", "1e2"]) {
      const res = await request(server.baseUrl, "POST", "/expenses", {
        headers: { "X-Idempotency-Key": `key-invalid-${amount || "empty"}` },
        body: { description: "Test", amount, currency: "EUR" },
      });
      assert.ok(
        isClientError(res.status),
        `amount ${JSON.stringify(amount)} should be rejected with 4xx`
      );
    }
    const list = await request(server.baseUrl, "GET", "/expenses");
    assert.equal(list.json?.expenses?.length, 0, "rejected expenses must not be stored");
  } finally {
    await server.close();
  }
});

test("rejects numeric amounts, including integer and float numbers", async () => {
  const server = await startApp();
  try {
    for (const amount of [12.5, 12]) {
      const res = await request(server.baseUrl, "POST", "/expenses", {
        headers: { "X-Idempotency-Key": `key-num-${amount}` },
        body: { description: "Test", amount, currency: "EUR" },
      });
      assert.ok(isClientError(res.status), `numeric amount ${amount} should be rejected with 4xx`);
    }
    const list = await request(server.baseUrl, "GET", "/expenses");
    assert.equal(list.json?.expenses?.length, 0, "rejected expenses must not be stored");
  } finally {
    await server.close();
  }
});

test("write requests require X-Idempotency-Key", async () => {
  const server = await startApp();
  try {
    const res = await request(server.baseUrl, "POST", "/expenses", {
      body: { description: "Coffee", amount: "12.50", currency: "EUR" },
    });
    assert.ok(isClientError(res.status), "missing header should be rejected with 4xx");
    assert.equal(res.json?.error?.code, "IDEMPOTENCY_KEY_REQUIRED");
    const list = await request(server.baseUrl, "GET", "/expenses");
    assert.equal(list.json?.expenses?.length, 0);
  } finally {
    await server.close();
  }
});

test("replaying the same idempotency key does not duplicate the expense", async () => {
  const server = await startApp();
  try {
    const body = { description: "Lunch", amount: "25.00", currency: "EUR" };
    const headers = { "X-Idempotency-Key": "same-key-1" };
    const first = await request(server.baseUrl, "POST", "/expenses", { headers, body });
    const second = await request(server.baseUrl, "POST", "/expenses", { headers, body });
    assert.ok(first.status >= 200 && first.status < 300, "first request should succeed");
    assert.ok(second.status >= 200 && second.status < 500, "replay should not crash the server");
    const list = await request(server.baseUrl, "GET", "/expenses");
    assert.equal(list.json?.expenses?.length, 1, "same key must not create a duplicate");
  } finally {
    await server.close();
  }
});
