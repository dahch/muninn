import { createStore, nextId } from "./store.js";
import { buildDailyReport } from "./jobs/daily-report.js";

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(body);
}

function sendError(res, status, code, message) {
  sendJson(res, status, { error: { code, message } });
}

async function readJson(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  if (chunks.length === 0) return {};
  const text = Buffer.concat(chunks).toString("utf8");
  if (!text.trim()) return {};
  return JSON.parse(text);
}

export function createApp({ store = createStore(), now = () => new Date() } = {}) {
  async function handler(req, res) {
    const url = new URL(req.url ?? "/", "http://localhost");
    try {
      if (req.method === "GET" && url.pathname === "/health") {
        return sendJson(res, 200, { ok: true });
      }

      if (req.method === "GET" && url.pathname === "/expenses") {
        return sendJson(res, 200, { expenses: store.expenses });
      }

      if (req.method === "POST" && url.pathname === "/expenses") {
        const body = await readJson(req);
        if (
          body.description === undefined ||
          body.amount === undefined ||
          body.currency === undefined
        ) {
          return sendError(
            res,
            400,
            "INVALID_INPUT",
            "description, amount and currency are required"
          );
        }
        const expense = {
          id: nextId(store, "expense", "exp"),
          description: body.description,
          amount: body.amount,
          currency: body.currency,
          createdAt: now().toISOString(),
        };
        store.expenses.push(expense);
        return sendJson(res, 201, { expense });
      }

      const expenseMatch = url.pathname.match(/^\/expenses\/([^/]+)$/);
      if (req.method === "GET" && expenseMatch) {
        const expense = store.expenses.find((item) => item.id === expenseMatch[1]);
        if (!expense) {
          return sendError(res, 404, "NOT_FOUND", "expense not found");
        }
        return sendJson(res, 200, { expense });
      }

      const refundsMatch = url.pathname.match(/^\/expenses\/([^/]+)\/refunds$/);
      if (req.method === "GET" && refundsMatch) {
        const refunds = store.refunds.filter(
          (item) => item.expenseId === refundsMatch[1]
        );
        return sendJson(res, 200, { refunds });
      }

      if (req.method === "POST" && refundsMatch) {
        const expense = store.expenses.find((item) => item.id === refundsMatch[1]);
        if (!expense) {
          return sendError(res, 404, "NOT_FOUND", "expense not found");
        }
        return sendError(res, 501, "NOT_IMPLEMENTED", "refunds are not implemented yet");
      }

      if (req.method === "GET" && url.pathname === "/reports/daily") {
        const date = url.searchParams.get("date");
        try {
          const report = buildDailyReport({ store, date });
          return sendJson(res, 200, report);
        } catch (error) {
          if (error instanceof Error && error.message === "not implemented") {
            return sendError(
              res,
              501,
              "NOT_IMPLEMENTED",
              "daily report is not implemented yet"
            );
          }
          throw error;
        }
      }

      return sendError(res, 404, "NOT_FOUND", "route not found");
    } catch (error) {
      if (error instanceof SyntaxError) {
        return sendError(res, 400, "INVALID_JSON", "invalid JSON body");
      }
      return sendError(res, 500, "INTERNAL_ERROR", error?.message ?? "internal error");
    }
  }

  return { handler, store, now };
}
