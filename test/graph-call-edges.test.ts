import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { extractFile } from "../src/graph/extractor.js";
import type { ExtractedEdge, ExtractedFile } from "../src/graph/types.js";
import { MemoryService } from "../src/service/memory-service.js";
import {
  findSymbol,
  getEdges,
  getImpact,
  indexProject,
} from "../src/graph/index.js";

const roots: string[] = [];

function tempRoot(prefix: string): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  roots.push(root);
  return root;
}

function writeTree(root: string, files: Record<string, string>): void {
  for (const [relativePath, content] of Object.entries(files)) {
    const absolutePath = path.join(root, relativePath);
    fs.mkdirSync(path.dirname(absolutePath), { recursive: true });
    fs.writeFileSync(absolutePath, content);
  }
}

function symbolQualified(file: ExtractedFile, name: string): string {
  const symbol = file.symbols.find((entry) => entry.name === name);
  if (!symbol?.qualified) throw new Error(`Missing symbol ${name}`);
  return symbol.qualified;
}

function callEdges(file: ExtractedFile, sourceName: string): ExtractedEdge[] {
  const source = symbolQualified(file, sourceName);
  return file.edges.filter((edge) => edge.kind === "calls" && edge.src === source);
}

function callsTo(file: ExtractedFile, sourceName: string, target: string): ExtractedEdge[] {
  return callEdges(file, sourceName).filter((edge) => edge.target === target);
}

afterEach(() => {
  while (roots.length > 0) {
    fs.rmSync(roots.pop()!, { recursive: true, force: true });
  }
});

describe("Tier A call edges in variable initializers", () => {
  it("extracts calls from const, let and var initializers", () => {
    const file = extractFile(
      "src/services/quote.ts",
      [
        'import { computeTotal } from "../core/pricing.js";',
        "export function quoteOrder(order: { items: unknown[]; currency: string }) {",
        "  const total = computeTotal(order.items, order.currency);",
        "  let alternate = computeTotal(order.items);",
        "  var legacy = computeTotal(order.items);",
        "  return { total, alternate, legacy };",
        "}",
      ].join("\n")
    );

    const edges = callEdges(file, "quoteOrder");
    expect(edges.map((edge) => edge.target)).toEqual([
      "computeTotal",
      "computeTotal",
      "computeTotal",
    ]);
    expect(edges.every((edge) => edge.targetFile === "src/core/pricing.js")).toBe(true);
    expect(edges.map((edge) => edge.line)).toEqual([3, 4, 5]);
  });
});

describe("Tier A function alias edges", () => {
  it("resolves a const alias and a chained alias at invocation time", () => {
    const file = extractFile(
      "src/services/cart.ts",
      [
        'import { computeTotal } from "../core/pricing.js";',
        "const sumCart = computeTotal;",
        "const alias = sumCart;",
        "export function cartSummary(cart: { items: unknown[]; currency: string }) {",
        "  const direct = sumCart(cart.items, cart.currency);",
        "  return { direct, chained: alias(direct) };",
        "}",
      ].join("\n")
    );

    const edges = callsTo(file, "cartSummary", "computeTotal");
    expect(edges).toHaveLength(2);
    expect(edges.every((edge) => edge.targetFile === "src/core/pricing.js")).toBe(true);
  });
});

describe("Tier A callback argument edges", () => {
  it("records callbacks passed to map, reduce and a helper", () => {
    const file = extractFile(
      "src/workers/invoice-worker.ts",
      [
        'import { computeTotal } from "../core/pricing.js";',
        "function applyToEach(rows: unknown[], fn: (row: unknown) => unknown) {",
        "  return rows.map((row) => fn(row));",
        "}",
        "export function invoiceTotals(items: unknown[], rows: unknown[]) {",
        "  const mapped = items.map(computeTotal);",
        "  const reduced = rows.reduce(computeTotal, 0);",
        "  return { mapped, reduced, applied: applyToEach(rows, computeTotal) };",
        "}",
      ].join("\n")
    );

    const edges = callsTo(file, "invoiceTotals", "computeTotal");
    expect(edges).toHaveLength(3);
    expect(edges.every((edge) => edge.targetFile === "src/core/pricing.js")).toBe(true);
  });
});

describe("Tier A object literal method edges", () => {
  it("resolves method access, property callbacks and passed objects", () => {
    const file = extractFile(
      "src/api/legacy.ts",
      [
        'import { computeTotal } from "../core/pricing.js";',
        "const operations = { compute: computeTotal };",
        "export function legacySummary(items: unknown[]) {",
        "  return operations.compute(items);",
        "}",
        "export function passHandler(items: unknown[]) {",
        "  return items.map(operations.compute);",
        "}",
        "export function passObject(items: unknown[]) {",
        "  return run(operations);",
        "}",
        "export function passInline(items: unknown[]) {",
        "  return run({ compute: computeTotal });",
        "}",
      ].join("\n")
    );

    for (const caller of [
      "legacySummary",
      "passHandler",
      "passObject",
      "passInline",
    ]) {
      const edges = callsTo(file, caller, "computeTotal");
      expect(edges, caller).toHaveLength(1);
      expect(edges[0].targetFile, caller).toBe("src/core/pricing.js");
    }
  });
});

describe("Tier A destructuring alias edges", () => {
  it("resolves renamed namespace and object destructuring before invocation", () => {
    const file = extractFile(
      "src/plugins/discount.ts",
      [
        'import * as pricing from "../core/pricing.js";',
        "const { computeTotal: runPricing } = pricing;",
        "const handlers = { computeTotal: pricing.computeTotal };",
        "export function discountedSummary(items: unknown[]) {",
        "  return runPricing(items);",
        "}",
        "export function objectDestructured(items: unknown[]) {",
        "  const { computeTotal: fromObject } = handlers;",
        "  return fromObject(items);",
        "}",
      ].join("\n")
    );

    for (const caller of ["discountedSummary", "objectDestructured"]) {
      const edges = callsTo(file, caller, "computeTotal");
      expect(edges, caller).toHaveLength(1);
      expect(edges[0].targetFile, caller).toBe("src/core/pricing.js");
    }
  });
});

describe("Tier A re-export and facade edges", () => {
  it("records renamed re-export bindings and resolves facade wrapper calls", () => {
    const facade = extractFile(
      "src/public/index.ts",
      [
        'export { computeTotal as calculateTotal } from "../core/pricing.js";',
        'import * as pricing from "../core/pricing.js";',
        "export const calculateShipping = (items: unknown[]) =>",
        "  pricing.computeTotal(items);",
      ].join("\n")
    );

    const exported = facade.edges.find(
      (edge) => edge.kind === "exports" && edge.alias === "calculateTotal"
    );
    expect(exported).toMatchObject({
      target: "computeTotal",
      alias: "calculateTotal",
      targetFile: "src/core/pricing.js",
    });
    const wrapperCall = callsTo(facade, "calculateShipping", "computeTotal")[0];
    expect(wrapperCall).toMatchObject({
      targetFile: "src/core/pricing.js",
      kind: "calls",
    });

    const consumer = extractFile(
      "src/reports/monthly.ts",
      [
        'import { calculateTotal } from "../public/index.js";',
        "export function monthlyReport(items: unknown[]) {",
        "  return calculateTotal(items);",
        "}",
      ].join("\n")
    );
    expect(callsTo(consumer, "monthlyReport", "calculateTotal")[0]).toMatchObject({
      targetFile: "src/public/index.js",
      kind: "calls",
    });
  });
});

const JOIN_BENCH_FILES: Record<string, string> = {
  "src/core/pricing.js": [
    'export function computeTotal(items, currency = "USD") {',
    "  const subtotal = items.reduce((sum, item) => sum + item.priceCents * item.qty, 0);",
    "  return {",
    "    amountCents: subtotal,",
    "    currency: String(currency).toUpperCase(),",
    "  };",
    "}",
  ].join("\n"),
  "src/core/shipping.js": [
    'export function estimateShipping(items, zone = "US") {',
    "  const normalized = String(zone).toUpperCase();",
    '  const base = normalized === "US" ? 500 : normalized === "EU" ? 900 : 1500;',
    "  return {",
    "    feeCents: base,",
    "    zone: normalized,",
    "  };",
    "}",
  ].join("\n"),
  "src/services/quote.js": [
    'import { computeTotal } from "../core/pricing.js";',
    'import { estimateShipping } from "../core/shipping.js";',
    "",
    "export function quoteOrder(order) {",
    "  const total = computeTotal(order.items, order.currency);",
    "  const shipping = estimateShipping(order.items, order.zone);",
    "  return { total, shipping };",
    "}",
  ].join("\n"),
  "src/services/cart.js": [
    'import { computeTotal } from "../core/pricing.js";',
    'import { estimateShipping } from "../core/shipping.js";',
    "",
    "const sumCart = computeTotal;",
    "const shipCart = estimateShipping;",
    "",
    "export function cartSummary(cart) {",
    "  return {",
    "    total: sumCart(cart.items, cart.currency),",
    "    shipping: shipCart(cart.items, cart.zone),",
    "  };",
    "}",
  ].join("\n"),
  "src/workflows/checkout.js": [
    'import { computeTotal } from "../core/pricing.js";',
    'import { estimateShipping } from "../core/shipping.js";',
    "",
    "export function checkoutSummary(order) {",
    "  const total = computeTotal(order.items, order.currency);",
    "  const shipping = estimateShipping(order.items, order.zone);",
    "  return { orderId: order.id, ...total, shipping };",
    "}",
  ].join("\n"),
  "src/workers/invoice-worker.js": [
    'import { computeTotal } from "../core/pricing.js";',
    'import { estimateShipping } from "../core/shipping.js";',
    "",
    "function applyToEach(itemsList, arg, fn) {",
    "  return itemsList.map((items) => fn(items, arg));",
    "}",
    "",
    "export function invoiceTotals(itemsList, currency) {",
    "  return applyToEach(itemsList, currency, computeTotal);",
    "}",
    "",
    "export function invoiceShipping(itemsList, zone) {",
    "  return applyToEach(itemsList, zone, estimateShipping);",
    "}",
  ].join("\n"),
  "src/api/legacy.js": [
    'import { computeTotal } from "../core/pricing.js";',
    'import { estimateShipping } from "../core/shipping.js";',
    "",
    "const operations = {",
    "  compute: computeTotal,",
    "  ship: estimateShipping,",
    "};",
    "",
    "export function legacySummary(items, currency, zone) {",
    "  const computeOp = operations.compute;",
    "  const shipOp = operations.ship;",
    "  return {",
    "    total: computeOp(items, currency),",
    "    shipping: shipOp(items, zone),",
    "  };",
    "}",
  ].join("\n"),
  "src/plugins/discount.js": [
    'import * as pricing from "../core/pricing.js";',
    'import * as shipping from "../core/shipping.js";',
    "",
    "const { computeTotal: runPricing } = pricing;",
    "const { estimateShipping: runShipping } = shipping;",
    "",
    "export function discountedSummary(items, currency, zone) {",
    "  return {",
    "    total: runPricing(items, currency),",
    "    shipping: runShipping(items, zone),",
    "  };",
    "}",
  ].join("\n"),
  "src/public/index.js": [
    'import * as pricing from "../core/pricing.js";',
    'import * as shipping from "../core/shipping.js";',
    "",
    "export const calculateTotal = (items, currency) =>",
    "  pricing.computeTotal(items, currency);",
    "",
    "export const calculateShipping = (items, zone) =>",
    "  shipping.estimateShipping(items, zone);",
    "",
    'export { quoteOrder } from "../services/quote.js";',
  ].join("\n"),
  "src/reports/monthly.js": [
    'import { calculateTotal, calculateShipping } from "../public/index.js";',
    "",
    "export function monthlyReport(rows, currency, zone) {",
    "  const items = rows.map((row) => ({ priceCents: row.priceCents, qty: row.qty }));",
    "  return {",
    "    month: rows[0]?.month ?? null,",
    "    total: calculateTotal(items, currency),",
    "    shipping: calculateShipping(items, zone),",
    "  };",
    "}",
  ].join("\n"),
};

const DIRECT_CALLER_FILES = [
  "src/api/legacy.js",
  "src/plugins/discount.js",
  "src/public/index.js",
  "src/services/cart.js",
  "src/services/quote.js",
  "src/workers/invoice-worker.js",
  "src/workflows/checkout.js",
];

const AFFECTED_FILES = [...DIRECT_CALLER_FILES, "src/reports/monthly.js"].sort();

describe("join-bench fixture graph chain", () => {
  it("returns every direct caller and the depth-2 re-export consumer", async () => {
    const root = tempRoot("muninn-join-bench-");
    writeTree(root, JOIN_BENCH_FILES);
    const service = new MemoryService({ dbPath: ":memory:", projectRoot: root });
    try {
      const summary = await indexProject(service, { mode: "full" });
      expect(summary.changedFiles).toBe(10);
      expect(summary.symbols).toBe(13);
      const projectId = service.currentProject.id;

      const orphaned = service.db
        .prepare<[string], { count: number }>(
          `SELECT count(*) AS count FROM code_symbols s
           WHERE s.project_id = ?
             AND NOT EXISTS (
               SELECT 1 FROM code_edges e
               WHERE e.project_id = s.project_id
                 AND e.kind = 'contains'
                 AND e.dst_id = s.id
             )`
        )
        .get(projectId);
      expect(orphaned?.count).toBe(0);

      for (const [symbolName, expectedCaller] of [
        ["computeTotal", "quoteOrder"],
        ["estimateShipping", "quoteOrder"],
      ] as const) {
        const symbol = findSymbol(service.db, projectId, symbolName);
        expect(symbol).not.toBeNull();
        const callers = getEdges(service.db, projectId, symbol!.id, "incoming", {
          kinds: ["calls"],
        });
        expect(callers).toHaveLength(7);
        expect(
          new Set(callers.map((edge) => edge.symbol?.file_path))
        ).toEqual(new Set(DIRECT_CALLER_FILES));
        expect(callers.every((edge) => edge.resolution === "resolved")).toBe(true);
        expect(callers.some((edge) => edge.symbol?.name === expectedCaller)).toBe(true);

        const impact = getImpact(service.db, projectId, symbol!.id, { depth: 2 });
        const affectedFiles = [...new Set(impact.map((entry) => entry.symbol.file_path))].sort();
        expect(affectedFiles).toEqual(AFFECTED_FILES);
        const consumer = impact.find((entry) => entry.symbol.name === "monthlyReport");
        expect(consumer?.depth).toBe(2);
      }
    } finally {
      service.close(true);
    }
  });

  it("propagates renamed and chained re-exports to imported call aliases", async () => {
    const root = tempRoot("muninn-reexport-");
    writeTree(root, {
      "src/core/pricing.js":
        "export function computeTotal(items) { return items.length; }\n",
      "src/public/index.js":
        'export { computeTotal as calculateTotal } from "../core/pricing.js";\n',
      "src/public/chain.js":
        'export { calculateTotal as total } from "./index.js";\n',
      "src/services/quote.js": [
        'import { computeTotal } from "../core/pricing.js";',
        "export function quoteOrder(items) { return computeTotal(items); }",
      ].join("\n"),
      "src/reports/monthly.js": [
        'import { total } from "../public/chain.js";',
        "export function monthlyReport(items) { return total(items); }",
      ].join("\n"),
    });
    const service = new MemoryService({ dbPath: ":memory:", projectRoot: root });
    try {
      await indexProject(service, { mode: "full" });
      const projectId = service.currentProject.id;
      const computeTotal = findSymbol(service.db, projectId, "computeTotal")!;
      const callers = getEdges(service.db, projectId, computeTotal.id, "incoming", {
        kinds: ["calls"],
      });
      expect(
        callers.map((edge) => [edge.symbol?.file_path, edge.symbol?.name]).sort()
      ).toEqual([
        ["src/reports/monthly.js", "monthlyReport"],
        ["src/services/quote.js", "quoteOrder"],
      ]);
      expect(callers.every((edge) => edge.resolution === "resolved")).toBe(true);

      const impact = getImpact(service.db, projectId, computeTotal.id, { depth: 2 });
      expect(impact.map((entry) => entry.symbol.name).sort()).toEqual([
        "monthlyReport",
        "quoteOrder",
      ]);

      const exportsCount = service.db
        .prepare<[string], { count: number }>(
          "SELECT count(*) AS count FROM code_edges WHERE project_id = ? AND kind = 'exports'"
        )
        .get(projectId);
      expect(exportsCount?.count).toBe(2);
    } finally {
      service.close(true);
    }
  });
});
