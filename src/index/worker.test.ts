import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openGraph, type Graph } from "../db/graph.ts";
import { copyFixture, type TempRepo } from "../../test/helpers/repo.ts";
import { indexRepo } from "./indexer.ts";
import { remoteFor } from "./remote.ts";
import { normalize, refreshVectors, type Embedder } from "../search/vectors.ts";
import { startIndexWorker } from "./worker-host.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function fixture(): Promise<{ repo: TempRepo; graph: Graph }> {
  const repo = await copyFixture();
  const graph = openGraph(repo.root);
  cleanups.push(async () => {
    graph.close();
    await repo.cleanup();
  });
  return { repo, graph };
}

const lock = (root: string) => join(root, ".sgx", "index.lock");

test("index passes run on the worker and the main connection reads what they commit", async () => {
  const { repo, graph } = await fixture();
  const worker = startIndexWorker(graph);
  cleanups.push(() => worker.stop());
  const r = await indexRepo(graph);
  expect(worker.alive).toBe(true);
  expect(r.changed).toBe(true);
  expect(graph.epoch()).toBe(r.epoch);
  expect(graph.stmt<{ n: number }, []>("SELECT count(*) AS n FROM symbols WHERE kind != 'module'").get()!.n).toBe(r.symbols);

  // A busy index keeps its error code across the thread.
  mkdirSync(join(repo.root, ".sgx"), { recursive: true });
  writeFileSync(lock(repo.root), String(process.ppid));
  // Not `expect(...).rejects`: it waits without running the event loop, and the reply is a worker message.
  const busy = await indexRepo(graph, { lockWaitMs: 0 }).then(() => null, (e: { code?: string }) => e.code);
  expect(busy).toBe("SGX_INDEX_BUSY");
  rmSync(lock(repo.root));

  await worker.stop();
  expect(remoteFor(graph)).toBeUndefined();
  expect((await indexRepo(graph)).changed).toBe(false);
}, 30_000);

test("embedding doesn't wait for a pass the worker is running", async () => {
  const { repo, graph } = await fixture();
  await indexRepo(graph);
  const worker = startIndexWorker(graph);
  cleanups.push(() => worker.stop());
  // The worker's next pass waits on a lock another process holds.
  writeFileSync(lock(repo.root), String(process.ppid));
  await repo.write("src/extra.ts", "export function extra() { return 1; }\n");
  const pass = indexRepo(graph);
  await Bun.sleep(100);
  const fake: Embedder = { model: "fake@1", embed: async (texts) => texts.map(() => normalize(Float32Array.from([1, 0.5, 0.25]))) };
  const t0 = performance.now();
  const r = await refreshVectors(graph, fake);
  expect(r.embedded).toBeGreaterThan(0);
  expect(performance.now() - t0).toBeLessThan(2000);
  rmSync(lock(repo.root));
  expect((await pass).changed).toBe(true);
}, 30_000);

test("a worker that fails to load is dropped and passes run inline", async () => {
  const { graph } = await fixture();
  const worker = startIndexWorker(graph, join(import.meta.dir, "../../test/helpers/crash-on-load-worker.ts"));
  const r = await indexRepo(graph);
  expect(r.changed).toBe(true);
  expect(worker.alive).toBe(false);
  expect(remoteFor(graph)).toBeUndefined();
}, 30_000);

test("a worker stopped mid-pass leaves no lock behind, and the main connection can write", async () => {
  const { repo, graph } = await fixture();
  for (let i = 0; i < 400; i++) {
    await repo.write(`gen/m${i}.ts`, Array.from({ length: 20 }, (_, j) => `export function f${i}_${j}(x: number) { return g${(i + 1) % 400}_${j}(x) + ${j}; }`).join("\n"));
  }
  const worker = startIndexWorker(graph);
  const pass = indexRepo(graph);
  for (let i = 0; i < 500 && !existsSync(lock(repo.root)); i++) await Bun.sleep(5);
  expect(existsSync(lock(repo.root))).toBe(true);
  await worker.stop(0);
  await pass;
  expect(existsSync(lock(repo.root))).toBe(false);
  const t0 = performance.now();
  graph.tx(() => graph.setMeta("after_stop", "1"));
  expect(performance.now() - t0).toBeLessThan(1000);
  expect((await indexRepo(graph)).files).toBeGreaterThan(400);
}, 60_000);
