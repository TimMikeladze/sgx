import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import { openGraph, type Graph } from "../db/graph.ts";
import { indexRepo } from "../index/indexer.ts";
import { copyFixture, fixtureWithHistory, type TempRepo } from "../../test/helpers/repo.ts";
import { ChangeCursor, changesSince, renderChanges, type ChangeEvent } from "./feed.ts";
import { startWatcher } from "./watcher.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function open(repo?: TempRepo): Promise<{ repo: TempRepo; graph: Graph }> {
  const r = repo ?? (await fixtureWithHistory());
  const graph = openGraph(r.root);
  cleanups.push(async () => {
    graph.close();
    await r.cleanup();
  });
  await indexRepo(graph);
  return { repo: r, graph };
}

async function edit(repo: TempRepo, path: string, from: string, to: string): Promise<void> {
  const file = join(repo.root, path);
  const text = await Bun.file(file).text();
  expect(text).toContain(from);
  await Bun.write(file, text.replace(from, to));
}

function nextEvent(feed: { subscribe(fn: (e: ChangeEvent) => void): () => void }, ms = 8000): Promise<ChangeEvent> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      off();
      reject(new Error("no epoch event within timeout"));
    }, ms);
    const off = feed.subscribe((e) => {
      clearTimeout(timer);
      off();
      resolve(e);
    });
  });
}

test("an edit under watch bumps the epoch and the feed names the edited symbol", async () => {
  const { repo, graph } = await open();
  const before = graph.epoch();
  const watcher = startWatcher(graph);
  cleanups.push(() => watcher.stop());
  const seen = nextEvent(watcher.feed);
  await edit(repo, "src/auth/login.ts", "export function validate(user: User): boolean {", "export function validate(user: User, strict = false): boolean {");
  const event = await seen;
  expect(event.epoch).toBe(before + 1);
  expect(graph.epoch()).toBe(before + 1);
  expect(event.changed).toBe(1);
  const sig = event.changes.find((c) => c.kind === "signature");
  expect(sig?.qualname).toBe("validate");
  expect(sig?.path).toBe("src/auth/login.ts");
  expect(sig?.detail).toContain("strict");
  const rows = changesSince(graph, before);
  expect(rows.map((r) => r.qualname)).toContain("validate");
  expect(renderChanges(rows, before, graph.epoch())).toMatch(/^M sig\s+@\S+ .*strict.*  src\/auth\/login\.ts:\d+$/m);
  await watcher.idle();
});

test("a commit made while watching reaches the graph's history", async () => {
  const repo = await fixtureWithHistory();
  cleanups.push(() => repo.cleanup());
  const graph = openGraph(repo.root);
  cleanups.push(() => graph.close());
  await indexRepo(graph);
  const watcher = startWatcher(graph, { headPollMs: 50 });
  cleanups.push(() => watcher.stop());
  await repo.commit("an empty commit made under watch");
  const seen = graph.stmt<{ n: number }, []>("SELECT count(*) AS n FROM commits WHERE subject = 'an empty commit made under watch'");
  for (let i = 0; i < 100 && seen.get()!.n === 0; i++) await new Promise((r) => setTimeout(r, 30));
  await watcher.idle();
  expect(seen.get()!.n).toBe(1);
});

test("one debounced batch of edits is one epoch; a new and a deleted file are picked up; ignored files are not", async () => {
  const { repo, graph } = await open();
  const before = graph.epoch();
  const watcher = startWatcher(graph, { debounceMs: 60 });
  cleanups.push(() => watcher.stop());
  const seen = nextEvent(watcher.feed);
  await repo.write("node_modules/x/index.ts", "export const ignored = 1;\n");
  await edit(repo, "src/util/format.ts", "// note", "// note changed");
  await repo.write("src/util/extra.ts", "export function extraThing(): number {\n  return 1;\n}\n");
  await Bun.file(join(repo.root, "src/core/a.ts")).delete();
  const event = await seen;
  await watcher.idle();
  expect(graph.epoch()).toBe(event.epoch);
  expect(event.epoch).toBe(before + 1);
  expect(event.changes.some((c) => c.kind === "added" && c.detail.includes("extraThing"))).toBe(true);
  expect(event.changes.some((c) => c.kind === "removed" && c.path === "src/core/a.ts")).toBe(true);
  expect(graph.stmt<{ n: number }, []>("SELECT count(*) AS n FROM files WHERE path LIKE 'node_modules/%'").get()!.n).toBe(0);
});

test("the cursor returns only what is new since its last poll", async () => {
  const { repo, graph } = await open();
  const cursor = new ChangeCursor(graph);
  expect(cursor.poll().rows).toEqual([]);
  await edit(repo, "src/auth/login.ts", "return user.id > 0;", "return user.id > 1;");
  await indexRepo(graph);
  const first = cursor.poll();
  expect(first.rows.map((r) => r.qualname)).toEqual(["validate"]);
  expect(first.text).toContain("M body");
  expect(cursor.poll().rows).toEqual([]);
});

test("the cursor reports changes omitted from a burst over its limit", async () => {
  const { repo, graph } = await open();
  const cursor = new ChangeCursor(graph);
  await edit(repo, "src/auth/login.ts", "return user.id > 0;", "return user.id > 1;");
  await indexRepo(graph);
  const polled = cursor.poll(0);
  expect(polled.rows).toEqual([]);
  expect(polled.omitted).toBeGreaterThan(0);
  expect(polled.text).toContain("omitted");
});

test("a repo without git history still watches", async () => {
  const repo = await copyFixture();
  const { graph } = await open(repo);
  const watcher = startWatcher(graph);
  cleanups.push(() => watcher.stop());
  const seen = nextEvent(watcher.feed);
  await repo.write("src/util/format2.ts", "export const two = 2;\n");
  const e = await seen;
  expect(e.changes.some((c) => c.kind === "added")).toBe(true);
});

test("watch retains an edit across more than three transient batch failures", async () => {
  const { ParsePool, parseFiles } = await import("../parse/pool.ts");
  const { repo, graph } = await open();
  const pool = new ParsePool(0);
  let attempts = 0;
  pool.parse = async (requests) => {
    if (++attempts <= 3) throw new Error("transient parser failure");
    return parseFiles(requests);
  };
  const errors: unknown[] = [];
  const watcher = startWatcher(graph, { pool, debounceMs: 5, onError: (e) => errors.push(e) });
  cleanups.push(async () => { await watcher.stop(); pool.close(); });
  const event = nextEvent(watcher.feed);
  await edit(repo, "src/auth/login.ts", '"invalid user"', '"retry recovered"');
  expect((await event).epoch).toBeGreaterThan(1);
  expect(errors).toHaveLength(3);
  expect(attempts).toBe(4);
});


test("periodic reconciliation repairs a change made before the watcher started", async () => {
  const { repo, graph } = await open(await copyFixture());
  let reconciled = false;
  await repo.write("src/missed.ts", "export const missed = true;");
  const watcher = startWatcher(graph, { debounceMs: 5, reconcileMs: 100, headPollMs: 60_000, onReconciled: () => { reconciled = true; } });
  try {
    for (let i = 0; i < 100 && !reconciled; i++) await Bun.sleep(30);
    expect(reconciled).toBe(true);
    expect(graph.stmt("SELECT 1 FROM files WHERE path='src/missed.ts'").get()).toBeTruthy();
  } finally {
    await watcher.stop();
  }
});
