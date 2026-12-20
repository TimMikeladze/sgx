import { afterEach, describe, expect, test } from "bun:test";
import { copyFixture, type TempRepo } from "../../test/helpers/repo.ts";
import { openGraph, type Graph } from "../db/graph.ts";
import { indexRepo } from "../index/indexer.ts";
import { ShownLedger, startBrief } from "./brief.ts";
import { areaFiles, fileTree, memoryState, shownCount, shownTo, sourceOf, wiring } from "./explore.ts";
import { initV2 } from "./init.ts";
import { readNotes, updateNote, writeNote } from "./notes.ts";
import type { SessionView } from "./sessions.ts";
import { tokenize } from "./web/highlight.ts";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function fixture(): Promise<{ repo: TempRepo; graph: Graph }> {
  const repo = await copyFixture();
  cleanups.push(repo.cleanup);
  const graph = openGraph(repo.root);
  await indexRepo(graph);
  cleanups.push(async () => graph.close());
  return { repo, graph };
}

const session = (over: Partial<SessionView>): SessionView => ({ id: "s1", agent: "claude", file: "", cwd: "", worktree: "", branch: "main", started: 1, ended: 2, intent: "", prompts: 1, edited: [], reads: 0, read: [], commands: [], outcome: "", subagents: 0, events: [], state: "working", ...over });

describe("the file tree", () => {
  test("lists indexed files with their notes and the agents editing them now", async () => {
    const { repo, graph } = await fixture();
    writeNote(repo.root, graph, { kind: "rule", title: "login rejects invalid users", anchors: ["src/auth/login.ts#login"] });
    writeNote(repo.root, graph, { kind: "concept", title: "What auth is for", anchors: ["src/auth/"] });
    const tree = fileTree(graph, readNotes(repo.root, graph), [session({ edited: [{ path: "src/auth/login.ts", ts: 1, count: 1 }] }), session({ id: "s2", agent: "codex", state: "ended", edited: [{ path: "src/auth/store.ts", ts: 1, count: 1 }] })]);
    const login = tree.find((f) => f.path === "src/auth/login.ts")!;
    expect(login).toMatchObject({ lang: "typescript", notes: 1, working: ["claude"], test: false });
    // A directory note is the area's, not every file's; an ended session is not "editing now".
    expect(tree.find((f) => f.path === "src/auth/store.ts")).toMatchObject({ notes: 0, working: [] });
    expect(tree.find((f) => f.path === "tests/login.ts")?.test).toBe(true);
  });
});

describe("a file's source", () => {
  test("carries symbols with caller counts, notes on their line, links to definitions and the agent brief", async () => {
    const { repo, graph } = await fixture();
    writeNote(repo.root, graph, { kind: "rule", title: "login rejects invalid users", body: "validate runs first.", anchors: ["src/auth/login.ts#login"], status: "accepted" });
    writeNote(repo.root, graph, { kind: "concept", title: "What auth is for", anchors: ["src/auth/"] });
    const src = sourceOf(graph, readNotes(repo.root, graph), "src/auth/login.ts")!;
    expect(src).toMatchObject({ path: "src/auth/login.ts", area: "src/auth", lang: "typescript", truncated: false });
    expect(src.text).toContain("export function login");
    // The per-file module symbol is not part of the outline.
    expect(src.symbols.map((s) => s.qualname)).toEqual(["validate", "login", "logout"]);
    const login = src.symbols.find((s) => s.qualname === "login")!;
    expect(login).toMatchObject({ kind: "function", exported: true, depth: 0, line: 14 });
    expect(login.callers).toBeGreaterThan(0);
    expect(src.notes.map((n) => [n.title, n.line, n.on])).toEqual([
      ["What auth is for", 0, "src/auth/"],
      ["login rejects invalid users", 14, "src/auth/login.ts#login"],
    ]);
    expect(src.links).toContainEqual({ line: 15, name: "validate", to: "sym:src/auth/login.ts#validate" });
    expect(src.links).toContainEqual({ line: 18, name: "formatName", to: "sym:src/util/format.ts#formatName" });
    expect(src.imports).toContainEqual({ line: 1, to: "src/auth/store.ts" });
    expect(src.brief).toContain("rule: login rejects invalid users");
  });

  test("a class's methods nest under it", async () => {
    const { repo, graph } = await fixture();
    const src = sourceOf(graph, readNotes(repo.root, graph), "src/auth/store.ts")!;
    expect(src.symbols.find((s) => s.qualname === "SessionStore")?.depth).toBe(0);
    expect(src.symbols.find((s) => s.qualname === "SessionStore.get")?.depth).toBe(1);
  });

  test("answers only for paths in the index", async () => {
    const { repo, graph } = await fixture();
    const notes = readNotes(repo.root, graph);
    expect(sourceOf(graph, notes, "../outside.ts")).toBeNull();
    expect(sourceOf(graph, notes, "/etc/passwd")).toBeNull();
    expect(sourceOf(graph, notes, "src/auth/missing.ts")).toBeNull();
  });
});

describe("an area's files", () => {
  test("lists the files with their header sentence and the imports among them", async () => {
    const { repo, graph } = await fixture();
    const { files, edges } = areaFiles(graph, readNotes(repo.root, graph), "src/auth");
    expect(files.map((f) => f.path).sort()).toEqual(["src/auth/login.ts", "src/auth/store.ts", "src/auth/types.ts"]);
    expect(edges).toContainEqual({ from: "src/auth/login.ts", to: "src/auth/store.ts", count: 1 });
    // login.ts is imported from outside the area too (src/cli.ts, src/index.ts, tests/login.ts).
    expect(files.find((f) => f.path === "src/auth/login.ts")!.importers).toBeGreaterThanOrEqual(2);
    expect(edges.every((e) => e.from.startsWith("src/auth/") && e.to.startsWith("src/auth/"))).toBe(true);
  });
});

describe("wiring", () => {
  test("a host is wired once sgx init has nothing left to add for it", async () => {
    const { repo } = await fixture();
    const before = await wiring(repo.root);
    expect(before.map((h) => [h.host, h.wired])).toEqual([
      ["Claude Code", false],
      ["Codex", false],
      ["opencode", false],
    ]);
    expect(before[0]!.files.find((f) => f.file === ".mcp.json")!.missing.length).toBeGreaterThan(0);
    await initV2(repo.root, { claude: true });
    const after = await wiring(repo.root);
    expect(after.find((h) => h.host === "Claude Code")).toMatchObject({ wired: true, flag: "--claude" });
    expect(after.find((h) => h.host === "Codex")!.wired).toBe(false);
  });
});

describe("the shown ledger, read back", () => {
  test("lists the notes a session was shown and counts the sessions shown a note", async () => {
    const { repo, graph } = await fixture();
    const { note } = writeNote(repo.root, graph, { kind: "gotcha", title: "store.set keys by token", anchors: ["src/auth/store.ts"] });
    const ledger = new ShownLedger(repo.root);
    ledger.add("s1", [note.slug], 1000);
    ledger.add("s2", [note.slug, "a-note-since-deleted"], 2000);
    const notes = readNotes(repo.root, graph);
    expect(shownTo(repo.root, notes, "s2")).toEqual([{ slug: note.slug, kind: "gotcha", title: "store.set keys by token", ts: 2000 }]);
    expect(shownTo(repo.root, notes, "nobody")).toEqual([]);
    expect(shownCount(repo.root, note.slug)).toBe(2);
  });

  test("the memory's state counts live notes by kind, areas with notes, and what reached agents", async () => {
    const { repo, graph } = await fixture();
    const { note } = writeNote(repo.root, graph, { kind: "rule", title: "login rejects invalid users", anchors: ["src/auth/login.ts#login"], status: "accepted" });
    writeNote(repo.root, graph, { kind: "gotcha", title: "store.set keys by token", anchors: ["src/auth/store.ts"] });
    const gone = writeNote(repo.root, graph, { kind: "gotcha", title: "an old gotcha", anchors: ["src/auth/store.ts"] }).note;
    updateNote(repo.root, graph, gone.slug, { status: "retired" });
    const ledger = new ShownLedger(repo.root);
    ledger.add("s1", [note.slug], 1000);
    ledger.add("s2", [note.slug], 2000);
    const state = memoryState(repo.root, readNotes(repo.root, graph), [{ notes: { rule: 1, gotcha: 1 } }, { notes: {} }]);
    // The retired note is not counted: agents are never shown it.
    expect(state).toEqual({ notes: 2, byKind: { rule: 1, gotcha: 1 }, accepted: 1, proposed: 1, areas: 2, areasWithNotes: 1, shown: { sessions: 2, notes: 1 } });
  });
});

describe("the session-start brief", () => {
  test("counts the notes agents can be shown, so not the retired ones", async () => {
    const { repo, graph } = await fixture();
    writeNote(repo.root, graph, { kind: "rule", title: "login rejects invalid users", anchors: ["src/auth/login.ts#login"] });
    const gone = writeNote(repo.root, graph, { kind: "gotcha", title: "an old gotcha", anchors: ["src/auth/store.ts"] }).note;
    updateNote(repo.root, graph, gone.slug, { status: "retired" });
    expect(startBrief(readNotes(repo.root, graph), [], "")).toContain("This repo keeps 1 note;");
  });

  test("tells a repo with no notes yet how to write one", () => {
    const brief = startBrief([], [], "");
    expect(brief).toContain("sgx note <kind>");
    expect(brief).not.toContain("This repo keeps");
  });
});

describe("the code view's lexer", () => {
  const types = (line: string, lang = "typescript") => tokenize(line, lang)[0]!.filter((t) => t.t !== "txt").map((t) => `${t.t}:${t.s}`);

  test("splits a line into keywords, identifiers, strings, numbers and comments", () => {
    expect(types('const n = login("a", 42); // go')).toEqual(["kw:const", "id:n", "id:login", 'str:"a"', "num:42", "com:// go"]);
  });

  test("a quote inside a regex literal does not open a string", () => {
    expect(types(`const esc = s.replace(/["']/g, "x");`)).toEqual(["kw:const", "id:esc", "id:s", "id:replace", `str:/["']/g`, 'str:"x"']);
    // After an identifier or a closing bracket, a slash divides.
    expect(types("const half = total / 2 / n;")).toEqual(["kw:const", "id:half", "id:total", "num:2", "id:n"]);
  });

  test("block comments and template strings run over lines, and every line keeps its own tokens", () => {
    const lines = tokenize("/* a\n b */ let x = `one\ntwo`;\nreturn x;", "typescript");
    expect(lines).toHaveLength(4);
    expect(lines[0]).toEqual([{ t: "com", s: "/* a" }]);
    expect(lines[1]![0]).toEqual({ t: "com", s: " b */" });
    expect(lines[1]!.at(-1)).toEqual({ t: "str", s: "`one" });
    expect(lines[2]).toEqual([{ t: "str", s: "two`" }, { t: "txt", s: ";" }]);
    expect(lines[3]!.map((t) => t.t)).toEqual(["kw", "txt", "id", "txt"]);
  });

  test("python comments and triple-quoted strings, a Rust lifetime, and an unknown language as plain lines", () => {
    expect(types('def f(x):  # note', "python")).toEqual(["kw:def", "id:f", "id:x", "com:# note"]);
    expect(tokenize('s = """a\nb"""', "python")[1]).toEqual([{ t: "str", s: 'b"""' }]);
    expect(types("fn f<'a>(x: &'a str) -> char { 'c' }", "rust")).toEqual(["kw:fn", "id:f", "id:a", "id:x", "id:a", "id:str", "id:char", "str:'c'"]);
    expect(tokenize("# Title\n\ntext", "markdown")).toEqual([[{ t: "txt", s: "# Title" }], [{ t: "txt", s: "" }], [{ t: "txt", s: "text" }]]);
  });
});
