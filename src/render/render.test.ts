import { afterAll, beforeAll, expect, test } from "bun:test";
import { main } from "../cli.ts";
import { openGraph, type Graph } from "../db/graph.ts";
import { indexRepo } from "../index/indexer.ts";
import { fixtureWithHistory, makeTempRepo, type TempRepo } from "../../test/helpers/repo.ts";
import { repoMap } from "./map.ts";
import { outline } from "./outline.ts";
import { estimateTokens, fmtInt, fmtTokens } from "./tokens.ts";
import { renderFlavors } from "../flavors/render.ts";
import type { FlavorReport } from "../flavors/types.ts";

let repo: TempRepo;
let graph: Graph;

beforeAll(async () => {
  repo = await fixtureWithHistory();
  graph = openGraph(repo.root);
  await indexRepo(graph);
});
afterAll(async () => {
  graph.close();
  await repo.cleanup();
});

/** Run the CLI against `root`, returning its stdout text and exit code. */
async function cli(root: string, ...args: string[]): Promise<{ text: string; code: number }> {
  const out: string[] = [];
  const code = await main([...args, "--root", root], (t) => out.push(t));
  return { text: out.join("\n"), code };
}

const lines = (...l: string[]) => l.join("\n");

test("flavor reports are compact, stable, and optionally explain their evidence", () => {
  const report: FlavorReport = { packages: [
    { root: ".", manifestPath: "package.json", name: "web", flavors: [
      { id: "nextjs", label: "Next.js", version: "^15.2.1", confidence: 1, traits: ["app-router"], evidence: [{ kind: "dependency", source: "package.json", detail: "dependency: next@^15.2.1", weight: 0.8 }] },
      { id: "react", label: "React", version: "19.0.0", confidence: 0.8, traits: [], evidence: [] },
    ] },
    { root: "apps/api", manifestPath: "apps/api/requirements.txt", name: null, flavors: [
      { id: "fastapi", label: "FastAPI", version: ">=0.115", confidence: 0.8, traits: [], evidence: [] },
      { id: "graphql", label: "GraphQL", version: null, confidence: 0.8, traits: ["schema"], evidence: [] },
    ] },
  ] };
  expect(renderFlavors(report)).toBe(lines(
    ". · Next.js 15.2.1 [app-router] · React 19.0.0",
    "apps/api · FastAPI 0.115 · GraphQL [schema]",
  ));
  expect(renderFlavors(report, true)).toContain("  dependency package.json · dependency: next@^15.2.1 · 0.8");
  expect(renderFlavors({ packages: [] })).toBe("no flavors detected");
});

test("flavors CLI renders compact, evidence, and JSON reports", async () => {
  const r = await makeTempRepo("cairn-flavors-cli-");
  try {
    await r.write("package.json", JSON.stringify({ dependencies: { next: "^15.2.1", react: "19.0.0" } }));
    const compact = await cli(r.root, "flavors");
    expect(compact.code).toBe(0);
    expect(compact.text).toContain(". · Next.js 15.2.1 · React 19.0.0");
    expect((await cli(r.root, "flavors", "--evidence")).text).toContain("dependency package.json");
    const json = JSON.parse((await cli(r.root, "flavors", "--json")).text);
    expect(json.packages[0].flavors.map((f: { id: string }) => f.id)).toEqual(["nextjs", "react"]);
  } finally {
    await r.cleanup();
  }
});

test("repo map carries compact flavor and framework summaries", async () => {
  const r = await makeTempRepo("cairn-flavor-map-");
  const g = openGraph(r.root);
  try {
    await r.write("package.json", JSON.stringify({ dependencies: { next: "15.2.1", react: "19.0.0" } }));
    await r.write("app/page.tsx", "export default function Page() { return <main/> }");
    await r.write("proxy.ts", "export function proxy() {}");
    await r.write("schema.graphql", "query GetUser { user { id } }");
    await indexRepo(g);
    const text = repoMap(g, { budget: 400 }).text;
    expect(text).toContain("flavors: GraphQL [schema] · Next.js 15.2.1 [app-router] · React 19.0.0");
    expect(text).toContain("framework: pages 1 · proxies 1 · operations 1");
  } finally {
    g.close();
    await r.cleanup();
  }
});

test("token estimates: ~4 chars per token, compact and full forms", () => {
  expect(estimateTokens("abcd")).toBe(1);
  expect(estimateTokens("abcde")).toBe(2);
  expect(fmtTokens(240)).toBe("240");
  expect(fmtTokens(1900)).toBe("1.9k");
  expect(fmtTokens(12345)).toBe("12k");
  expect(fmtInt(3812)).toBe("3,812");
});

test("outline of a TypeScript file matches the spec §4 shape", async () => {
  expect((await cli(repo.root, "outline", "src/auth/login.ts")).text).toBe(
    lines(
      "src/auth/login.ts · 30 lines · outline ~55 tok (full ~189)",
      "@f0daw export function validate(user: User): boolean { … 4 lines }",
      "@twtp1 export function login(user: User, opts: LoginOpts = {}): Session { … 9 lines }",
      "@5kx7a export const logout = (token: string): void => { … 4 lines }",
    ),
  );
  expect((await cli(repo.root, "outline", "src/auth/store.ts")).text).toBe(
    lines(
      "src/auth/store.ts · 23 lines · outline ~53 tok (full ~112)",
      "@atvdc export class SessionStore {",
      "  @rtj1r get(id: string): Session | undefined { … 3 lines }",
      "  @f5zfk set(session: Session): void { … 3 lines }",
      "  @8czjn clear(): void { … 3 lines }",
      "}",
      "@hwz8t export const store",
    ),
  );
});

test("outlines of Go, Python and interface files", async () => {
  expect((await cli(repo.root, "outline", "go/greeter/greeter.go")).text).toBe(
    lines(
      "go/greeter/greeter.go · 24 lines · outline ~46 tok (full ~111)",
      "@bpayd type Greeter struct {",
      "  @jyk4t func (g *Greeter) Greet(name string) string { … 6 lines }",
      "}",
      "@tss37 type Speaker interface { … 3 lines }",
      "@b32tr func New() *Greeter { … 3 lines }",
    ),
  );
  expect((await cli(repo.root, "outline", "py/app/models.py")).text).toBe(
    lines(
      "py/app/models.py · 15 lines · outline ~38 tok (full ~74)",
      "@x1xqa DEFAULT_GREETING",
      "@hxw2p class Person:",
      "  @36256 def __init__(self, name): … 2 lines",
      "  @sb2xg def greet(self, greeting=DEFAULT_GREETING): … 4 lines",
    ),
  );
  expect((await cli(repo.root, "outline", "src/auth/types.ts")).text).toBe(
    lines(
      "src/auth/types.ts · 20 lines · outline ~56 tok (full ~64)",
      "@rxqer export interface User { … 4 lines }",
      "@89nj2 export interface LoginOpts { … 3 lines }",
      "@sn2v2 export interface Session { … 4 lines }",
      '@3nkhn export type Role = "admin" | "member"',
      "@5j8g6 export enum Status { … 4 lines }",
    ),
  );
});

test("document and data outlines are compact and do not invent source prefixes or braces", async () => {
  expect((await cli(repo.root, "outline", "README.md")).text).toBe(
    lines("README.md · 8 lines · outline ~4 tok (full ~91)", "@bweb9 # mini"),
  );
  const json = (await cli(repo.root, "outline", "package.json")).text;
  expect(json).toContain("@4zg4z bin");
  expect(json).toContain("@v1gk6 scripts");
  expect(json).not.toContain('" bin');
  expect(json).not.toContain(" { …");
});

test("structural outlines retain nested sections, keys, elements and properties", async () => {
  const nested = await makeTempRepo("cairn-outline-structural-");
  const nestedGraph = openGraph(nested.root);
  try {
    await nested.write("README.md", "# Guide\n## Install\ntext\n");
    await nested.write("data.json", '{"outer":{"inner":{"leaf":true}}}');
    await nested.write("index.html", '<main id="app"><section id="body"></section></main>');
    await nested.write("site.css", ":root { --accent: red; }");
    await indexRepo(nestedGraph);
    expect((await cli(nested.root, "outline", "README.md", "--no-refresh")).text).toContain("  @");
    expect((await cli(nested.root, "outline", "data.json", "--no-refresh")).text).toContain("  @");
    expect((await cli(nested.root, "outline", "index.html", "--no-refresh")).text).toContain("  @");
    expect((await cli(nested.root, "outline", "site.css", "--no-refresh")).text).toContain("  @");
  } finally {
    nestedGraph.close();
    await nested.cleanup();
  }
});

test("directory outline: header with totals, files in path order, files without symbols skipped", async () => {
  const text = (await cli(repo.root, "outline", "src/auth/")).text;
  const parts = text.split("\n\n");
  expect(parts[0]).toBe("src/auth/ · 3 files · outline ~164 tok (full ~365)");
  expect(parts.slice(1).map((p) => p.split(" · ")[0])).toEqual(["src/auth/login.ts", "src/auth/store.ts", "src/auth/types.ts"]);
  // Supported documentation files participate in explicit outlines.
  const root = outline(graph, ".")!;
  expect(root.files.some((f) => f.path === "README.md")).toBe(true);
  expect(root.files.some((f) => f.path === "src/cli.ts")).toBe(true);
});

test("outline accepts ./ and absolute paths, and reports unknown paths", async () => {
  const a = await cli(repo.root, "outline", "src/auth/login.ts");
  expect((await cli(repo.root, "outline", "./src/auth/login.ts")).text).toBe(a.text);
  expect((await cli(repo.root, "outline", `${repo.root}/src/auth/login.ts`)).text).toBe(a.text);
  const errors: string[] = [];
  const orig = console.error;
  console.error = (...x: unknown[]) => void errors.push(x.join(" "));
  try {
    expect((await cli(repo.root, "outline", "nope/none.ts")).code).toBe(1);
    expect((await cli(repo.root, "outline")).code).toBe(2);
  } finally {
    console.error = orig;
  }
  expect(errors[0]).toContain("nothing indexed at 'nope/none.ts'");
});

test("the ladder: L0 name and location, L1 signature, L2 outline with doc, L3 source with doc comment", async () => {
  expect((await cli(repo.root, "show", "validate", "--level", "0")).text).toBe("@f0daw fn validate  src/auth/login.ts:9");
  expect((await cli(repo.root, "show", "validate", "--level", "1")).text).toBe("@f0daw fn validate(user: User): boolean  src/auth/login.ts:9");
  expect((await cli(repo.root, "show", "@atvdc", "--level", "2")).text).toBe(
    lines(
      "@atvdc class SessionStore  src/auth/store.ts:7-21",
      "  @atvdc export class SessionStore {",
      "    doc: In-memory session storage.",
      "    @rtj1r get(id: string): Session | undefined { … 3 lines }",
      "    @f5zfk set(session: Session): void { … 3 lines }",
      "    @8czjn clear(): void { … 3 lines }",
      "  }",
    ),
  );
  expect((await cli(repo.root, "show", "login")).text).toBe(
    lines(
      "@twtp1 fn login  src/auth/login.ts:14-25",
      "/**",
      " * Log a user in and remember the session.",
      " */",
      "export function login(user: User, opts: LoginOpts = {}): Session {",
      "  if (!validate(user)) {",
      '    throw new Error("invalid user");',
      "  }",
      '  const token = `${formatName(user.name)}-${opts.remember ? "long" : "short"}`;',
      "  const session: Session = { token, user };",
      "  store.set(session);",
      "  return session;",
      "}",
    ),
  );
  expect((await cli(repo.root, "show", "src/auth/store.ts#SessionStore.get", "--lines")).text).toBe(
    lines("@rtj1r method SessionStore.get  src/auth/store.ts:10-12", "10|   get(id: string): Session | undefined {", "11|     return this.sessions.get(id);", "12|   }"),
  );
});

test("show: several handles, --json, unknown and ambiguous references", async () => {
  const two = await cli(repo.root, "show", "@f0daw", "@5kx7a", "--level", "1");
  expect(two.text).toBe(lines("@f0daw fn validate(user: User): boolean  src/auth/login.ts:9", "", "@5kx7a fn logout(token: string): void  src/auth/login.ts:27"));
  const json = JSON.parse((await cli(repo.root, "show", "@f0daw", "--json")).text);
  expect(json[0]).toMatchObject({ handle: "@f0daw", path: "src/auth/login.ts", startLine: 9, endLine: 12, level: 3 });
  expect(json[0].tokens).toBe(estimateTokens(json[0].text));
  const errors: string[] = [];
  const orig = console.error;
  console.error = (...x: unknown[]) => void errors.push(x.join(" "));
  try {
    expect((await cli(repo.root, "show", "nonesuch")).code).toBe(1);
    expect((await cli(repo.root, "show", "@f0daw", "--level", "9")).code).toBe(2);
    expect((await cli(repo.root, "show")).code).toBe(2);
  } finally {
    console.error = orig;
  }
  expect(errors[0]).toContain("no symbol matches 'nonesuch'");
});

test("notes ride along in outlines and L1+, and are flagged ~stale after the body changes", async () => {
  const sym = graph.db.query<{ handle: string; body_hash: string }, []>("SELECT handle, body_hash FROM symbols WHERE qualname = 'login'").get()!;
  graph.db.query("INSERT INTO notes (handle, text, author, created_ts, body_hash_at) VALUES (?, ?, '', 0, ?)").run(sym.handle, "retries twice on 503\nthe IdP drops the first call", sym.body_hash);
  const fresh = (await cli(repo.root, "outline", "src/auth/login.ts", "--no-refresh")).text.split("\n");
  expect(fresh[2]).toBe("@twtp1 export function login(user: User, opts: LoginOpts = {}): Session { … 9 lines }");
  expect(fresh[3]).toBe("  note: retries twice on 503 the IdP drops the first call");
  expect((await cli(repo.root, "show", "login", "--level", "1", "--no-refresh")).text).toContain("\n  note: retries twice");
  expect((await cli(repo.root, "show", "login", "--level", "0", "--no-refresh")).text).not.toContain("note");
  graph.db.query("UPDATE notes SET body_hash_at = 'old'").run();
  expect((await cli(repo.root, "outline", "src/auth/login.ts", "--no-refresh")).text).toContain("  note ~stale: retries twice");
  graph.db.query("DELETE FROM notes").run();
});

test("repo map: entry points, directories by centrality, L1 lines, within budget, exact golden", async () => {
  const map = repoMap(graph, { budget: 400 });
  expect(map.text).toBe(
    lines(
      "repo map · ~362/400 tok · 23 files · 25 symbols · epoch 1",
      "",
      "entry: go/cmd/main.go · py/app/service.py · src/cli.ts",
      "",
      "go/greeter/ (1 file)",
      "  @bpayd type Greeter struct  greeter.go:4",
      "  @tss37 type Speaker interface  greeter.go:9",
      "  @b32tr fn New() *Greeter  greeter.go:14",
      "",
      "py/app/ (3 files)",
      "  @x1xqa const DEFAULT_GREETING  models.py:3",
      "  @hxw2p class Person  models.py:6",
      "  @h358j fn make_person(name)  service.py:5",
      "  @mss1x fn greet_all(names)  service.py:10",
      "",
      "src/ (2 files)",
      "  @eqdyv fn main(argv: string[]): number  cli.ts:3",
      "",
      "src/auth/ (3 files)",
      "  @f0daw fn validate(user: User): boolean  login.ts:9",
      "  @twtp1 fn login(user: User, opts: LoginOpts = {}): Session  login.ts:17",
      "  @5kx7a fn logout(token: string): void  login.ts:27",
      "  @atvdc class SessionStore  store.ts:7",
      "  @hwz8t const store  store.ts:23",
      "  @rxqer interface User  types.ts:1",
      "  @89nj2 interface LoginOpts  types.ts:6",
      "  @sn2v2 interface Session  types.ts:10",
      '  @3nkhn type Role = "admin" | "member"  types.ts:15',
      "  @5j8g6 enum Status  types.ts:17",
      "",
      "src/core/ (2 files)",
      "  @pn9r1 fn ping(n: number): number  a.ts:3",
      "  @9yjew fn pong(n: number): number  b.ts:3",
      "",
      "src/legacy/ (1 file)",
      "  @w1xq7 fn resolveInRoot(...parts)  helper.js:4",
      "",
      "src/ui/ (1 file)",
      "  @f4k2d interface ButtonProps  Button.tsx:3",
      "  @zehas fn Button({ label, onClick }: ButtonProps)  Button.tsx:8",
      "",
      "src/util/ (1 file)",
      "  @b0q5q fn formatName(name: string): string  format.ts:3",
      "  @q7vsy fn unusedHelper(value: number): number  format.ts:7",
    ),
  );
  expect(map.tokens).toBe(estimateTokens(map.text));
  // Tests are not part of the map; methods are folded into their class.
  expect(map.text).not.toContain("testLogin");
  expect(map.text).not.toContain("SessionStore.get");
});

test("repo map never exceeds its budget and keeps the most central symbols first", () => {
  let previous = 0;
  for (const budget of [20, 60, 120, 200, 300, 500, 1500]) {
    const map = repoMap(graph, { budget });
    expect(map.tokens).toBeLessThanOrEqual(budget);
    expect(map.symbols.length).toBeGreaterThanOrEqual(previous);
    previous = map.symbols.length;
  }
  const small = repoMap(graph, { budget: 150 });
  expect(small.symbols.length).toBeGreaterThan(0);
  // Every symbol that made the small map is also in the larger one.
  const large = new Set(repoMap(graph, { budget: 500 }).symbols.map((s) => s.handle));
  for (const s of small.symbols) expect(large.has(s.handle)).toBe(true);
});

test("output is byte-identical across runs, across fresh indexes, and after a no-op refresh", async () => {
  const other = await fixtureWithHistory();
  try {
    const commands: string[][] = [
      ["outline", "src/auth"],
      ["outline", "."],
      ["show", "@twtp1", "--level", "2"],
      ["show", "@atvdc", "--lines"],
      ["map", "--budget", "600"],
      ["context", "fix login retries in src/auth/login.ts", "--budget", "500"],
    ];
    for (const c of commands) {
      const a = await cli(repo.root, ...c);
      expect((await cli(repo.root, ...c)).text).toBe(a.text);
      expect((await cli(other.root, ...c)).text).toBe(a.text);
    }
  } finally {
    await other.cleanup();
  }
});

test("--json for map and outline carries the text and estimates", async () => {
  const m = JSON.parse((await cli(repo.root, "map", "--budget", "300", "--json")).text);
  expect(m.text.startsWith("repo map · ~")).toBe(true);
  expect(m.tokens).toBeLessThanOrEqual(300);
  expect(m.entries).toEqual(["go/cmd/main.go", "py/app/service.py", "src/cli.ts"]);
  const o = JSON.parse((await cli(repo.root, "outline", "src/auth/store.ts", "--json")).text);
  expect(o.files[0]).toMatchObject({ path: "src/auth/store.ts", lines: 23, outlineTokens: 53, fullTokens: 112 });
});
