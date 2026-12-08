import { routeReport } from "../flavors/routes.ts";
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openGraph, type Graph } from "../db/graph.ts";
import { mineHistory } from "../git/mine.ts";
import { fixtureWithHistory, makeTempRepo, type TempRepo } from "../../test/helpers/repo.ts";
import { freshHandle, handleFor, lookupSymbol } from "./handles.ts";
import { indexRepo, REFS_NAMING } from "./indexer.ts";
import { findSymbols } from "./search.ts";
import { graphStats } from "./stats.ts";
import { compileMatchers, loadConfig } from "./config.ts";
import { renderFind } from "../render/find.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function history(): Promise<{ repo: TempRepo; graph: Graph }> {
  const repo = await fixtureWithHistory();
  const graph = openGraph(repo.root);
  cleanups.push(async () => {
    graph.close();
    await repo.cleanup();
  });
  return { repo, graph };
}

function handles(graph: Graph): Record<string, string> {
  const out: Record<string, string> = {};
  for (const r of graph.db.query<{ path: string; qualname: string; kind: string; handle: string }, []>(
    "SELECT f.path, s.qualname, s.kind, s.handle FROM symbols s JOIN files f ON f.id = s.file_id ORDER BY f.path, s.start_byte",
  ).all()) out[`${r.path}#${r.qualname}:${r.kind}`] = r.handle;
  return out;
}

/** `kind>dst@path=confidence` for the edges leaving the symbol `path#qualname`. */
function edgesFrom(graph: Graph, path: string, qualname: string, kind?: string): string[] {
  return graph.db.query<{ k: string; q: string; p: string; c: number }, [string, string]>(
    `SELECT e.kind AS k, d.qualname AS q, df.path AS p, e.confidence AS c FROM edges e
     JOIN symbols s ON s.id = e.src JOIN files f ON f.id = s.file_id
     JOIN symbols d ON d.id = e.dst JOIN files df ON df.id = d.file_id
     WHERE f.path = ? AND s.qualname = ? ${kind ? `AND e.kind = '${kind}'` : ""} ORDER BY e.kind, df.path, d.start_byte`,
  ).all(path, qualname).map((r) => `${r.k}>${r.p}#${r.q}=${r.c}`);
}

const feed = (graph: Graph, epoch: number) =>
  graph.db.query<{ kind: string; path: string; detail: string }, [number]>("SELECT kind, path, detail FROM changes WHERE epoch = ? ORDER BY id").all(epoch);

test("default test globs recognize supported language conventions", () => {
  const m = compileMatchers(loadConfig("/definitely/missing"));
  for (const path of ["src/UserTest.java", "src/UserTests.cs", "src/UserTest.php", "lib/user_test.rb", "spec/user_spec.rb", "src/lib.rs", "tests/integration.rs"])
    expect(m.isTest(path)).toBe(path.includes("Test") || path.includes("_test") || path.includes("_spec") || path.startsWith("tests/"));
});

test("cold index of the fixture: files, symbols, handles, module symbols", async () => {
  const { graph } = await history();
  const r = await indexRepo(graph);
  expect(r.changed).toBe(true);
  expect(r.epoch).toBe(1);
  expect(r.files).toBe(23);
  expect(r.parsed).toBe(23);
  expect(r.symbols).toBeGreaterThan(30);
  expect(r.gitMined).toBe(true);
  const h = handles(graph);
  for (const handle of Object.values(h)) expect(handle).toMatch(/^@[0-9a-hjkmnp-tv-z]{5}$/);
  expect(new Set(Object.values(h)).size).toBe(Object.keys(h).length);
  // Every file has one module symbol, unsupported languages included.
  expect(h["README.md#:module"]).toBeDefined();
  expect(h["src/auth/login.ts#login:function"]).toBeDefined();
  expect(h["src/auth/store.ts#SessionStore.get:method"]).toBeDefined();
  expect(h["go/greeter/greeter.go#Greeter.Greet:method"]).toBeDefined();
  const mods = graph.db.query<{ n: number }, []>("SELECT count(*) AS n FROM symbols WHERE kind = 'module'").get()!.n;
  expect(mods).toBe(23);
  const s = graphStats(graph);
  expect(s.epoch).toBe(1);
  expect(s.languages.map((l) => l.lang)).toContain("go");
});

test("re-index is a no-op; touching a file's mtime without changing it reparses nothing", async () => {
  const { repo, graph } = await history();
  await indexRepo(graph);
  const again = await indexRepo(graph);
  expect(again.changed).toBe(false);
  expect(again.parsed).toBe(0);
  expect(again.epoch).toBe(1);
  const future = new Date(Date.now() + 60_000);
  utimesSync(join(repo.root, "src/util/format.ts"), future, future);
  const touched = await indexRepo(graph);
  expect(touched.parsed).toBe(0);
  expect(touched.changed).toBe(false);
  expect(graph.epoch()).toBe(1);
});

test("editing one file reparses only that file; handles and incoming edges survive", async () => {
  const { repo, graph } = await history();
  await indexRepo(graph);
  const before = handles(graph);
  const callers = edgesFrom(graph, "src/auth/login.ts", "login", "calls");
  expect(callers).toContain("calls>src/util/format.ts#formatName=1");

  await repo.write("src/util/format.ts", `/** Normalise a display name. */
export function formatName(name: string): string {
  return name.trim().toLowerCase().normalize();
}

export function unusedHelper(value: number): number {
  return value * 2;
}
`);
  const r = await indexRepo(graph);
  expect(r).toMatchObject({ changed: true, parsed: 1, updated: 1, added: 0, removed: 0, epoch: 2 });
  expect(handles(graph)).toEqual(before);
  expect(edgesFrom(graph, "src/auth/login.ts", "login", "calls")).toEqual(callers);
  const epochs = graph.db.query<{ path: string; epoch: number }, []>("SELECT path, epoch FROM files WHERE epoch = 2").all();
  expect(epochs.map((e) => e.path)).toEqual(["src/util/format.ts"]);
  expect(feed(graph, 2)).toEqual([{ kind: "body", path: "src/util/format.ts", detail: "" }]);

  // A signature change is a `signature` feed row with both signatures.
  await repo.write("src/util/format.ts", (await Bun.file(join(repo.root, "src/util/format.ts")).text()).replace("(name: string)", "(name: string, upper = false)"));
  const r3 = await indexRepo(graph);
  expect(r3.epoch).toBe(3);
  const f3 = feed(graph, 3);
  expect(f3).toHaveLength(1);
  expect(f3[0]!.kind).toBe("signature");
  expect(f3[0]!.detail).toContain("formatName(name: string): string → formatName(name: string, upper = false)");
  expect(handles(graph)).toEqual(before);
});

test("handles are identical after rebuilding the graph from scratch", async () => {
  const { repo, graph } = await history();
  await indexRepo(graph);
  const before = handles(graph);
  graph.close();
  rmSync(join(repo.root, ".sgx"), { recursive: true, force: true });
  const g2 = openGraph(repo.root);
  cleanups.push(() => g2.close());
  await indexRepo(g2);
  expect(handles(g2)).toEqual(before);
});

test("handle rules: lengthened only on collision; path#qualname and bare names resolve", async () => {
  const base = handleFor("a.ts", "f", "function", 0);
  expect(base).toHaveLength(6);
  const longer = freshHandle("a.ts", "f", "function", 0, (h) => h === base);
  expect(longer).toHaveLength(7);
  expect(longer.startsWith(base)).toBe(true);
  expect(handleFor("a.ts", "f", "function", 1)).not.toBe(base);
  expect(freshHandle("a.ts", "f", "function", 0, () => false)).toBe(base);

  const { graph } = await history();
  await indexRepo(graph);
  const byName = lookupSymbol(graph, "validate");
  expect("symbol" in byName && byName.symbol.path).toBe("src/auth/login.ts");
  const byPath = lookupSymbol(graph, "src/auth/store.ts#SessionStore.get");
  expect("symbol" in byPath && byPath.symbol.kind).toBe("method");
  const byHandle = lookupSymbol(graph, "symbol" in byPath ? byPath.symbol.handle : "");
  expect("symbol" in byHandle && byHandle.symbol.qualname).toBe("SessionStore.get");
  expect(lookupSymbol(graph, "nonesuch")).toEqual({ none: true });
  expect("candidates" in lookupSymbol(graph, "get") || "symbol" in lookupSymbol(graph, "get")).toBe(true);
});

test("resolution confidences on the fixture", async () => {
  const { graph } = await history();
  await indexRepo(graph);
  // 1.0 through an import binding, across files
  expect(edgesFrom(graph, "src/auth/login.ts", "login", "calls")).toEqual([
    "calls>src/auth/login.ts#validate=0.9", // same file
    "calls>src/auth/store.ts#SessionStore.set=0.5", // member call on an imported value: unique name
    "calls>src/util/format.ts#formatName=1", // import binding
  ]);
  expect(edgesFrom(graph, "src/cli.ts", "main", "calls")).toEqual(["calls>src/auth/login.ts#login=1"]);
  // Re-export chain: index.ts re-exports login from ./auth/login.ts
  expect(edgesFrom(graph, "src/index.ts", "", "imports")).toContain("imports>src/auth/login.ts#login=1");
  expect(edgesFrom(graph, "src/index.ts", "", "imports")).toContain("imports>src/auth/types.ts#Session=1");
  // Cycle
  expect(edgesFrom(graph, "src/core/a.ts", "ping", "calls")).toEqual(["calls>src/core/b.ts#pong=1"]);
  expect(edgesFrom(graph, "src/core/b.ts", "pong", "calls")).toEqual(["calls>src/core/a.ts#ping=1"]);
  // Python: package-relative import, then the imported class
  expect(edgesFrom(graph, "py/app/service.py", "", "imports")).toEqual(["imports>py/app/models.py#Person=1"]);
  expect(edgesFrom(graph, "py/app/service.py", "make_person", "calls")).toEqual(["calls>py/app/models.py#Person=1"]);
  expect(edgesFrom(graph, "py/app/service.py", "greet_all", "calls")).toEqual([
    "calls>py/app/models.py#Person.greet=0.5",
    "calls>py/app/service.py#make_person=0.9",
  ]);
  // Python absolute import from a source root
  expect(edgesFrom(graph, "py/app/service_test.py", "", "imports")).toEqual(["imports>py/app/service.py#greet_all=1"]);
  // Go: go.mod module prefix to package directory
  expect(edgesFrom(graph, "go/cmd/main.go", "", "imports")).toEqual(["imports>go/greeter/greeter.go#=1"]);
  expect(edgesFrom(graph, "go/cmd/main.go", "main", "calls")).toEqual([
    "calls>go/greeter/greeter.go#New=1",
    "calls>go/greeter/greeter.go#Greeter.Greet=0.5",
  ]);
  // Unresolvable references (externals, locals) leave refs without edges
  const unresolved = graph.db.query<{ n: number }, []>("SELECT count(*) AS n FROM refs WHERE name = 'Error'").get()!.n;
  expect(unresolved).toBeGreaterThan(0);
  expect(edgesFrom(graph, "src/auth/login.ts", "login").some((e) => e.includes("Error"))).toBe(false);
});

test("tsconfig paths, ambiguous names, and re-resolution when symbols appear and disappear", async () => {
  const { repo, graph } = await history();
  await indexRepo(graph);
  // alias import via tsconfig paths
  await repo.write("src/alias.ts", 'import { validate } from "@auth/login.ts";\nexport function useIt() { return validate({ id: 1, name: "a" }); }\n');
  // two `render` methods make a member call ambiguous
  await repo.write("src/r1.ts", "export class A { render() { return 1; } }\n");
  await repo.write("src/r2.ts", "export class B { render() { return 2; } }\n");
  await repo.write("src/user.ts", "export function draw(x: { render(): number }) { return x.render(); }\nexport function later() { return fresh(); }\n");
  const r = await indexRepo(graph);
  expect(r.added).toBe(4);
  expect(edgesFrom(graph, "src/alias.ts", "useIt", "calls")).toEqual(["calls>src/auth/login.ts#validate=1"]);
  expect(edgesFrom(graph, "src/user.ts", "draw", "calls")).toEqual(["calls>src/r1.ts#A.render=0.2", "calls>src/r2.ts#B.render=0.2"]);
  expect(edgesFrom(graph, "src/user.ts", "later", "calls")).toEqual([]);

  // a new symbol appears elsewhere: the dangling ref resolves at 0.5
  await repo.write("src/fresh.ts", "export function fresh() { return 1; }\n");
  const r2 = await indexRepo(graph);
  expect(r2.parsed).toBe(1);
  expect(edgesFrom(graph, "src/user.ts", "later", "calls")).toEqual(["calls>src/fresh.ts#fresh=0.5"]);
  // removing one candidate leaves the other unique (0.5)
  rmSync(join(repo.root, "src/r2.ts"));
  const r3 = await indexRepo(graph);
  expect(r3.removed).toBe(1);
  expect(edgesFrom(graph, "src/user.ts", "draw", "calls")).toEqual(["calls>src/r1.ts#A.render=0.5"]);
  rmSync(join(repo.root, "src/fresh.ts"));
  await indexRepo(graph);
  expect(edgesFrom(graph, "src/user.ts", "later", "calls")).toEqual([]);
});

test("per-save lookups on refs and symbols use an index, never a walk of refs_from", async () => {
  // A full walk seeks the table once per ref: one save cost minutes to hours on a monorepo's index.
  const { graph } = await history();
  await indexRepo(graph);
  const plan = (sql: string) => graph.db.query<{ detail: string }, []>(`EXPLAIN QUERY PLAN ${sql}`).all().map((r) => r.detail).join("; ");
  expect(plan(REFS_NAMING.replaceAll("?1", "'x'"))).toContain("refs_name (name=?)");
  expect(plan(REFS_NAMING.replaceAll("?1", "'x'"))).toContain("refs_member (member_of=?)");
  expect(plan("SELECT DISTINCT from_symbol_id AS src, name, line FROM refs WHERE from_symbol_id IS NOT NULL AND name GLOB '[A-Z]* /*'")).toContain("refs_routes");
  expect(plan("SELECT id, name FROM symbols WHERE kind = 'route' ORDER BY id")).toContain("symbols_routes");
  expect(plan(REFS_NAMING.replaceAll("?1", "'x'"))).not.toContain("refs_from");
  // An index from before these existed: a pass that won't wait (the hook) doesn't build them.
  const again = openGraph(graph.root);
  cleanups.push(() => again.close());
  again.db.exec("DROP INDEX refs_member");
  await expect(indexRepo(again, { files: ["src/user.ts"], lockWaitMs: 0 })).rejects.toMatchObject({ code: "SGX_INDEX_BUSY" });
  await indexRepo(again);
  expect(again.db.query("SELECT 1 FROM sqlite_master WHERE name = 'refs_member'").get()).not.toBeNull();
  expect(plan(REFS_NAMING.replaceAll("?1", "'x'"))).toContain("refs_member");
});

test("name matches do not cross languages, claim built-ins, or ignore the receiver's file", async () => {
  const { repo, graph } = await history();
  // Same bait as the real repo: a YAML key, a JSON field and a CSS selector whose names collide
  // with ordinary TypeScript members (docs/resolution-precision.md).
  await repo.write(".github/workflows/ci.yml", "on:\n  push:\n    branches: [main]\n");
  await repo.write("config.json", '{ "checks": { "test": true }, "body": 1 }\n');
  await repo.write("styles.css", "body { color: red; }\n");
  await repo.write(
    "src/scan.ts",
    "export function scan(source: string): string[] {\n" +
      "  const items: string[] = [];\n" +
      "  for (const c of source) { if (/a/.test(c)) items.push(c); }\n" +
      "  const body = items.join('');\n" +
      "  return [body];\n" +
      "}\n",
  );
  await indexRepo(graph);

  // A: nothing in a TypeScript file may resolve into yaml, json or css.
  const crossed = graph.db.query<{ n: number }, []>(
    `SELECT count(*) AS n FROM edges e
     JOIN symbols ss ON ss.id = e.src JOIN files sf ON sf.id = ss.file_id
     JOIN symbols ds ON ds.id = e.dst JOIN files df ON df.id = ds.file_id
     WHERE e.kind IN ('calls', 'references') AND sf.lang IN ('typescript', 'tsx')
       AND df.lang IN ('yaml', 'json', 'css', 'markdown')`,
  ).get()!.n;
  expect(crossed).toBe(0);

  // C: `.test()` and `.push()` on unbound receivers claim nothing at all.
  expect(edgesFrom(graph, "src/scan.ts", "scan", "calls")).toEqual([]);

  // B: a bound receiver prefers its own file. `store` comes from store.ts, so `store.set`
  // stays on SessionStore.set even once another file offers a `set`.
  await repo.write("src/other.ts", "export class Other { set(x: number) { return x; } }\n");
  await indexRepo(graph);
  expect(edgesFrom(graph, "src/auth/login.ts", "login", "calls")).toContain("calls>src/auth/store.ts#SessionStore.set=0.5");

  // The fallback itself still works: an unbound receiver with a non-built-in name resolves.
  await repo.write("src/draw.ts", "export function draw(x: { render(): number }) { return x.render(); }\n");
  await repo.write("src/r1.ts", "export class A { render() { return 1; } }\n");
  await indexRepo(graph);
  expect(edgesFrom(graph, "src/draw.ts", "draw", "calls")).toEqual(["calls>src/r1.ts#A.render=0.5"]);
});

test("a receiver's declared type resolves the member, and an external one resolves nothing", async () => {
  const { repo, graph } = await history();
  await repo.write("src/box.ts", "export class Box {\n  parse(s: string) { return s; }\n  query(s: string) { return s; }\n  text() { return 'x'; }\n}\n");
  await repo.write(
    "src/use.ts",
    "import { Box } from './box.ts';\n" +
      "export function viaParam(box: Box) { return box.text(); }\n" +
      "export function viaNew() { const b = new Box(); return b.text(); }\n" +
      "export function viaGlobal(s: string) { return JSON.parse(s); }\n" +
      "export function viaExternal(r: Response) { return r.text(); }\n" +
      "export function viaChain(box: Box) { return box.inner.query('x'); }\n",
  );
  await indexRepo(graph);

  // The annotation says what the receiver is, so the member resolves like a same-scope one.
  expect(edgesFrom(graph, "src/use.ts", "viaParam", "calls")).toEqual(["calls>src/box.ts#Box.text=0.9"]);
  // `new Box()` names the type just as well as an annotation does.
  expect(edgesFrom(graph, "src/use.ts", "viaNew", "calls")).toContain("calls>src/box.ts#Box.text=0.9");
  // A language global owns its own members: `JSON.parse` is never `Box.parse`.
  expect(edgesFrom(graph, "src/use.ts", "viaGlobal", "calls")).toEqual([]);
  // `Response` is not a node in the graph, so `.text()` cannot be one of ours either.
  expect(edgesFrom(graph, "src/use.ts", "viaExternal", "calls")).toEqual([]);
  // A dotted receiver whose root is typed: the member belongs to that type, not to the repo.
  expect(edgesFrom(graph, "src/use.ts", "viaChain", "calls")).toEqual([]);
});

test("Rust crate modules and use bindings resolve across files", async () => {
  const repo = await makeTempRepo("sgx-rust-");
  const graph = openGraph(repo.root);
  cleanups.push(async () => {
    graph.close();
    await repo.cleanup();
  });
  await repo.write("Cargo.toml", `[package]\nname = "demo"\nversion = "0.1.0"\n`);
  await repo.write("src/lib.rs", `pub mod model;\nuse crate::model::User;\npub fn make() -> User { User::new() }\n`);
  await repo.write("src/model.rs", `pub struct User;\nimpl User { pub fn new() -> Self { Self } }\n`);
  await indexRepo(graph);

  expect(edgesFrom(graph, "src/lib.rs", "", "imports")).toEqual([
    "imports>src/model.rs#=1",
    "imports>src/model.rs#User=1",
  ]);
  expect(edgesFrom(graph, "src/lib.rs", "make", "calls")).toEqual(["calls>src/model.rs#User.new=0.9"]);
});

test("Rust method calls on typed receivers reach impls in other files and crates", async () => {
  const repo = await makeTempRepo("sgx-rust-ws-");
  const graph = openGraph(repo.root);
  cleanups.push(async () => {
    graph.close();
    await repo.cleanup();
  });
  await repo.write("Cargo.toml", `[workspace]\nmembers = ["crates/*"]\n`);
  await repo.write("crates/lake/Cargo.toml", `[package]\nname = "dux-lake"\nversion = "0.1.0"\n`);
  await repo.write("crates/lake/src/lib.rs", "mod catalog;\nmod publish;\npub use catalog::Lake;\n");
  await repo.write("crates/lake/src/catalog.rs", "pub struct Lake;\nimpl Lake {\n    pub fn open() -> Result<Lake, ()> { Ok(Lake) }\n}\n");
  // `impl Lake` in a file without `struct Lake`, as dux-lake splits it.
  await repo.write("crates/lake/src/publish.rs", "use crate::Lake;\nimpl Lake {\n    pub fn publish(&mut self) {}\n    pub fn publish_twice(&mut self) {\n        self.publish();\n        Self::open();\n    }\n}\n");
  // An integration test names its own crate by name, from inside the same Cargo root.
  await repo.write("crates/lake/tests/it.rs", "use dux_lake::Lake;\n#[test]\nfn publishes() { let mut lake = Lake::open().unwrap(); lake.publish(); }\n");
  await repo.write("crates/app/Cargo.toml", `[package]\nname = "app"\nversion = "0.1.0"\n`);
  await repo.write(
    "crates/app/src/lib.rs",
    [
      "use std::sync::{Arc, Mutex};",
      "use dux_lake::Lake;",
      // A second `publish`, so the name match alone could not pick Lake's.
      "pub struct Other;",
      "impl Other { pub fn publish(&self) {} }",
      "pub fn via_param(lake: &mut Lake) { lake.publish(); }",
      "pub fn via_let() -> Result<(), ()> { let mut lake = Lake::open()?; lake.publish(); Ok(()) }",
      "pub fn via_arc(lake: Arc<Lake>) { lake.publish(); }",
      "pub fn via_new() { let lake = Arc::new(Lake::open().unwrap()); lake.publish(); }",
      "pub fn via_mutex(m: Mutex<Lake>) { m.lock(); }",
      // A type written with another crate's path is that crate's, even when this repo has an `Other`.
      "pub fn via_external(o: other_crate::Other) { o.publish(); }",
      "",
    ].join("\n"),
  );
  await indexRepo(graph);

  const publish = "calls>crates/lake/src/publish.rs#Lake.publish=0.9";
  const open = "calls>crates/lake/src/catalog.rs#Lake.open=0.9";
  expect(edgesFrom(graph, "crates/app/src/lib.rs", "via_param", "calls")).toEqual([publish]);
  expect(edgesFrom(graph, "crates/app/src/lib.rs", "via_let", "calls")).toEqual([open, publish]);
  expect(edgesFrom(graph, "crates/app/src/lib.rs", "via_arc", "calls")).toEqual([publish]);
  expect(edgesFrom(graph, "crates/app/src/lib.rs", "via_new", "calls")).toEqual([open, publish]);
  // `lock` is the mutex's, not ours.
  expect(edgesFrom(graph, "crates/app/src/lib.rs", "via_mutex", "calls")).toEqual([]);
  expect(edgesFrom(graph, "crates/app/src/lib.rs", "via_external", "calls").filter((e) => e.endsWith("=0.9"))).toEqual([]);
  expect(edgesFrom(graph, "crates/lake/src/publish.rs", "Lake.publish_twice", "calls")).toEqual([open, publish]);
  expect(edgesFrom(graph, "crates/lake/tests/it.rs", "publishes", "calls")).toEqual([open, publish]);
});

test("Rust receiver chains are typed through fields, locks, results and return types", async () => {
  const repo = await makeTempRepo("sgx-rust-chain-");
  const graph = openGraph(repo.root);
  cleanups.push(async () => {
    graph.close();
    await repo.cleanup();
  });
  await repo.write("Cargo.toml", `[workspace]\nmembers = ["crates/*"]\n`);
  await repo.write("crates/lake/Cargo.toml", `[package]\nname = "dux-lake"\nversion = "0.1.0"\n`);
  await repo.write("crates/lake/src/lib.rs", "pub struct Lake;\nimpl Lake {\n    pub fn open() -> Result<Self, ()> { Ok(Lake) }\n    pub fn publish(&mut self) {}\n}\n");
  await repo.write("crates/engine/Cargo.toml", `[package]\nname = "engine"\nversion = "0.1.0"\n`);
  await repo.write("crates/engine/src/lib.rs", "mod engine;\nmod io;\nmod results;\n");
  await repo.write("crates/engine/src/results.rs", "pub fn save() {}\n");
  // The dux compute engine's shape: the struct chain in one file, the call in another.
  await repo.write(
    "crates/engine/src/engine.rs",
    [
      "use std::sync::{Arc, Mutex};",
      "use dux_lake::Lake;",
      "use crate::results;",
      "pub struct Data { pub lake: Arc<Mutex<Lake>> }",
      "pub struct Inner { pub data: Data }",
      "pub struct Compute(pub(crate) Arc<Inner>);",
      "impl Compute {",
      "    pub fn lake(&self) -> std::sync::MutexGuard<'_, Lake> { self.0.data.lake.lock().unwrap() }",
      "}",
      // Its own `publish`, so a name match alone could not pick Lake's.
      "pub struct Events;",
      "impl Events { pub fn publish(&self) {} }",
      "pub trait Selector { fn matches(&self) -> bool; }",
      // `impl Trait` is the trait: `matches` is its method.
      "pub fn pick(s: impl Selector) -> bool { s.matches() }",
      // A module path is not the local of the same name.
      "pub fn report() { let results = Vec::<u8>::new(); crate::results::save(); results::save(); }",
      "",
    ].join("\n"),
  );
  await repo.write(
    "crates/engine/src/io.rs",
    [
      "use crate::engine::Compute;",
      "impl Compute {",
      "    pub fn write(&self) -> Result<(), String> {",
      "        let lake = self.0.data.lake.clone();",
      "        lake.lock().map_err(|_| \"poisoned\".to_string())?.publish();",
      "        Ok(())",
      "    }",
      "    pub fn direct(&self) { self.0.data.lake.lock().unwrap().publish(); }",
      "    pub fn via_return(&self) { self.lake().publish(); }",
      "    pub fn via_open() { dux_lake::Lake::open().unwrap().publish(); }",
      // Outside types: their methods are not ours, even where a repo type has the same name.
      "    pub fn outside(&self, c: reqwest::Client) { c.get().unwrap().publish(); }",
      "    pub fn untyped(&self, xs: Vec<u8>) { xs.iter().publish(); }",
      // A chain binding does not shadow a written type of the same name.
      "    pub fn shadowed() { let lake = helper(); let lake = dux_lake::Lake::open().unwrap(); lake.publish(); }",
      "}",
      "",
    ].join("\n"),
  );
  await indexRepo(graph);

  const publish = "calls>crates/lake/src/lib.rs#Lake.publish=0.9";
  const calls = (fn: string) => edgesFrom(graph, "crates/engine/src/io.rs", fn, "calls").filter((e) => e.includes("publish"));
  expect(calls("Compute.write")).toEqual([publish]);
  expect(calls("Compute.direct")).toEqual([publish]);
  expect(calls("Compute.via_return")).toEqual([publish]);
  expect(calls("Compute.outside")).toEqual([]);
  expect(calls("Compute.untyped").filter((e) => e.endsWith("=0.9"))).toEqual([]);
  expect(calls("Compute.shadowed")).toEqual([publish]);
  expect(calls("Compute.via_open")).toEqual([publish]);

  // A chain's type lives in other files: changing a field type there must re-resolve the call.
  const engine = await Bun.file(join(repo.root, "crates/engine/src/engine.rs")).text();
  await repo.write("crates/engine/src/engine.rs", engine.replace("pub lake: Arc<Mutex<Lake>>", "pub lake: Arc<Mutex<Events>>"));
  await indexRepo(graph);
  expect(edgesFrom(graph, "crates/engine/src/io.rs", "Compute.write", "calls").filter((e) => e.includes("publish"))).toEqual(["calls>crates/engine/src/engine.rs#Events.publish=0.9"]);
  // Same for a return type.
  const engine2 = await Bun.file(join(repo.root, "crates/engine/src/engine.rs")).text();
  await repo.write("crates/engine/src/engine.rs", engine2.replace("std::sync::MutexGuard<'_, Lake>", "std::sync::MutexGuard<'_, Events>"));
  await indexRepo(graph);
  expect(calls("Compute.via_return")).toEqual(["calls>crates/engine/src/engine.rs#Events.publish=0.9"]);
  expect(edgesFrom(graph, "crates/engine/src/engine.rs", "pick", "calls")).toEqual(["calls>crates/engine/src/engine.rs#Selector.matches=0.9"]);
  expect(edgesFrom(graph, "crates/engine/src/engine.rs", "report", "calls").filter((e) => e.includes("save"))).toEqual(["calls>crates/engine/src/results.rs#save=1"]);
});

test("an index from an older extractor reparses every file once", async () => {
  const { EXTRACTOR_VERSION } = await import("./indexer.ts");
  const repo = await makeTempRepo("sgx-extractor-");
  const graph = openGraph(repo.root);
  cleanups.push(async () => {
    graph.close();
    await repo.cleanup();
  });
  await repo.write("src/a.ts", "export const a = 1;\n");
  await repo.write("src/b.ts", "export const b = 2;\n");
  await indexRepo(graph);
  expect(graph.getMeta("extractor")).toBe(EXTRACTOR_VERSION);
  expect((await indexRepo(graph)).parsed).toBe(0);
  graph.setMeta("extractor", "1");
  expect((await indexRepo(graph)).parsed).toBe(2);
  expect((await indexRepo(graph)).parsed).toBe(0);
});

test("Java, C#, PHP and Ruby repository-local imports resolve", async () => {
  const repo = await makeTempRepo("sgx-multilang-");
  const graph = openGraph(repo.root);
  cleanups.push(async () => {
    graph.close();
    await repo.cleanup();
  });
  await repo.write("java/app/Core.java", `package app; public class Core { public static void go() {} }`);
  await repo.write("java/app/Use.java", `package app; import app.Core; class Use { void run() { Core.go(); } }`);
  await repo.write("App/Core.cs", `namespace App.Core; public class Helper { public static void Go() {} }`);
  await repo.write("App/Use.cs", `using App.Core; class Use { void Run() { Helper.Go(); } }`);
  await repo.write("src/App/Tool.php", `<?php namespace App; class Tool { public static function go(): void {} }`);
  await repo.write("src/use.php", `<?php use App\\Tool; function run(): void { Tool::go(); }`);
  await repo.write("rb/tool.rb", `module Tool\n def self.go() end\nend\n`);
  await repo.write("rb/use.rb", `require_relative "tool"\nTool.go()\n`);
  await indexRepo(graph);

  expect(edgesFrom(graph, "java/app/Use.java", "", "imports")).toEqual(["imports>java/app/Core.java#Core=1"]);
  expect(edgesFrom(graph, "java/app/Use.java", "Use.run", "calls")).toEqual(["calls>java/app/Core.java#Core.go=0.9"]);
  expect(edgesFrom(graph, "App/Use.cs", "", "imports")).toEqual(["imports>App/Core.cs#=1"]);
  expect(edgesFrom(graph, "src/use.php", "", "imports")).toEqual(["imports>src/App/Tool.php#Tool=1"]);
  expect(edgesFrom(graph, "rb/use.rb", "", "imports")).toEqual(["imports>rb/tool.rb#=1"]);
});

test("document links and Lua/Racket requires resolve repository files", async () => {
  const repo = await makeTempRepo("sgx-structural-");
  const graph = openGraph(repo.root);
  cleanups.push(async () => {
    graph.close();
    await repo.cleanup();
  });
  await repo.write("docs/README.md", `# Guide\n[API](./api.md)\n`);
  await repo.write("docs/api.md", `# API\n`);
  await repo.write("config/main.json", `{"schema":{"$ref":"./base.json"}}`);
  await repo.write("config/base.json", `{}`);
  await repo.write("lua/app.lua", `require("util")\n`);
  await repo.write("lua/util.lua", `return {}`);
  await repo.write("rkt/main.rkt", `(require "util.rkt")\n`);
  await repo.write("rkt/util.rkt", `#lang racket\n`);
  await indexRepo(graph);

  expect(edgesFrom(graph, "docs/README.md", "Guide", "imports")).toEqual(["imports>docs/api.md#=1"]);
  expect(edgesFrom(graph, "config/main.json", "schema", "imports")).toEqual(["imports>config/base.json#=1"]);
  expect(edgesFrom(graph, "lua/app.lua", "", "imports")).toEqual(["imports>lua/util.lua#=1"]);
  expect(edgesFrom(graph, "rkt/main.rkt", "", "imports")).toEqual(["imports>rkt/util.rkt#=1"]);
});

test("GraphQL imports resolve fragment spreads and named schema types", async () => {
  const repo = await makeTempRepo("sgx-graphql-");
  const graph = openGraph(repo.root);
  cleanups.push(async () => {
    graph.close();
    await repo.cleanup();
  });
  await repo.write("schema.graphql", `#import "./fragments.graphql"\ntype Query { user: User }\nquery GetUser { user { ...UserFields } }\n`);
  await repo.write("fragments.graphql", `type User { id: ID! }\nfragment UserFields on User { id }\n`);
  await indexRepo(graph);

  expect(edgesFrom(graph, "schema.graphql", "", "imports")).toEqual(["imports>fragments.graphql#=1"]);
  expect(edgesFrom(graph, "schema.graphql", "GetUser", "references")).toEqual(["references>fragments.graphql#UserFields=1"]);
  expect(edgesFrom(graph, "schema.graphql", "Query.user", "references")).toEqual(["references>fragments.graphql#User=1"]);
});

test("HTMX methods link to exact and parameterized FastAPI endpoints", async () => {
  const repo = await makeTempRepo("sgx-routes-");
  const graph = openGraph(repo.root);
  cleanups.push(async () => {
    graph.close();
    await repo.cleanup();
  });
  await repo.write("api.py", `from fastapi import FastAPI\napp = FastAPI()\n@app.get("/health")\ndef health(): return True\n@app.get("/users/{id}")\ndef user(id: int): return id\n@app.post("/users/{id}")\ndef update(id: int): return id\n`);
  await repo.write("index.html", `<button hx-get="/health">Health</button><button hx-get="/users/42?tab=info">User</button><button hx-delete="/users/42">No match</button>`);
  await indexRepo(graph);

  const rows = graph.stmt<{ route: string; confidence: number }, []>(
    `SELECT d.qualname AS route, e.confidence FROM edges e
     JOIN symbols s ON s.id = e.src JOIN files f ON f.id = s.file_id
     JOIN symbols d ON d.id = e.dst
     WHERE f.path = 'index.html' AND e.kind = 'references' AND d.kind = 'route'
     ORDER BY d.qualname`,
  ).all();
  expect(rows).toEqual([
    { route: "GET /health", confidence: 1 },
    { route: "GET /users/:id", confidence: 0.8 },
  ]);

  const report = routeReport(graph);
  expect(report.routes.map((r) => [r.route, r.line, r.callers])).toEqual([
    ["GET /health", 3, 1],
    ["GET /users/:id", 5, 1],
    ["POST /users/:id", 7, 0],
  ]);
  expect(report.dangling).toEqual([{ ref: "DELETE /users/42", path: "index.html", line: 1 }]);
});

test("Rust module paths follow the logical module tree", async () => {
  const repo = await makeTempRepo("sgx-rust-tree-");
  const graph = openGraph(repo.root);
  cleanups.push(async () => {
    graph.close();
    await repo.cleanup();
  });
  await repo.write("Cargo.toml", '[package]\nname = "demo"\nversion = "0.1.0"\n');
  await repo.write("src/lib.rs", "mod foo;\n");
  await repo.write("src/util.rs", "pub fn help() {}\n");
  await repo.write("src/foo.rs", "mod bar;\nuse super::util;\nuse crate;\n");
  await repo.write("src/foo/bar.rs", "pub fn run() {}\n");
  await indexRepo(graph);

  expect(edgesFrom(graph, "src/foo.rs", "", "imports")).toEqual([
    "imports>src/foo/bar.rs#=1",
    "imports>src/lib.rs#=1",
    "imports>src/util.rs#=1",
  ]);
});

test("newly created local targets re-resolve previously missing imports", async () => {
  const repo = await makeTempRepo("sgx-late-target-");
  const graph = openGraph(repo.root);
  cleanups.push(async () => {
    graph.close();
    await repo.cleanup();
  });
  await repo.write("docs/README.md", "# Guide\n[API](api.md)\n");
  await indexRepo(graph);
  expect(edgesFrom(graph, "docs/README.md", "Guide", "imports")).toEqual([]);
  await repo.write("docs/api.md", "# API\n");
  await indexRepo(graph);
  expect(edgesFrom(graph, "docs/README.md", "Guide", "imports")).toEqual(["imports>docs/api.md#=1"]);
});

test("a rename is a new handle; a verbatim move is recorded as `moved`", async () => {
  const { repo, graph } = await history();
  await indexRepo(graph);
  const old = handles(graph)["src/util/format.ts#unusedHelper:function"]!;
  const src = await Bun.file(join(repo.root, "src/util/format.ts")).text();
  await repo.write("src/util/format.ts", src.replace("unusedHelper", "spareHelper"));
  await indexRepo(graph);
  const renamed = handles(graph)["src/util/format.ts#spareHelper:function"]!;
  expect(renamed).not.toBe(old);
  expect(handles(graph)["src/util/format.ts#unusedHelper:function"]).toBeUndefined();
  expect(feed(graph, 2).map((x) => x.kind).sort()).toEqual(["added", "removed"]);

  // The same text under the same name in another file: one `moved` row, no added/removed.
  const fn = "export function spareHelper(value: number): number {\n  return value * 2;\n}\n";
  await repo.write("src/util/format.ts", (await Bun.file(join(repo.root, "src/util/format.ts")).text()).replace(`\n${fn}`, ""));
  await repo.write("src/util/spare.ts", fn);
  await indexRepo(graph);
  const rows = feed(graph, 3);
  expect(rows).toEqual([{ kind: "moved", path: "src/util/spare.ts", detail: `${renamed} src/util/format.ts#spareHelper` }]);
  expect(handles(graph)["src/util/spare.ts#spareHelper:function"]).not.toBe(renamed);
});

test("find: exact and prefix name matches first, substrings, short queries, path queries, kinds", async () => {
  const { graph } = await history();
  await indexRepo(graph);
  const login = findSymbols(graph, "login");
  expect(login[0]!.name).toBe("login");
  expect(login.map((h) => h.name)).toEqual(expect.arrayContaining(["login", "logout", "testLogin", "LoginOpts"]));
  expect(login.some((h) => h.kind === "module")).toBe(false);
  expect(findSymbols(graph, "ssionSto")[0]!.qualname).toBe("SessionStore");
  expect(findSymbols(graph, "validate")[0]!.qualname).toBe("validate");
  expect(findSymbols(graph, "gr").map((h) => h.name)).toContain("greet_all");
  expect(findSymbols(graph, "auth/store")[0]!.kind).toBe("module");
  expect(findSymbols(graph, "Greet", { kind: "method" }).map((h) => h.qualname)).toEqual(expect.arrayContaining(["Greeter.Greet", "Person.greet"]));
  expect(findSymbols(graph, "login", { limit: 2 })).toHaveLength(2);
  // --in: a directory prefix (not a string prefix), a file, and `./`/trailing-slash forms
  expect(findSymbols(graph, "login", { in: "./src/auth/" }).every((h) => h.path.startsWith("src/auth/"))).toBe(true);
  expect(findSymbols(graph, "login", { in: "src/auth" }).map((h) => h.name)).not.toContain("testLogin");
  expect(findSymbols(graph, "gr", { in: "tests" })).toEqual([]);
  expect(findSymbols(graph, "login", { in: "src/au" })).toEqual([]);
  expect(findSymbols(graph, "login", { in: "tests/login.ts" }).map((h) => h.name)).toEqual(["testLogin"]);
  expect(findSymbols(graph, "zzzzqq")).toEqual([]);
  expect(findSymbols(graph, "  ")).toEqual([]);
  expect(findSymbols(graph, 'lo"gin')).toEqual([]); // quotes are data, not FTS syntax
  // deterministic text in spec §4 format
  const text = renderFind(findSymbols(graph, "SessionStore"));
  expect(text).toBe(renderFind(findSymbols(graph, "SessionStore")));
  expect(text.split("\n")[0]).toMatch(/^@[0-9a-hjkmnp-tv-z]{5} class {2}class SessionStore +src\/auth\/store\.ts:7$/);
  expect(renderFind([])).toBe("no matches");
});

test("tests edges link test modules to what they reach within 3 hops", async () => {
  const { graph } = await history();
  await indexRepo(graph);
  const t = edgesFrom(graph, "tests/login.ts", "", "tests");
  expect(t).toContain("tests>src/auth/login.ts#login=1");
  expect(t).toContain("tests>src/auth/login.ts#validate=1");
  expect(t).toContain("tests>src/util/format.ts#formatName=1"); // 2 hops through login
  expect(t).toContain("tests>src/auth/store.ts#SessionStore.set=0.5"); // weakest link
  expect(t.some((e) => e.includes("unusedHelper"))).toBe(false);
  expect(t.some((e) => e.includes("tests/"))).toBe(false);
  expect(edgesFrom(graph, "py/app/service_test.py", "", "tests")).toContain("tests>py/app/service.py#make_person=0.9");
  expect(edgesFrom(graph, "go/greeter/greeter_test.go", "", "tests")).toContain("tests>go/greeter/greeter.go#New=0.9");
});

test("test edges are refreshed when code they reach changes", async () => {
  const { repo, graph } = await history();
  await indexRepo(graph);
  await repo.write("src/util/format.ts", (await Bun.file(join(repo.root, "src/util/format.ts")).text()).replace("return name.trim()", "return unusedHelper(1) && name.trim()"));
  await indexRepo(graph);
  expect(edgesFrom(graph, "tests/login.ts", "", "tests")).toContain("tests>src/util/format.ts#unusedHelper=0.9");
});

test("churn and co-change match the built history", async () => {
  const { repo, graph } = await history();
  await indexRepo(graph);
  const churn = (p: string) => graph.db.query<{ commits: number; commits_90d: number; last: number; authors: number }, [string]>(
    "SELECT c.commits, c.commits_90d, c.last_commit_ts AS last, c.authors FROM churn c JOIN files f ON f.id = c.file_id WHERE f.path = ?",
  ).get(p)!;
  expect(churn("src/auth/login.ts")).toMatchObject({ commits: 4, authors: 1, last: Date.parse("2026-01-04T10:00:00Z") / 1000 });
  expect(churn("src/auth/store.ts").commits).toBe(4);
  expect(churn("src/util/format.ts")).toMatchObject({ commits: 2, last: Date.parse("2026-01-06T10:00:00Z") / 1000 });
  expect(churn("src/core/a.ts").commits).toBe(1);
  const pairs = graph.db.query<{ a: string; b: string; count: number; support: number }, []>(
    `SELECT fa.path AS a, fb.path AS b, c.count, c.support FROM cochange c JOIN files fa ON fa.id = c.file_a JOIN files fb ON fb.id = c.file_b ORDER BY a, b`,
  ).all();
  expect(pairs).toEqual([{ a: "src/auth/login.ts", b: "src/auth/store.ts", count: 4, support: 1 }]);

  // 90-day window is relative to `now`
  const h = await mineHistory(repo.root, { now: Date.parse("2026-01-07T00:00:00Z") / 1000 });
  expect(h.churn.get("src/auth/login.ts")!.commits90d).toBe(4);
  const later = await mineHistory(repo.root, { now: Date.parse("2026-06-01T00:00:00Z") / 1000 });
  expect(later.churn.get("src/auth/login.ts")!.commits90d).toBe(0);
  expect(h.commits).toBe(5);

  // Not re-mined until HEAD moves.
  expect((await indexRepo(graph)).gitMined).toBe(false);
  await repo.write("src/core/a.ts", `// x\n${await Bun.file(join(repo.root, "src/core/a.ts")).text()}`);
  await repo.commit("touch a", "2026-01-07T10:00:00Z");
  const r = await indexRepo(graph);
  expect(r.gitMined).toBe(true);
  expect(churn("src/core/a.ts").commits).toBe(2);
});

test("sgx.json include/exclude/tests apply on top of the file set", async () => {
  const { repo, graph } = await history();
  await repo.write("sgx.json", JSON.stringify({ exclude: ["src/legacy/**", "go/**"], tests: ["tests/**"] }));
  await indexRepo(graph);
  const paths = graph.db.query<{ path: string }, []>("SELECT path FROM files").all().map((r) => r.path);
  expect(paths).not.toContain("src/legacy/helper.js");
  expect(paths.some((p) => p.startsWith("go/"))).toBe(false);
  expect(paths).toContain("py/app/service_test.py");
  const isTest = graph.db.query<{ path: string }, []>("SELECT path FROM files WHERE is_test = 1").all().map((r) => r.path);
  expect(isTest).toEqual(["tests/login.ts"]);
  // Changing the config re-derives everything, removing the excluded files' rows.
  await repo.write("sgx.json", JSON.stringify({ rules: [] }));
  const r = await indexRepo(graph);
  expect(r.added).toBeGreaterThan(0);
  expect(graph.db.query<{ n: number }, []>("SELECT count(*) AS n FROM files WHERE is_test = 1").get()!.n).toBe(3);
});

test("outside a git repo: walk skips node_modules and honours .gitignore; binary and large files skipped", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sgx-walk-"));
  const graph = openGraph(dir);
  cleanups.push(() => {
    graph.close();
    rmSync(dir, { recursive: true, force: true });
  });
  mkdirSync(join(dir, "node_modules/x"), { recursive: true });
  mkdirSync(join(dir, "gen"), { recursive: true });
  writeFileSync(join(dir, "node_modules/x/i.ts"), "export const x = 1;\n");
  writeFileSync(join(dir, "gen/g.ts"), "export const g = 1;\n");
  writeFileSync(join(dir, "a.ts"), "export const a = 1;\n");
  writeFileSync(join(dir, "notes.txt"), "hello\n");
  writeFileSync(join(dir, "blob.bin"), new Uint8Array([1, 2, 0, 3]));
  writeFileSync(join(dir, "big.ts"), "x".repeat(1_100_000));
  writeFileSync(join(dir, ".gitignore"), "gen/\n*.log\n");
  writeFileSync(join(dir, "x.log"), "log\n");
  const r = await indexRepo(graph);
  const paths = graph.db.query<{ path: string }, []>("SELECT path FROM files ORDER BY path").all().map((x) => x.path);
  expect(paths).toEqual([".gitignore", "a.ts", "notes.txt"]);
  expect(r.gitMined).toBe(false);
  expect(findSymbols(graph, "notes.txt")[0]!.kind).toBe("module");
});

test("partial index of given files only touches those files", async () => {
  const { repo, graph } = await history();
  await indexRepo(graph);
  await repo.write("src/util/format.ts", (await Bun.file(join(repo.root, "src/util/format.ts")).text()) + "export const extra = 1;\n");
  await repo.write("src/core/a.ts", `// x\n${await Bun.file(join(repo.root, "src/core/a.ts")).text()}`);
  const r = await indexRepo(graph, { files: ["src/util/format.ts"] });
  expect(r.parsed).toBe(1);
  expect(r.removed).toBe(0);
  expect(findSymbols(graph, "extra")[0]!.path).toBe("src/util/format.ts");
  rmSync(join(repo.root, "src/util/format.ts"));
  expect((await indexRepo(graph, { files: ["src/util/format.ts"] })).removed).toBe(1);
});

test("makeTempRepo without history still indexes", async () => {
  const repo = await makeTempRepo();
  cleanups.push(() => repo.cleanup());
  await repo.write("a.ts", "export function a() { return b(); }\nexport function b() { return 1; }\n");
  const graph = openGraph(repo.root);
  cleanups.push(() => graph.close());
  const r = await indexRepo(graph);
  expect(r.gitMined).toBe(false);
  expect(edgesFrom(graph, "a.ts", "a", "calls")).toEqual(["calls>a.ts#b=0.9"]);
});

test("large batches go through the worker pool and resolve across files", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sgx-pool-"));
  const graph = openGraph(dir);
  cleanups.push(() => {
    graph.close();
    rmSync(dir, { recursive: true, force: true });
  });
  for (let i = 0; i < 80; i++) {
    const prev = i > 0 ? `import { f${i - 1} } from "./f${i - 1}.ts";\n` : "";
    writeFileSync(join(dir, `f${i}.ts`), `${prev}export function f${i}(): number { return ${i > 0 ? `f${i - 1}()` : "0"}; }\n`);
  }
  const r = await indexRepo(graph);
  expect(r.parsed).toBe(80);
  expect(r.symbols).toBe(80);
  expect(edgesFrom(graph, "f40.ts", "f40", "calls")).toEqual(["calls>f39.ts#f39=1"]);
});

test("resolver config refreshes during a partial pass without source edits", async () => {
  const repo = await makeTempRepo();
  const graph = openGraph(repo.root);
  cleanups.push(async () => { graph.close(); await repo.cleanup(); });
  await repo.write("a.ts", "export function target() {}\n");
  await repo.write("b.ts", "export function target() {}\n");
  await repo.write("caller.ts", 'import { target } from "@target"; export function caller() { target(); }\n');
  const config = (path: string) => JSON.stringify({ compilerOptions: { baseUrl: ".", paths: { "@target": [path] } } });
  await repo.write("tsconfig.json", config("a.ts"));
  await indexRepo(graph);
  expect(edgesFrom(graph, "caller.ts", "caller", "calls")).toEqual(["calls>a.ts#target=1"]);
  await repo.write("tsconfig.json", config("b.ts"));
  expect((await indexRepo(graph, { files: ["caller.ts"] })).changed).toBe(true);
  expect(edgesFrom(graph, "caller.ts", "caller", "calls")).toEqual(["calls>b.ts#target=1"]);
});

test("partial refresh removes files newly excluded by configuration", async () => {
  const { repo, graph } = await history();
  await indexRepo(graph);
  await repo.write("sgx.json", JSON.stringify({ exclude: ["src/auth/login.ts"] }));
  await indexRepo(graph, { files: ["src/auth/login.ts"] });
  expect(graph.stmt("SELECT id FROM files WHERE path = 'src/auth/login.ts'").get()).toBeNull();
});

test("exact search matches survive a crowded candidate set, including short queries", async () => {
  const repo = await makeTempRepo();
  const graph = openGraph(repo.root);
  cleanups.push(async () => { graph.close(); await repo.cleanup(); });
  await repo.write("a.ts", Array.from({ length: 220 }, (_, i) => `export function get${i}() {}`).join("\n"));
  await repo.write("z.ts", "export function get() {}\nexport function ge() {}\n");
  await indexRepo(graph);
  for (const query of ["get", "ge"]) expect(findSymbols(graph, query, { limit: 1 })[0]?.name).toBe(query);
});

test("a transient parser failure preserves the last good symbols and retries", async () => {
  const { ParsePool } = await import("../parse/pool.ts");
  const { repo, graph } = await history();
  await indexRepo(graph);
  const before = handles(graph);
  await repo.write("src/auth/login.ts", "export function recovered() {}\n");
  const pool = new ParsePool(0);
  pool.parse = async () => [];
  try {
    expect((await indexRepo(graph, { files: ["src/auth/login.ts"], pool })).changed).toBe(false);
    expect(handles(graph)).toEqual(before);
    expect((await indexRepo(graph, { files: ["src/auth/login.ts"] })).changed).toBe(true);
    expect(findSymbols(graph, "recovered")).toHaveLength(1);
  } finally { pool.close(); }
});
