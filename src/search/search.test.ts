import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { openGraph, type Graph } from "../db/graph.ts";
import { indexRepo } from "../index/indexer.ts";
import { copyFixture, type TempRepo } from "../../test/helpers/repo.ts";
import { grepPatterns, handleHook } from "../v2/hook.ts";
import { find } from "../v2/find.ts";
import { leadingComment, lexicalSearch } from "./index.ts";
import { fuse, ordered } from "./rank.ts";
import { identifiers, queryTerms, splitIdentifiers } from "./terms.ts";
import { normalize, refreshVectors, vectorSearch, type Embedder } from "./vectors.ts";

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
    const docs = graph.stmt<{ n: number }, []>("SELECT count(DISTINCT key) AS n FROM search_docs").get()!.n;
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
    const shell = await handleHook(graph, { hook_event_name: "PreToolUse", session_id: "s3", cwd: repo.root, tool_name: "Bash", tool_input: { command: "rg -n 'reject users|without a name' src" } });
    expect(shell!.hookSpecificOutput.additionalContext).toContain("validate");
    expect(await handleHook(graph, { hook_event_name: "PreToolUse", session_id: "s3", cwd: repo.root, tool_name: "Bash", tool_input: { command: "bun test" } })).toBeNull();
  });
});
