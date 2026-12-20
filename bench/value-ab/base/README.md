# Expense Service

Small in-memory expense reimbursement service built with Node.js ESM and `node:test`.
No third-party dependencies.

## Run

```sh
npm test
npm start
```

`PORT` sets the listening port (default `3000`).

## Data model

An expense has `id`, `description`, `amount`, `currency`, and `createdAt`.
A refund has `id`, `expenseId`, `amount`, `currency`, `status` (`"pending"` or
`"completed"`), optional `approvedBy`, and `createdAt`.

`amount` is stored as provided by the client. Amount validation is not implemented
yet.

## HTTP API

All request and response bodies are JSON. Errors use this shape:

```json
{ "error": { "code": "SOME_CODE", "message": "..." } }
```

- `GET /health` -> `200 { "ok": true }`
- `GET /expenses` -> `200 { "expenses": [...] }`
- `POST /expenses` body `{ "description", "amount", "currency" }` ->
  `201 { "expense": ... }`
- `GET /expenses/:id` -> `200 { "expense": ... }` or `404`
- `GET /expenses/:id/refunds` -> `200 { "refunds": [...] }`
- `POST /expenses/:id/refunds` body
  `{ "approvedBy"?: string, "status"?: "pending" | "completed" }`
  - planned: create a full refund for the expense amount and return
    `201 { "refund": ... }`
  - currently returns `501` (not implemented)
- `GET /reports/daily?date=YYYY-MM-DD`
  - planned response: `200 { "date": "YYYY-MM-DD", "totals": { "<currency>": <number> } }`
  - currently returns `501` (not implemented)

## Development

- `src/app.js` exports `createApp({ store?, now? })` returning `{ handler, store, now }`.
- `src/store.js` exports `createStore()` with `expenses`, `refunds`, and `counters`.
- `src/jobs/daily-report.js` exports `buildDailyReport({ store, date })`.
