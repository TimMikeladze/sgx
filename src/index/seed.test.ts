import { $ } from "bun";
import { afterEach, expect, test } from "bun:test";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { graphPath, openGraph, type Graph } from "../db/graph.ts";
import { copyFixture, type TempRepo } from "../../test/helpers/repo.ts";
import { indexRepo } from "./indexer.ts";
import { needsFullPass, seedIndex } from "./seed.ts";
import { Database } from "bun:sqlite";
import { normalize, refreshVectors, vectorStorePath, type Embedder } from "../search/vectors.ts";
import { linkCommits } from "../v2/commit-links.ts";

const cleanups: (() => Promise<unknown> | unknown)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function withWorktree(): Promise<{ repo: TempRepo; main: Graph; wtRoot: string }> {
  const repo = await copyFixture();
  cleanups.push(repo.cleanup);
  await repo.commit("initial");
  const wtRoot = join(await mkdtemp(join(tmpdir(), "sgx-wt-")), "wt");
  cleanups.push(() => rm(join(wtRoot, ".."), { recursive: true, force: true }));
  await repo.git("worktree", "add", "-q", "-b", "wt", wtRoot);
  const main = openGraph(repo.root);
  cleanups.push(() => main.close());
  await indexRepo(main);
  await linkCommits(main);
  return { repo, main, wtRoot };
}

test("a new worktree's index starts from a sibling's, without its per-checkout rows, and parses only what differs", async () => {
  const { main, wtRoot } = await withWorktree();
  main.db.run("INSERT INTO ledger (session, handle, body_hash, epoch) VALUES ('s1', 'x', 'h', 1)");
  // A file only this worktree has: the copy doesn't know it until the first full pass.
  await Bun.write(join(wtRoot, "src/only-here.ts"), "export function onlyHere(): number {\n  return 1;\n}\n");
  const wt = openGraph(wtRoot, { seed: seedIndex });
  cleanups.push(() => wt.close());
  expect(wt.getMeta("seeded_from")).toBe(realpathSync(main.dbPath));
  expect(needsFullPass(wt)).toBe(true);
  expect(wt.stmt<{ n: number }, []>("SELECT count(*) AS n FROM branches").get()!.n).toBe(0);
  expect(wt.stmt<{ n: number }, []>("SELECT count(*) AS n FROM files").get()!.n).toBeGreaterThan(5);
  expect(wt.stmt<{ n: number }, []>("SELECT count(*) AS n FROM ledger").get()!.n).toBe(0);
  expect(wt.getMeta("lookup_incarnation")).not.toBe(main.getMeta("lookup_incarnation"));

  await indexRepo(wt, { files: ["src/only-here.ts"] });
  expect(needsFullPass(wt)).toBe(true);
  // The first full pass: what differs from the sibling is not a change made here, so no feed rows.
  await indexRepo(wt);
  expect(needsFullPass(wt)).toBe(false);
  wt.setMeta("search_version", "old");
  expect(needsFullPass(wt)).toBe(true);
  await indexRepo(wt);
  expect(needsFullPass(wt)).toBe(false);
  expect(wt.stmt<{ n: number }, []>("SELECT count(*) AS n FROM changes").get()!.n).toBe(0);
  expect(wt.stmt<{ is_head: number }, [string]>("SELECT is_head FROM branches WHERE name = ?").get("wt")?.is_head).toBe(1);
  await Bun.write(join(wtRoot, "src/util/format.ts"), `${readFileSync(join(wtRoot, "src/util/format.ts"), "utf8")}\nexport const extra = 1;\n`);
  expect((await indexRepo(wt)).parsed).toBe(1);
  expect(wt.stmt<{ n: number }, []>("SELECT count(*) AS n FROM changes").get()!.n).toBeGreaterThan(0);
  // Rows the copy keeps (commits linked to symbols) take the worktree's own commits without a key clash.
  await $`git -C ${wtRoot} -c commit.gpgsign=false -c user.name=t -c user.email=t@example.com commit -qam wt`;
  await indexRepo(wt);
  expect(await linkCommits(wt)).toBe(1);
  // An index that exists is never replaced.
  expect(seedIndex(wtRoot, wt.dbPath)).toBeNull();
});

test("an index from a newer sgx, or one never indexed, is not a source", async () => {
  const { main, wtRoot } = await withWorktree();
  main.db.run("INSERT INTO migrations (id, name, applied_ts) VALUES (9999, 'from-the-future', 0)");
  expect(seedIndex(wtRoot, graphPath(wtRoot))).toBeNull();
  main.db.run("DELETE FROM migrations WHERE id = 9999");
  main.setMeta("epoch", "0");
  expect(seedIndex(wtRoot, graphPath(wtRoot))).toBeNull();
  expect(existsSync(graphPath(wtRoot))).toBe(false);
});

test("vectors an older sibling index kept in its own table reach the store, so the copy embeds none", async () => {
  const { repo, main, wtRoot } = await withWorktree();
  const fake: Embedder = { model: "fake@1", embed: async (texts) => texts.map((t) => normalize(Float32Array.from([t.length % 7, 1, 2]))) };
  const rows = main.stmt<{ key: string; vtext: string; vtext_hash: string }, []>("SELECT key, vtext, vtext_hash FROM search_docs").all();
  const vecs = await fake.embed(rows.map((r) => r.vtext), "doc");
  main.tx(() => rows.forEach((r, i) => main.stmt("INSERT OR REPLACE INTO search_vectors (key, text_hash, vec) VALUES (?, ?, ?)").run(r.key, r.vtext_hash, new Uint8Array(vecs[i]!.buffer))));
  main.setMeta("vectors_model", fake.model);
  expect(existsSync(vectorStorePath(repo.root))).toBe(false);
  const wt = openGraph(wtRoot, { seed: seedIndex });
  cleanups.push(() => wt.close());
  await indexRepo(wt);
  expect((await refreshVectors(wt, fake)).embedded).toBe(0);
  // The sibling's own table is left as it was.
  expect(main.stmt<{ n: number }, []>("SELECT count(*) AS n FROM search_vectors").get()!.n).toBe(rows.length);
});

const CLI = join(import.meta.dir, "..", "cli.ts");
const runHook = (cwd: string) =>
  Bun.spawn(["bun", CLI, "hook"], { cwd, stdin: new TextEncoder().encode(JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "s", cwd, prompt: "where is the session stored after login" })), stdout: "pipe", stderr: "pipe", env: { ...process.env, SGX_VECTORS: "0" } }).exited;

test("the hook in a checkout with no index creates none itself, and starts a seeded index in the background", async () => {
  const { wtRoot } = await withWorktree();
  expect(await runHook(wtRoot)).toBe(0);
  for (let i = 0; i < 100 && !existsSync(graphPath(wtRoot)); i++) await Bun.sleep(100);
  for (let i = 0; i < 100; i++) {
    const g = new Database(graphPath(wtRoot), { readonly: true });
    try {
      // The background writer can still be switching the new database into WAL mode.
      g.run("PRAGMA busy_timeout = 2000");
      const ready = g.query("SELECT 1 FROM meta WHERE key = 'seeded_from' AND NOT EXISTS (SELECT 1 FROM meta WHERE key = 'seed_pending')").get();
      if (ready) return;
    } finally {
      g.close();
    }
    await Bun.sleep(100);
  }
  throw new Error("no seeded, fully indexed graph.db appeared");
}, 30_000);

test("with no sibling index the hook starts nothing", async () => {
  const repo = await copyFixture();
  cleanups.push(repo.cleanup);
  await repo.commit("initial");
  expect(await runHook(repo.root)).toBe(0);
  await Bun.sleep(1500);
  expect(existsSync(graphPath(repo.root))).toBe(false);
}, 30_000);
