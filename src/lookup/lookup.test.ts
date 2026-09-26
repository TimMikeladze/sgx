import { expect, test } from "bun:test";
import { makeTempRepo } from "../../test/helpers/repo.ts";
import { McpSession } from "../mcp/session.ts";
import { lookupCandidates } from "./candidates.ts";
import { lookupMaterialize } from "./materialize.ts";

async function fixture(fn: (r: Awaited<ReturnType<typeof makeTempRepo>>, s: McpSession) => Promise<void>) {
  const r = await makeTempRepo(); const s = new McpSession(r.root);
  try { await r.write("retry.ts", "export function escalateAfterFailures() { return 7; }\nexport function retry() { return escalateAfterFailures(); }\n"); await fn(r, s); }
  finally { await s.close(); await r.cleanup(); }
}
const request = (query: string, kind: "symbol" | "concept" = "symbol") => ({ query, kind, limit: 16, budget: 6000, expand: false });

test("repeat materialization returns the full primary source", () => fixture(async (_r, s) => {
  const found = await lookupCandidates(s, request("retry.ts#escalateAfterFailures"));
  expect(found.status).toBe("ok");
  const req = { expected: found.snapshot, handle: found.candidates[0]!.handle, budget: 4000 };
  const a = await lookupMaterialize(s, req); const b = await lookupMaterialize(s, req);
  expect(a.primary!.code).toContain("return 7");
  expect(b.primary!.code).toBe(a.primary!.code);
  expect(a.tokens).toBeLessThanOrEqual(4000);
  expect(a.related.some(x => x.handle === a.primary!.handle)).toBe(false);
}));
test("concepts retrieve grounded candidates, missing concepts do not get global popularity", () => fixture(async (_r, s) => {
  const found = await lookupCandidates(s, request("escalate after failures", "concept"));
  expect(found.candidates.some(x => x.qualname === "escalateAfterFailures")).toBe(true);
  expect((await lookupCandidates(s, request("quantum teleportation engine", "concept"))).status).toBe("not-found");
}));
test("malformed requests are rejected as invalid, not crashed on", () => fixture(async (_r, s) => {
  for (const bad of [{ ...request("retry"), query: 7 }, { ...request("retry"), query: null, limit: 0 }, { ...request("retry"), kind: "file" }])
    await expect(lookupCandidates(s, bad as never)).rejects.toThrow("lookup-candidates: invalid request");
}));
test("ambiguous symbols, exclusions and malformed references remain unresolved", () => fixture(async (r, s) => {
  await r.write("other.ts", "export function retry() { return 1; }\n");
  await r.write("private.ts", "export const secret = 'private';\n");
  await r.write("sgx.json", JSON.stringify({ exclude: ["private.ts"] }));
  expect((await lookupCandidates(s, request("retry"))).status).toBe("ambiguous");
  for (const query of ["private.ts#secret", "../retry.ts#retry", "@missing"]) {
    const out = await lookupCandidates(s, request(query));
    expect(out.status).toBe("not-found"); expect(out.context).toBe("");
  }
}));
test("edit and deletion reject materialization at the old snapshot", () => fixture(async (r, s) => {
  const found = await lookupCandidates(s, request("retry.ts#retry"));
  await r.write("retry.ts", "export function other() { return 3; }\n");
  const out = await lookupMaterialize(s, { expected: found.snapshot, handle: found.candidates[0]!.handle, budget: 4000 });
  expect(out.status).toBe("stale"); expect(out.primary).toBeNull(); expect(out.context).toBe("");
}));
test("one-token outputs preserve identity and mark omitted source", () => fixture(async (_r, s) => {
  const f = await lookupCandidates(s, request("retry.ts#retry"));
  const out = await lookupMaterialize(s, { expected: f.snapshot, handle: f.candidates[0]!.handle, budget: 1 });
  expect(out.primary!.qualname).toBe("retry"); expect(out.tokens).toBeLessThanOrEqual(1); expect(out.truncated).toBe(true);
  await expect(lookupMaterialize(s, { expected: f.snapshot, handle: f.candidates[0]!.handle, budget: 0 })).rejects.toThrow();
}));
test("evidence including very large docs stays within the candidate budget", () => fixture(async (r, s) => {
  await r.write("giant.ts", `/** ${"retry ".repeat(20000)} */\nexport function retryGiant() { return 1; }\n`);
  const out = await lookupCandidates(s, { ...request("retry", "concept"), budget: 80 });
  expect(Math.ceil(JSON.stringify(out.candidates).length / 4)).toBeLessThanOrEqual(80);
}));
test("provenance probes and structural coverage are explicit", () => fixture(async (r, s) => {
  await r.write("loop.rkt", "#lang racket/base\n(define (tick x) (+ x 1))\n");
  const probe = await lookupCandidates(s, { query: "", kind: "concept", limit: 0, budget: 1, expand: false });
  expect(probe.status).toBe("ok"); expect(probe.candidates).toEqual([]);
  const code = await lookupCandidates(s, request("loop.rkt#tick"));
  expect(code.coverage).toContainEqual({ path: "loop.rkt", parser: "structural", status: "ok" });
}));
