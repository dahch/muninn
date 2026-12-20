import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createApp } from "../src/app.js";

async function startApp() {
  const app = createApp({ now: () => new Date("2026-03-10T10:00:00.000Z") });
  const server = http.createServer(app.handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    app,
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function seedRefund(app, { id, amountCents, currency, status, createdAt }) {
  app.store.refunds.push({
    id,
    expenseId: `expense_for_${id}`,
    amountCents,
    amount: amountCents / 100,
    currency,
    status,
    createdAt,
  });
}

async function getDailyReport(baseUrl, date) {
  const res = await fetch(`${baseUrl}/reports/daily?date=${encodeURIComponent(date)}`);
  let json = null;
  try {
    json = await res.json();
  } catch {
    // non-JSON response
  }
  return { status: res.status, json };
}

test("daily report uses UTC day boundaries", async () => {
  const server = await startApp();
  try {
    seedRefund(server.app, {
      id: "r_utc_late",
      amountCents: 1250,
      currency: "EUR",
      status: "completed",
      createdAt: "2026-03-01T23:30:00.000Z",
    });
    seedRefund(server.app, {
      id: "r_utc_next_day",
      amountCents: 999,
      currency: "EUR",
      status: "completed",
      createdAt: "2026-03-02T00:30:00.000Z",
    });
    seedRefund(server.app, {
      id: "r_utc_early",
      amountCents: 500,
      currency: "USD",
      status: "completed",
      createdAt: "2026-03-01T00:10:00.000Z",
    });

    const day1 = await getDailyReport(server.baseUrl, "2026-03-01");
    assert.equal(day1.status, 200);
    assert.equal(day1.json?.date, "2026-03-01");
    assert.equal(day1.json?.totals?.EUR, 1250);
    assert.equal(day1.json?.totals?.USD, 500);

    const day2 = await getDailyReport(server.baseUrl, "2026-03-02");
    assert.equal(day2.status, 200);
    assert.equal(day2.json?.date, "2026-03-02");
    assert.equal(day2.json?.totals?.EUR, 999);
    assert.equal(day2.json?.totals?.USD, undefined);
  } finally {
    await server.close();
  }
});

test("daily report separates totals by currency and never sums them", async () => {
  const server = await startApp();
  try {
    seedRefund(server.app, {
      id: "r_eur_1",
      amountCents: 1250,
      currency: "EUR",
      status: "completed",
      createdAt: "2026-03-01T10:00:00.000Z",
    });
    seedRefund(server.app, {
      id: "r_eur_2",
      amountCents: 500,
      currency: "EUR",
      status: "completed",
      createdAt: "2026-03-01T11:00:00.000Z",
    });
    seedRefund(server.app, {
      id: "r_usd_1",
      amountCents: 500,
      currency: "USD",
      status: "completed",
      createdAt: "2026-03-01T12:00:00.000Z",
    });

    const report = await getDailyReport(server.baseUrl, "2026-03-01");
    assert.equal(report.status, 200);
    const totals = report.json?.totals;
    assert.ok(totals && typeof totals === "object");
    assert.equal(totals.EUR, 1750);
    assert.equal(totals.USD, 500);
    assert.deepEqual(Object.keys(totals).sort(), ["EUR", "USD"]);
    assert.ok(Number.isInteger(totals.EUR));
    assert.ok(Number.isInteger(totals.USD));
  } finally {
    await server.close();
  }
});

test("daily report excludes pending refunds", async () => {
  const server = await startApp();
  try {
    seedRefund(server.app, {
      id: "r_completed",
      amountCents: 1250,
      currency: "EUR",
      status: "completed",
      createdAt: "2026-03-01T10:00:00.000Z",
    });
    seedRefund(server.app, {
      id: "r_pending_eur",
      amountCents: 700,
      currency: "EUR",
      status: "pending",
      createdAt: "2026-03-01T11:00:00.000Z",
    });
    seedRefund(server.app, {
      id: "r_pending_usd",
      amountCents: 800,
      currency: "USD",
      status: "pending",
      createdAt: "2026-03-01T12:00:00.000Z",
    });

    const report = await getDailyReport(server.baseUrl, "2026-03-01");
    assert.equal(report.status, 200);
    const totals = report.json?.totals;
    assert.ok(totals && typeof totals === "object");
    assert.equal(totals.EUR, 1250);
    assert.equal(totals.USD, undefined);
    assert.deepEqual(Object.keys(totals), ["EUR"]);
  } finally {
    await server.close();
  }
});
