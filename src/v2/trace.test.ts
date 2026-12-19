import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { makeTempRepo } from "../../test/helpers/repo.ts";
import { openGraph, type Graph } from "../db/graph.ts";
import { indexRepo } from "../index/indexer.ts";
import { renderTrace, trace } from "./trace.ts";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function fixture(): Promise<Graph> {
  const repo = await makeTempRepo();
  cleanups.push(repo.cleanup);
  await repo.write("app/api/orders/route.ts", `import { submit } from "../../../orders";
export function POST() {
  submit();
}`);
  await repo.write("orders.ts", `export function submit() {
  enqueue("store_order", {});
}
export function save() {
  db.insert(orders);
  events.emit("saved");
}
export function notify() { return true; }
export function report(row: Order) { return row.orderDate; }
export interface Order { orderDate: string }
export function list() { return db.select().from(orders); }
events.on("saved", notify);
export function patch(row: Order) { row.orderDate = "2026-01-01"; }`);
  await repo.write("jobs.ts", `import { save } from "./orders";
export const handlers = {
  store_order: async (job) => {
    save();
  },
  unrelated: async (job) => {
    nope();
  }
};`);
  await repo.write("main.ts", `import { submit } from "./orders";
submit();`);
  await repo.write("other.ts", `export function submit() { return false; }
export function a() { b(); }
export function b() { a(); }`);
  const graph = openGraph(repo.root);
  cleanups.push(async () => graph.close());
  await indexRepo(graph, { skipGit: true });
  return graph;
}

describe("trace", () => {
  test("follows route, job, event and table links with evidence separate from resolved calls", async () => {
    const graph = await fixture();
    const result = await trace(graph, "What happens when someone submits orders?");
    expect(result.match).toBe("search");
    expect(result.targets[0]?.qualname).toBe("POST /api/orders");
    expect(result.steps.find((s) => s.to.qualname === "submit")).toMatchObject({
      inferred: false, confidence: 1, path: "app/api/orders/route.ts", line: 3, kind: "calls",
    });
    expect(result.steps.find((s) => s.to.qualname === "save")).toMatchObject({
      inferred: true, path: "jobs.ts", line: 3, from: { qualname: "store_order" },
    });
    expect(result.steps.some((s) => s.from.qualname === "saved" && s.to.qualname === "notify")).toBe(true);
    expect(result.steps.some((s) => s.from.qualname === "orders" && s.to.qualname === "list")).toBe(true);
    expect(renderTrace(result)).toContain("[inferred");
    expect(renderTrace(result)).toContain("[resolved");
  });

  test("impact includes module callers and respects a qualified name, depth and cycles", async () => {
    const graph = await fixture();
    const result = await trace(graph, "orders.ts#submit", { reverse: true, depth: 1 });
    expect(result.targets).toHaveLength(1);
    expect(result.steps.find((s) => s.path === "main.ts")).toMatchObject({ line: 2, from: { kind: "module" }, kind: "calls" });
    expect(result.steps.every((s) => s.depth === 1)).toBe(true);
    expect((await trace(graph, "main.ts")).steps[0]?.to.qualname).toBe("submit");
    expect((await trace(graph, "other.ts#a", { depth: 500 })).steps).toHaveLength(1);
    expect((await trace(graph, "orders.ts#missing")).targets).toHaveLength(0);
  });

  test("finds field uses even without a field symbol", async () => {
    const graph = await fixture();
    const result = await trace(graph, "What breaks if we remove orderDate?", { reverse: true });
    expect(result.match).toBe("field");
    expect(result.steps.find((s) => s.from.qualname === "report")).toMatchObject({ inferred: true, kind: "reads", line: 9 });
    expect(result.steps.find((s) => s.from.qualname === "patch")?.kind).toBe("sets");
    expect((await trace(graph, "orderDate")).steps.some((s) => s.to.qualname === "report")).toBe(true);
  });

  test("does not infer from source that changed since indexing", async () => {
    const graph = await fixture();
    await Bun.write(join(graph.root, "orders.ts"), 'export function submit() { enqueue("different", {}); }');
    const result = await trace(graph, "orders.ts#submit");
    expect(result.truncated).toBe(true);
    expect(result.steps.some((s) => s.kind === "enqueues")).toBe(false);
  });
});
