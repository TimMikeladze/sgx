import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { openGraph, type Graph } from "../db/graph.ts";
import { indexRepo } from "../index/indexer.ts";
import { copyFixture, type TempRepo } from "../../test/helpers/repo.ts";
import { grepPatterns, handleHook } from "../v2/hook.ts";
import { find } from "../v2/find.ts";
import { leadingComment, lexicalSearch } from "./index.ts";
import { fuse, ordered } from "./rank.ts";
import { identifiers, queryTerms, splitIdentifiers } from "./terms.ts";
import { Database } from "bun:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { olderSgxNotice, RESTART_HINT } from "../v2/older.ts";
import { refreshSearch } from "./index.ts";
import { forgetVectorView, normalize, PRUNE_DAYS, refreshVectors, vectorCoverage, vectorSearch, vectorStorePath, type Embedder } from "./vectors.ts";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function indexed(): Promise<{ repo: TempRepo; graph: Graph }> {
  const repo = await copyFixture();
  cleanups.push(repo.cleanup);
  const graph = openGraph(repo.root);
  cleanups.push(async () => graph.close());
  await indexRepo(graph);
  return { repo, graph };
}

/** A stand-in for the ONNX model: a bag of the words it knows, so tests need no download. */
function fakeEmbedder(model = "fake@1"): Embedder & { calls: string[][] } {
  const vocab = ["session", "store", "login", "user", "name", "format", "token", "greet"];
  const calls: string[][] = [];
  return {
    model,
    calls,
    async embed(texts) {
      calls.push(texts);
      return texts.map((t) => normalize(Float32Array.from(vocab, (w) => (t.toLowerCase().includes(w) ? 1 : 0.01))));
    },
  };
}

describe("terms", () => {
  test("a question keeps its content words; a grep pattern loses its regex syntax", () => {
    expect(queryTerms("Where does sgx keep track of which notes an agent has already been given?")).toEqual(["keep", "track", "notes", "agent", "already", "given"]);
    expect(queryTerms("(?i)(max|cap|limit)\\w*note|note\\w*(max|cap|limit)|MAX_\\w+")).toEqual(["max", "cap", "limit", "note"]);
    // Numbers of three digits and more are matched: a two-day constant is `2 * 86_400_000`.
    expect(queryTerms("48h|86_?400")).toEqual(["48h", "400"]);
    expect(splitIdentifiers("touchBrief MAX_TOUCH src/v2/brief.ts")).toBe("touch Brief MAX TOUCH src v2 brief ts");
    expect(identifiers("rename touchBrief to fileBrief, not login")).toEqual(["touchBrief", "fileBrief"]);
  });

  test("fusion rewards a place in both lists over first place in one", () => {
    const score = fuse([
      { ids: [1, 2, 3], weight: 1 },
      { ids: [3, 4], weight: 1 },
    ]);
    expect(ordered(score)[0]).toBe(3);
    // A lighter list can't overturn the order the heavier one gives on its own.
    expect(ordered(fuse([{ ids: [1, 2], weight: 1 }, { ids: [2], weight: 0.3 }]))).toEqual([2, 1]);
    expect(ordered(fuse([{ ids: [1, 2], weight: 1 }, { ids: [3], weight: 0.3 }]))).toEqual([1, 2, 3]);
  });

  test("a file's opening comment is its description, in any of the usual comment styles", () => {
    expect(leadingComment("#!/usr/bin/env bun\n/**\n * Run the build.\n * Twice.\n */\nexport {}")).toBe("Run the build. Twice.");
    expect(leadingComment("// One lock per checkout.\n// Waits.\nimport x")).toBe("One lock per checkout. Waits.");
    expect(leadingComment('"""Service layer."""\nimport os')).toBe("Service layer.");
    expect(leadingComment("import x from 'y';")).toBe("");
  });
});

describe("search index", () => {
  test("rows are rebuilt only for files whose content changed, and a deleted file's rows go", async () => {
    const { repo, graph } = await indexed();
    const rowsOf = (path: string) => graph.stmt<{ id: number }, [string]>("SELECT id FROM search_docs WHERE path = ?").all(path).map((r) => r.id);
    const store = rowsOf("src/auth/store.ts");
    const login = rowsOf("src/auth/login.ts");
    expect(store.length).toBeGreaterThan(1);
    // Keyword search finds the class by the words of its doc comment.
    const hit = lexicalSearch(graph, ["memory", "storage"])[0]!;
    expect(graph.stmt<{ qualname: string }, [number]>("SELECT qualname FROM search_docs WHERE id = ?").get(hit)!.qualname).toBe("SessionStore");

    await repo.write("src/auth/login.ts", `${readFileSync(join(repo.root, "src/auth/login.ts"), "utf8")}\n/** Forget every session. */\nexport function wipeAll(): void {}\n`);
    await Bun.write(join(repo.root, "src/util/format.ts"), "");
    const { unlinkSync } = await import("node:fs");
    unlinkSync(join(repo.root, "src/util/format.ts"));
    await indexRepo(graph);
    expect(rowsOf("src/auth/store.ts")).toEqual(store);
    expect(rowsOf("src/auth/login.ts")).not.toEqual(login);
    expect(rowsOf("src/util/format.ts")).toEqual([]);
    expect(graph.stmt<{ n: number }, []>("SELECT count(*) AS n FROM search_files WHERE path = 'src/util/format.ts'").get()!.n).toBe(0);
    const wipe = lexicalSearch(graph, ["forget", "session"])[0]!;
    expect(graph.stmt<{ qualname: string }, [number]>("SELECT qualname FROM search_docs WHERE id = ?").get(wipe)!.qualname).toBe("wipeAll");
  });

  test("vectors are made once per text: an edit re-embeds the symbols whose text changed, a new model all of them", async () => {
    const { repo, graph } = await indexed();
    const e = fakeEmbedder();
    const first = await refreshVectors(graph, e);
    // One vector per distinct text: two rows with the same text share it.
    const docs = graph.stmt<{ n: number }, []>("SELECT count(DISTINCT vtext_hash) AS n FROM search_docs").get()!.n;
    expect(first.embedded).toBe(docs);
    expect((await refreshVectors(graph, e)).embedded).toBe(0);

    await repo.write("src/auth/store.ts", readFileSync(join(repo.root, "src/auth/store.ts"), "utf8").replace("In-memory session storage.", "Sessions kept in a Map."));
    await indexRepo(graph);
    const second = await refreshVectors(graph, e);
    // The class whose doc changed and the file row; methods whose text is unchanged keep their vectors.
    expect(second.embedded).toBeGreaterThan(0);
    expect(second.embedded).toBeLessThan(4);

    expect((await refreshVectors(graph, fakeEmbedder("fake@2"))).embedded).toBe(docs);
    const [q] = await e.embed(["greet"], "query");
    const top = vectorSearch(graph, q!, 3).map((id) => graph.stmt<{ path: string }, [number]>("SELECT path FROM search_docs WHERE id = ?").get(id)!.path);
    expect(top.some((p) => p.includes("greeter"))).toBe(true);
  });

  test("the vector view, patched after edits, deletes and a revert, matches one built from scratch", async () => {
    const { repo, graph } = await indexed();
    const e = fakeEmbedder();
    await refreshVectors(graph, e);
    const [q] = await e.embed(["session store login"], "query");
    const all = () => vectorSearch(graph, q!, 10_000);
    expect(all().length).toBe(vectorCoverage(graph).docs);
    const compare = () => {
      const patched = all();
      const coverage = vectorCoverage(graph);
      forgetVectorView(graph);
      // Without a view: coverage from the store's index, then a view built from scratch.
      expect(vectorCoverage(graph)).toEqual(coverage);
      const fresh = all();
      expect([...patched].sort((a, b) => a - b)).toEqual([...fresh].sort((a, b) => a - b));
      const ids = new Set(graph.stmt<{ id: number }, []>("SELECT id FROM search_docs").all().map((r) => r.id));
      expect(patched.every((id) => ids.has(id))).toBe(true);
      expect(coverage).toEqual({ vectors: ids.size, docs: ids.size });
    };
    const login = readFileSync(join(repo.root, "src/auth/login.ts"), "utf8");
    await repo.write("src/auth/login.ts", `${login}\n/** Forget every session. */\nexport function wipeAll(): void {}\n`);
    const { unlinkSync } = await import("node:fs");
    unlinkSync(join(repo.root, "src/util/format.ts"));
    await repo.write("src/extra.ts", "/** Token helpers. */\nexport function token(name: string) { return name; }\n");
    await indexRepo(graph);
    await refreshVectors(graph, e);
    compare();
    // Reverted: the old hash again, but new rows (and rowids) under it.
    all();
    await repo.write("src/auth/login.ts", login);
    await indexRepo(graph);
    await refreshVectors(graph, e);
    compare();
  });

  test("rows an older sgx rewrites are patched into the view, stamped by the next pass, and bring the restart hint", async () => {
    const { graph } = await indexed();
    const e = fakeEmbedder();
    await refreshVectors(graph, e);
    const [q] = await e.embed(["session store login"], "query");
    const all = () => vectorSearch(graph, q!, 10_000);
    all();
    expect(olderSgxNotice(graph)).toBe("");
    // What 0.2.0's refreshSearch does for a changed file: new rows, search_files without rev, no search_rev bump.
    const rev = graph.getMeta("search_rev");
    graph.tx(() => {
      const old = graph.stmt<{ key: string; kind: string; qualname: string; line: number; end_line: number; vtext: string; vtext_hash: string }, []>("SELECT key, kind, qualname, line, end_line, vtext, vtext_hash FROM search_docs WHERE path = 'src/auth/login.ts'").all();
      graph.stmt("DELETE FROM search_docs WHERE path = 'src/auth/login.ts'").run();
      for (const d of old) graph.stmt("INSERT INTO search_docs (path, key, kind, qualname, line, end_line, vtext, vtext_hash) VALUES ('src/auth/login.ts', ?, ?, ?, ?, ?, ?, ?)").run(d.key, d.kind, d.qualname, d.line, d.end_line, d.vtext, d.vtext_hash);
      graph.stmt("INSERT OR REPLACE INTO search_files (path, hash) SELECT path, hash FROM search_files WHERE path = 'src/auth/login.ts'").run();
    });
    expect(graph.getMeta("search_rev")).toBe(rev);
    const ids = () => new Set(graph.stmt<{ id: number }, []>("SELECT id FROM search_docs").all().map((r) => r.id));
    expect(all().every((id) => ids().has(id))).toBe(true);
    expect(all().length).toBe(ids().size);
    expect(olderSgxNotice(graph)).toBe(RESTART_HINT);
    // The next pass here stamps them and records the sighting.
    refreshSearch(graph);
    expect(graph.stmt<{ n: number }, []>("SELECT count(*) AS n FROM search_files WHERE rev = 0").get()!.n).toBe(0);
    expect(olderSgxNotice(graph)).toBe(RESTART_HINT);
    expect(olderSgxNotice(graph, Date.now() + 31 * 60_000)).toBe("");
    const patched = all();
    forgetVectorView(graph);
    expect([...patched].sort((a, b) => a - b)).toEqual([...all()].sort((a, b) => a - b));
  });

  test("a linked worktree embeds only the texts it changed, and sees vectors another checkout stores", async () => {
    const repo = await copyFixture();
    cleanups.push(repo.cleanup);
    await repo.commit("initial");
    const wtRoot = join(await mkdtemp(join(tmpdir(), "sgx-wt-")), "wt");
    cleanups.push(() => rm(join(wtRoot, ".."), { recursive: true, force: true }));
    await repo.git("worktree", "add", "-q", "-b", "wt", wtRoot);
    const main = openGraph(repo.root);
    const wt = openGraph(wtRoot);
    cleanups.push(async () => (main.close(), wt.close()));
    expect(wt.dbPath).not.toBe(main.dbPath);
    expect(vectorStorePath(wtRoot)).toBe(vectorStorePath(repo.root));
    await indexRepo(main);
    await indexRepo(wt);
    const e = fakeEmbedder();
    expect((await refreshVectors(main, e)).embedded).toBeGreaterThan(5);
    expect((await refreshVectors(wt, e)).embedded).toBe(0);

    // A file only the worktree has: its rows have no vector, so its matrix is built without them.
    const extra = "/** Greet twice. */\nexport function greetTwice(name: string): string {\n  return name + name;\n}\n";
    await Bun.write(join(wtRoot, "src/extra.ts"), extra);
    await indexRepo(wt);
    const [q] = await e.embed(["greet"], "query");
    const extraIds = () => wt.stmt<{ id: number }, []>("SELECT id FROM search_docs WHERE path = 'src/extra.ts'").all().map((r) => r.id);
    expect(vectorSearch(wt, q!, 1000).filter((id) => extraIds().includes(id))).toEqual([]);
    const epoch = wt.epoch();

    // The main checkout gets the same file and embeds it; the worktree's search has those vectors with no pass of its own.
    await repo.write("src/extra.ts", extra);
    await indexRepo(main);
    expect((await refreshVectors(main, e)).embedded).toBeGreaterThan(0);
    expect(wt.epoch()).toBe(epoch);
    expect(vectorSearch(wt, q!, 1000).filter((id) => extraIds().includes(id)).length).toBe(extraIds().length);
    expect(vectorCoverage(wt)).toEqual({ vectors: vectorCoverage(wt).docs, docs: vectorCoverage(wt).docs });
    expect((await refreshVectors(wt, e)).embedded).toBe(0);
  });

  test("two checkouts embedding at once make each text once", async () => {
    const repo = await copyFixture();
    cleanups.push(repo.cleanup);
    await repo.commit("initial");
    const wtRoot = join(await mkdtemp(join(tmpdir(), "sgx-wt-")), "wt");
    cleanups.push(() => rm(join(wtRoot, ".."), { recursive: true, force: true }));
    await repo.git("worktree", "add", "-q", "-b", "wt", wtRoot);
    const main = openGraph(repo.root);
    const wt = openGraph(wtRoot);
    cleanups.push(async () => (main.close(), wt.close()));
    await Promise.all([indexRepo(main), indexRepo(wt)]);
    const base = fakeEmbedder();
    const slow: Embedder = { model: base.model, embed: async (texts, as) => (await Bun.sleep(20), base.embed(texts, as)) };
    const runs = await Promise.all([refreshVectors(main, slow, { batch: 4 }), refreshVectors(wt, slow, { batch: 4 })]);
    const texts = main.stmt<{ n: number }, []>("SELECT count(DISTINCT vtext_hash) AS n FROM search_docs").get()!.n;
    expect(runs[0]!.embedded + runs[1]!.embedded).toBe(texts);
    expect(base.calls.flat().length).toBe(texts);
  });

  test("vectors an older index kept are moved into the store, and rows no checkout used for 30 days go", async () => {
    const { repo, graph } = await indexed();
    const e = fakeEmbedder();
    // What an index from before the store held: a vector per row in its own search_vectors.
    const rows = graph.stmt<{ key: string; vtext: string; vtext_hash: string }, []>("SELECT key, vtext, vtext_hash FROM search_docs").all();
    const vecs = await e.embed(rows.map((r) => r.vtext), "doc");
    graph.tx(() => rows.forEach((r, i) => graph.stmt("INSERT OR REPLACE INTO search_vectors (key, text_hash, vec) VALUES (?, ?, ?)").run(r.key, r.vtext_hash, new Uint8Array(vecs[i]!.buffer))));
    graph.setMeta("vectors_model", e.model);
    e.calls.length = 0;
    expect((await refreshVectors(graph, e)).embedded).toBe(0);
    expect(e.calls).toEqual([]);
    expect(graph.stmt<{ n: number }, []>("SELECT count(*) AS n FROM search_vectors").get()!.n).toBe(0);

    const store = new Database(vectorStorePath(repo.root));
    cleanups.push(async () => store.close());
    const old = Math.floor(Date.now() / 86_400_000) - PRUNE_DAYS - 1;
    store.run("UPDATE vectors SET seen = ?", [old]);
    store.run("INSERT INTO vectors (model, hash, vec, seen) VALUES ('old@1', 'x', x'00', ?)", [old]);
    graph.setMeta("vectors_seen", "");
    // This checkout still uses its rows, so they are marked before the prune; the old model's row goes.
    expect((await refreshVectors(graph, e)).pruned).toBe(1);
    expect(store.query<{ n: number }, []>("SELECT count(*) AS n FROM vectors WHERE model = 'fake@1'").get()!.n).toBe(graph.stmt<{ n: number }, []>("SELECT count(DISTINCT vtext_hash) AS n FROM search_docs").get()!.n);
  });

  test("find names the symbol, its lines and callers, and puts an exact name first", async () => {
    const { graph } = await indexed();
    const byWords = await find(graph, "where is the session remembered after a user logs in");
    expect(byWords.hits.slice(0, 3).map((h) => h.qualname)).toContain("login");
    const login = byWords.hits.find((h) => h.qualname === "login")!;
    expect(login.excerpt[0]!.text).toContain("export function login");
    expect(login.excerpt.some((e) => e.text.includes("store.set(session)"))).toBe(true);
    const byName = await find(graph, "formatName");
    expect(byName.hits[0]).toMatchObject({ qualname: "formatName", via: expect.arrayContaining(["name"]) });
    expect(byName.hits[0]!.callers).toBeGreaterThan(0);
  });
});

describe("search context in hooks", () => {
  test("the pattern of rg, grep and git grep is read past flags and their values, inside a shell wrapper too", () => {
    expect(grepPatterns("rg -n -g '*.ts' 'seen|delivered' src | head -40")).toEqual(["seen|delivered"]);
    expect(grepPatterns(`/bin/zsh -lc "rg -ni 'already (seen|pushed)' src/v2"`)).toEqual(["already (seen|pushed)"]);
    expect(grepPatterns("git grep -n -e touchBrief -e fileBrief -- src")).toEqual(["touchBrief", "fileBrief"]);
    expect(grepPatterns("grep -rn --include=*.ts -A 3 lockfile .")).toEqual(["lockfile"]);
    expect(grepPatterns("cat src/a.ts && ls")).toEqual([]);
    // Filtering another command's output isn't a code search.
    expect(grepPatterns(`bun test 2>&1 | grep -E "fail|pass" | head`)).toEqual([]);
    expect(grepPatterns(`rg -n 'a|b' src | grep -v test`)).toEqual(["a|b"]);
    expect(grepPatterns(`rg "x\\"|y" src`)).toEqual([`x"|y`]);
  });

  test("a search in guessed words gets sgx's matches once per session; an exact name or another command gets nothing", async () => {
    const { repo, graph } = await indexed();
    const grep = (pattern: string, session = "s1") => handleHook(graph, { hook_event_name: "PreToolUse", session_id: session, cwd: repo.root, tool_name: "Grep", tool_input: { pattern } });
    const out = await grep("memory|storage|sessions kept");
    expect(out!.hookSpecificOutput.additionalContext).toContain("src/auth/store.ts");
    expect(out!.hookSpecificOutput.additionalContext).toContain("SessionStore");
    // The same words again in this session, in another order: nothing new to say.
    expect(await grep("sessions kept|storage|memory")).toBeNull();
    expect(await grep("memory|storage|sessions kept", "s2")).not.toBeNull();
    expect(await grep("formatName")).toBeNull();
    // Words around a name the index has: the agent knows where it's going.
    expect(await grep("\\bformatName\\b|format name")).toBeNull();
    // The hook reads vectors only when some checkout made them; it never creates the store.
    await handleHook(graph, { hook_event_name: "UserPromptSubmit", session_id: "s4", cwd: repo.root, prompt: "where are sessions kept after a login" });
    expect(existsSync(vectorStorePath(repo.root))).toBe(false);
    const shell = await handleHook(graph, { hook_event_name: "PreToolUse", session_id: "s3", cwd: repo.root, tool_name: "Bash", tool_input: { command: "rg -n 'reject users|without a name' src" } });
    expect(shell!.hookSpecificOutput.additionalContext).toContain("validate");
    expect(await handleHook(graph, { hook_event_name: "PreToolUse", session_id: "s3", cwd: repo.root, tool_name: "Bash", tool_input: { command: "bun test" } })).toBeNull();
  });
});
