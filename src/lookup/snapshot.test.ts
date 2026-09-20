import { expect, test } from "bun:test";
import { renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeTempRepo } from "../../test/helpers/repo.ts";
import { McpSession } from "../mcp/session.ts";
import { indexRepo } from "../index/indexer.ts";

async function fixture(fn: (repo: Awaited<ReturnType<typeof makeTempRepo>>, session: McpSession) => Promise<void>) {
  const repo = await makeTempRepo();
  const session = new McpSession(repo.root);
  try { await repo.write("retry.ts", "export function retry() { return 1; }\n"); await fn(repo, session); }
  finally { await session.close(); await repo.cleanup(); }
}

test("an immediate edit is refreshed before source is returned", () => fixture(async (repo, session) => {
  const before = await session.withLookupSnapshot((_g, s) => s);
  await repo.write("retry.ts", "export function retry() { return 2; }\n");
  const after = await session.withLookupSnapshot((_g, s, sources) => ({ snapshot: s, text: sources.get("retry.ts")!.text }));
  expect(after.snapshot.epoch).toBeGreaterThan(before.epoch);
  expect(after.text).toContain("return 2");
}));

for (const source of ["export function café() { return '🌊'; }\n", "\uFEFFexport function retry() { return 'ok'; }\n"]) {
  test(`checked source preserves ${JSON.stringify(source)}`, () => fixture(async (repo, session) => {
    await repo.write("retry.ts", source);
    expect(await session.withLookupSnapshot((_g, _s, files) => files.get("retry.ts")!.text)).toBe(source);
  }));
}

test("an edit after indexing cannot be rendered under old provenance", () => fixture(async (repo, session) => {
  await expect(session.withLookupSnapshot((_g, _s, files) => {
    writeFileSync(join(repo.root, "retry.ts"), "export function retry() { return 9; }\n");
    return files.get("retry.ts");
  })).rejects.toThrow("lookup-source-stale");
  expect(await session.withLookupSnapshot((_g, _s, files) => files.get("retry.ts")!.text)).toContain("return 9");
}));

test("a forced rebuild rotates the generation even with unchanged code", () => fixture(async (_repo, session) => {
  const first = await session.withLookupSnapshot((_g, s) => s);
  const { graph, watcher } = await session.ready();
  await watcher.stop();
  await indexRepo(graph, { force: true });
  const second = await session.withLookupSnapshot((_g, s) => s);
  expect(second.generation).not.toBe(first.generation);
}));

test("replaced graph files cannot validate the old generation", () => fixture(async (repo, session) => {
  const first = await session.withLookupSnapshot((_g, s) => s);
  renameSync(join(repo.root, ".sgx/graph.db"), join(repo.root, ".sgx/old.db"));
  const next = await session.withLookupSnapshot((_g, s, files) => ({ s, text: files.get("retry.ts")!.text }));
  expect(next.s.generation).not.toBe(first.generation);
  expect(next.text).toContain("return 1");
}));

test("parse coverage records partial code and source reads reject escapes", () => fixture(async (repo, session) => {
  await repo.write("broken.ts", "export function broken( {\n");
  const other = await makeTempRepo();
  try {
    await other.write("outside.ts", "export const secret = 42;\n");
    symlinkSync(join(other.root, "outside.ts"), join(repo.root, "escape.ts"));
    const status = await session.withLookupSnapshot((g) => g.stmt<{ parse_status: string }, []>("SELECT parse_status FROM files WHERE path = 'broken.ts'").get()?.parse_status);
    expect(status).toBe("partial");
    await expect(session.withLookupSnapshot((_g, _s, files) => files.get("escape.ts"))).rejects.toThrow();
    await expect(session.withLookupSnapshot((_g, _s, files) => files.get("../outside.ts"))).rejects.toThrow();
  } finally { await other.cleanup(); }
}));

test("lookup hashes primary and alternative files even when size and mtime are unchanged", () => fixture(async (repo, session) => {
  const { utimesSync } = await import("node:fs");
  const { lookupCandidates } = await import("./candidates.ts");
  const { lookupMaterialize } = await import("./materialize.ts");
  const stamp = 1700000000;
  await repo.write("other.ts", "export function other() { return 2; }\n");
  for (const path of ["retry.ts", "other.ts"]) utimesSync(join(repo.root, path), stamp, stamp);
  const request = { query: "retry", kind: "symbol" as const, limit: 16, budget: 6000, expand: false };
  const before = await lookupCandidates(session, request);
  await repo.write("other.ts", "export function retry() { return 2; }\n");
  utimesSync(join(repo.root, "other.ts"), stamp, stamp);
  const alternative = await lookupCandidates(session, request);
  expect(alternative.status).toBe("ambiguous");
  expect(alternative.snapshot.epoch).toBeGreaterThan(before.snapshot.epoch);
  expect(alternative.snapshot.generation).toBe(before.snapshot.generation);
  expect((await lookupMaterialize(session, { expected: before.snapshot, handle: before.candidates[0]!.handle, budget: 4000 })).status).toBe("stale");
  await repo.write("retry.ts", "export function retry() { return 9; }\n");
  utimesSync(join(repo.root, "retry.ts"), stamp, stamp);
  const changed = await lookupCandidates(session, { ...request, query: "retry.ts#retry" });
  expect(changed.candidates[0]!.code).toContain("return 9");
  const stable = await lookupCandidates(session, request);
  expect(stable.snapshot).toEqual(changed.snapshot);
}));
