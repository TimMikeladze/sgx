import { afterAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FIXTURE_MINI } from "../../test/helpers/repo.ts";
import { detectLanguage } from "./lang.ts";
import { parseFile } from "./parse.ts";
import { ParsePool, parseFiles } from "./pool.ts";
import { languageDefinition } from "./registry.ts";
import type { ParseResult } from "./types.ts";

const fixture = (path: string): Promise<ParseResult> => parseFile({ path, absPath: join(FIXTURE_MINI, path) });
const src = (path: string, source: string): Promise<ParseResult> => parseFile({ path, source });
const names = (r: ParseResult): string[] => r.symbols.map((s) => `${s.kind} ${s.qualname || "<module>"}`);
const calls = (r: ParseResult, from: string): string[] =>
  r.refs.filter((x) => x.kind === "call" && (r.symbols[x.from]!.qualname || "<module>") === from).map((x) => (x.memberOf ? `${x.memberOf}.${x.name}` : x.name));

test("language detection by extension", () => {
  expect(detectLanguage("a/b.ts")).toBe("typescript");
  expect(detectLanguage("a/b.MTS")).toBe("typescript");
  expect(detectLanguage("a/B.tsx")).toBe("tsx");
  expect(detectLanguage("x.jsx")).toBe("javascript");
  expect(detectLanguage("x.cjs")).toBe("javascript");
  expect(detectLanguage("x.py")).toBe("python");
  expect(detectLanguage("x.go")).toBe("go");
  expect(detectLanguage("x.RS")).toBe("rust");
  expect(detectLanguage("README.md")).toBe("markdown");
  expect(detectLanguage("Makefile")).toBeNull();
  expect(detectLanguage(".ts")).toBeNull();
  expect(detectLanguage("dir.ts/file")).toBeNull();
});

test("language definitions own extension and parser metadata", () => {
  expect(languageDefinition("typescript")).toMatchObject({
    extensions: [".ts", ".mts", ".cts"],
    resolver: "ecma",
    exportPolicy: "explicit",
    outlineStyle: "braces",
  });
  expect(languageDefinition("python")).toMatchObject({ extensions: [".py", ".pyi"], resolver: "python", outlineStyle: "indent" });
  expect(languageDefinition("go")).toMatchObject({ extensions: [".go"], resolver: "go", exportPolicy: "public" });
});

test("GraphQL emits schema, field, operation, fragment, and reference records", async () => {
  const r = await parseFile({ path: "schema.graphql", source: `
    type User { id: ID! name: String! }
    type Query { user(id: ID!): User }
    query GetUser { user(id: "1") { ...UserFields } }
    fragment UserFields on User { id name }
  ` });
  expect(r.status).toBe("ok");
  expect(r.symbols.map((s) => `${s.kind}:${s.qualname}`)).toEqual([
    "module:", "type:User", "field:User.id", "field:User.name",
    "type:Query", "field:Query.user", "operation:GetUser", "fragment:UserFields",
  ]);
  expect(r.refs.map((x) => `${x.kind}:${x.name}`)).toContain("reference:UserFields");
  expect(r.refs.map((x) => `${x.kind}:${x.name}`)).toContain("reference:User");
});

test("GraphQL preserves declarations before malformed input", async () => {
  const r = await parseFile({ path: "broken.gql", source: "type User { id: ID! }\nquery Broken { user { id" });
  expect(r.status).toBe("partial");
  expect(r.symbols.map((s) => s.qualname)).toContain("User");
  expect(r.symbols.map((s) => s.qualname)).toContain("Broken");
});

describe("fixture: TypeScript", () => {
  test("login.ts symbols, doc, signature, complexity", async () => {
    const r = await fixture("src/auth/login.ts");
    expect(r.status).toBe("ok");
    expect(r.lang).toBe("typescript");
    expect(names(r)).toEqual(["module <module>", "function validate", "function login", "function logout"]);
    const login = r.symbols.find((s) => s.name === "login" && s.kind === "function")!;
    expect(login.signature).toBe("login(user: User, opts: LoginOpts = {}): Session");
    expect(login.doc).toBe("Log a user in and remember the session.");
    expect(login.exported).toBe(true);
    expect(login.complexity).toBe(3);
    expect(login.startLine).toBe(14);
    expect(login.endLine).toBe(22);
    expect(login.parent).toBe(0);
    expect(r.symbols.find((s) => s.name === "logout")!.signature).toBe("logout(token: string): void");
    expect(r.symbols.find((s) => s.name === "validate")!.doc).toBe("Reject users without a name.");
  });

  test("imports and calls", async () => {
    const r = await fixture("src/auth/login.ts");
    expect(r.imports.map((i) => [i.source, i.kind, i.typeOnly, i.bindings.map((b) => b.imported)])).toEqual([
      ["./store.ts", "static", false, ["store"]],
      ["../util/format.ts", "static", false, ["formatName"]],
      ["./types.ts", "static", true, ["LoginOpts", "Session", "User"]],
    ]);
    expect(calls(r, "login")).toEqual(["validate", "Error", "formatName", "store.set"]);
    expect(calls(r, "logout")).toEqual(["store.clear"]);
    const importRefs = r.refs.filter((x) => x.kind === "import");
    expect(importRefs.map((x) => `${x.importSource}:${x.name}`)).toContain("./store.ts:store");
  });

  test("class, members, qualified names, parent links", async () => {
    const r = await fixture("src/auth/store.ts");
    expect(names(r)).toEqual([
      "module <module>", "class SessionStore", "method SessionStore.get", "method SessionStore.set", "method SessionStore.clear", "const store",
    ]);
    const cls = r.symbols[1]!;
    expect(cls.doc).toBe("In-memory session storage.");
    expect(cls.signature).toBe("class SessionStore");
    expect(r.symbols[2]!.parent).toBe(1);
    expect(r.symbols[2]!.signature).toBe("get(id: string): Session | undefined");
    expect(calls(r, "SessionStore.get")).toEqual(["this.sessions.get"]);
    expect(calls(r, "store")).toEqual(["SessionStore"]);
  });

  test("interfaces, type aliases, enums", async () => {
    const r = await fixture("src/auth/types.ts");
    expect(names(r)).toEqual(["module <module>", "interface User", "interface LoginOpts", "interface Session", "type Role", "enum Status"]);
    expect(r.symbols.find((s) => s.name === "Role")!.signature).toBe('type Role = "admin" | "member"');
    expect(r.refs.some((x) => x.kind === "reference" && x.name === "User" && r.symbols[x.from]!.name === "Session")).toBe(true);
  });

  test("re-exports and entry point", async () => {
    const idx = await fixture("src/index.ts");
    expect(idx.imports.map((i) => [i.source, i.kind])).toEqual([
      ["./auth/login.ts", "reexport"], ["./auth/store.ts", "reexport"], ["./auth/types.ts", "reexport"],
    ]);
    expect(idx.imports[2]!.typeOnly).toBe(true);
    expect((await fixture("src/cli.ts")).entry).toBe(true);
    expect(idx.entry).toBe(false);
  });

  test("cycle files import each other", async () => {
    const a = await fixture("src/core/a.ts");
    const b = await fixture("src/core/b.ts");
    expect(a.imports[0]!.source).toBe("./b.ts");
    expect(b.imports[0]!.source).toBe("./a.ts");
    expect(calls(a, "ping")).toEqual(["pong"]);
  });

  test("test files carry calls from test functions", async () => {
    const r = await fixture("tests/login.ts");
    expect(calls(r, "testLogin")).toContain("login");
    expect(calls(r, "testLogin")).toContain("validate");
  });
});

describe("Rust", () => {
  test("symbols, docs, use imports, calls, impl methods and tests", async () => {
    const r = await src("src/lib.rs", `//! Account crate.
pub mod model;
use crate::model::{User, Role as UserRole};
pub type Id = u64;
pub const LIMIT: usize = 3;
pub enum Role { Admin, User }
/// Stored account.
pub struct Account { pub id: Id }
pub trait Save { fn save(&self) -> bool; }
impl Save for Account {
    pub fn save(&self) -> bool { helper(self.id); Self::new(); true }
}
#[test]
fn works() { assert!(true); }
`);
    expect(r.status).toBe("ok");
    expect(r.lang).toBe("rust");
    expect(names(r)).toEqual([
      "module <module>", "namespace model", "type Id", "const LIMIT", "enum Role", "struct Account",
      "interface Save", "method Save.save", "method Account.save", "function works",
    ]);
    expect(r.symbols.find((s) => s.qualname === "Account")!.doc).toBe("Stored account.");
    expect(r.imports).toEqual([
      { source: "model", kind: "static", typeOnly: false, line: 2, bindings: [{ imported: "*", local: "model" }] },
      { source: "crate::model", kind: "static", typeOnly: false, line: 3, bindings: [{ imported: "User", local: "User" }, { imported: "Role", local: "UserRole" }] },
    ]);
    // A path call keeps its `::`, so the resolver never reads `Self` as a variable.
    expect(calls(r, "Account.save")).toEqual(["helper", "Self::.new"]);
    expect(r.tests.map((t) => `${t.kind}:${t.name}`)).toEqual(["test:works"]);
  });
});

describe("bundled code languages", () => {
  const cases = [
    {
      path: "Service.cs",
      source: `using App.Core;\nnamespace Demo;\npublic record User(int Id);\npublic interface IService { void Run(); }\npublic class Service : IService { public void Run() { Helper.Go(); } }\n`,
      lang: "csharp",
      symbols: ["module <module>", "namespace Demo", "class User", "interface IService", "method IService.Run", "class Service", "method Service.Run"],
      imports: ["App.Core"],
      calls: ["Helper.Go"],
    },
    {
      path: "Service.java",
      source: `package demo;\nimport app.Core;\npublic record User(int id) {}\ninterface IService { void run(); }\nclass Service implements IService { public void run() { Core.go(); } }\n`,
      lang: "java",
      symbols: ["module <module>", "class User", "interface IService", "method IService.run", "class Service", "method Service.run"],
      imports: ["app.Core"],
      calls: ["Core.go"],
    },
    {
      path: "service.php",
      source: `<?php\nnamespace App;\nuse Lib\\Tool;\nfunction run(): void { Tool::go(); }\nclass User { public function save(): void {} }\n`,
      lang: "php",
      symbols: ["module <module>", "namespace App", "function run", "class User", "method User.save"],
      imports: ["Lib\\Tool"],
      calls: ["Tool.go"],
    },
    {
      path: "service.rb",
      source: `require_relative "tool"\nmodule App\n  class User\n    def save(x)\n      Tool.go(x)\n    end\n  end\nend\n`,
      lang: "ruby",
      symbols: ["module <module>", "namespace App", "class App.User", "method App.User.save"],
      imports: ["tool"],
      calls: ["Tool.go"],
    },
  ] as const;

  for (const c of cases) test(`${c.lang} declarations, imports and calls`, async () => {
    const r = await src(c.path, c.source);
    expect(r.status).toBe("ok");
    expect(r.lang).toBe(c.lang);
    expect(names(r)).toEqual([...c.symbols]);
    expect(r.imports.map((i) => i.source)).toEqual([...c.imports]);
    expect(r.refs.filter((x) => x.kind === "call").map((x) => x.memberOf ? `${x.memberOf}.${x.name}` : x.name)).toEqual([...c.calls]);
  });

  test("Java and C# visibility is determined by declaration modifiers, not private children", async () => {
    for (const [path, source] of [
      ["User.java", "public class User { private int id; public void run() {} }"],
      ["User.cs", "public class User { private int id; public void Run() {} }"],
    ] as const) {
      const r = await src(path, source);
      expect(r.symbols.find((s) => s.name === "User" && s.kind === "class")?.exported).toBe(true);
    }
  });
});

describe("structural text languages", () => {
  test("Lua and Racket expose definitions and local imports", async () => {
    const lua = await src("app.lua", `local util = require("util")\nlocal function helper(x) return x end\nfunction App.run(x) return helper(x) end\n`);
    expect(lua.status).toBe("ok");
    expect(names(lua)).toEqual(["module <module>", "function helper", "function App.run"]);
    expect(lua.imports.map((x) => x.source)).toEqual(["util"]);
    expect(calls(lua, "App.run")).toEqual(["helper"]);

    const racket = await src("main.rkt", `#lang racket\n(require "util.rkt")\n(provide greet)\n(struct user (name))\n(define (greet name) (helper name))\n`);
    expect(racket.status).toBe("ok");
    expect(names(racket)).toEqual(["module <module>", "struct user", "function greet"]);
    expect(racket.imports.map((x) => x.source)).toEqual(["util.rkt"]);
    expect(calls(racket, "greet")).toEqual(["helper"]);
  });

  test("JSON and YAML index container paths, scalar values near the top, and local references", async () => {
    const json = await src("package.json", `{"name":"demo","scripts":{"build":"bun build"},"config":{"$ref":"./base.json"}}`);
    expect(json.status).toBe("ok");
    expect(names(json)).toEqual(["module <module>", "key scripts", "key config"]);
    expect(json.imports.map((x) => x.source)).toEqual(["./base.json"]);

    const yaml = await src("workflow.yaml", `name: demo\njobs:\n  build:\n    steps:\n      - uses: actions/checkout@v4\nschema:\n  $ref: ./schema.yaml\n`);
    expect(yaml.status).toBe("ok");
    // `name: demo` is the kind of value people search a manifest for; `- uses:` is a sequence item,
    // and anything below two levels of nesting is left out on purpose.
    expect(names(yaml)).toEqual(["module <module>", "key name", "key jobs", "key jobs.build", "key jobs.build.steps", "key schema"]);
    expect(yaml.imports.map((x) => x.source)).toEqual(["./schema.yaml"]);
  });

  test("Markdown and HTML expose addressable regions and links", async () => {
    const md = await src("README.md", `# Guide\n\n## Install\n\nSee [API](./api.md).\n`);
    expect(md.status).toBe("ok");
    expect(names(md)).toEqual(["module <module>", "section Guide", "section Guide.Install"]);
    expect(md.imports.map((x) => x.source)).toEqual(["./api.md"]);

    const html = await src("index.html", `<main id="app"><template id="row"></template><my-card hx-get="/cards"></my-card></main><form id="search" action="./search.html" hx-post="/search" hx-target="#result"></form><script src="./app.js"></script><link rel="stylesheet" href="./site.css">`);
    expect(html.status).toBe("ok");
    expect(names(html)).toEqual(["module <module>", "element #app", "element #app.#row", "element #app.my-card", "element #search"]);
    expect(html.imports.map((x) => x.source)).toEqual(["./search.html", "./app.js", "./site.css"]);
    expect(html.refs.filter((x) => x.kind === "reference").map((x) => x.name)).toEqual(["GET /cards", "POST /search", "#result"]);
  });

  test("CSS exposes selectors, custom properties, keyframes, imports and var references", async () => {
    const css = await src("site.css", `@import "./theme.css";\n:root { --accent: red; }\n.card:hover { color: var(--accent); }\n@keyframes spin { to { transform: rotate(1turn); } }\n`);
    expect(css.status).toBe("ok");
    expect(names(css)).toEqual(["module <module>", "selector :root", "property :root.--accent", "selector .card:hover", "selector @keyframes spin"]);
    expect(css.imports.map((x) => x.source)).toEqual(["./theme.css"]);
    expect(css.refs.filter((x) => x.kind === "reference").map((x) => x.name)).toEqual(["--accent"]);
  });

  test("text extraction keeps UTF-8 offsets and malformed JSON degrades to partial", async () => {
    const md = await src("unicode.md", `# Café\n`);
    const heading = md.symbols[1]!;
    expect(Buffer.byteLength(`# Café`)).toBe(7);
    expect([heading.startByte, heading.endByte]).toEqual([0, Buffer.byteLength("# Café\n")]);
    const bad = await src("bad.json", `{"ok": {}, "broken": `);
    expect(bad.status).toBe("partial");
    expect(names(bad)).toContain("key ok");
  });

  test("document regions retain their bodies and references belong to their containing region", async () => {
    const mdSource = `# A\nbody A [one](one.md)\n\n# B\nbody B [two](two.md)\n`;
    const md = await src("README.md", mdSource);
    expect(md.symbols.slice(1).map((s) => mdSource.slice(s.startByte, s.endByte))).toEqual([
      "# A\nbody A [one](one.md)\n",
      "# B\nbody B [two](two.md)\n",
    ]);
    expect(md.refs.filter((r) => r.kind === "import").map((r) => md.symbols[r.from]!.name)).toEqual(["A", "B"]);

    const yamlSource = "jobs:\n  build:\n    command: test\nnext: value\n";
    const yaml = await src("workflow.yaml", yamlSource);
    expect(yamlSource.slice(yaml.symbols.find((s) => s.name === "jobs")!.startByte, yaml.symbols.find((s) => s.name === "jobs")!.endByte)).toContain("command: test");

    const htmlSource = '<main id="app"><p>body</p></main>';
    const html = await src("index.html", htmlSource);
    const main = html.symbols.find((s) => s.name === "#app")!;
    expect(htmlSource.slice(main.startByte, main.endByte)).toBe(htmlSource);
  });

  test("ordinary local resource paths are imported and external paths are ignored", async () => {
    const html = await src("index.html", '<script src="app.js"></script><link href="styles/site.css"><a href="guide.html">guide</a><a href="https://example.com/x">external</a><a href="#top">top</a>');
    expect(html.imports.map((x) => x.source)).toEqual(["app.js", "styles/site.css", "guide.html"]);
    const json = await src("schema.json", '{"local":{"$ref":"defs.json#/Thing"},"external":{"$ref":"https://example.com/schema.json"}}');
    expect(json.imports.map((x) => x.source)).toEqual(["defs.json#/Thing"]);
    const yaml = await src("schema.yaml", "local:\n  $ref: 'defs.yaml#/Thing'\nexternal:\n  $ref: https://example.com/schema.yaml\n");
    expect(yaml.imports.map((x) => x.source)).toEqual(["defs.yaml#/Thing"]);
  });

  test("malformed JSON strings and trailing Racket forms preserve recoverable symbols", async () => {
    const json = await src("bad.json", String.raw`{"ok":{}, "\q": {}}`);
    expect(json.status).toBe("partial");
    expect(names(json)).toContain("key ok");
    const racket = await src("bad.rkt", "(define (ok) 1)\n(define (bad)");
    expect(racket.status).toBe("partial");
    expect(names(racket)).toContain("function ok");
    expect((await src("bad-bracket.rkt", "(define (ok) 1)\n[")).status).toBe("partial");
  });

  test("Lua functions include nested blocks and nested function bodies", async () => {
    const source = `function outer(x)\n  if x then\n    local function inner()\n      ping()\n    end\n    inner()\n  end\n  pong()\nend\n`;
    const lua = await src("nested.lua", source);
    const outer = lua.symbols.find((s) => s.name === "outer")!;
    expect(source.slice(outer.startByte, outer.endByte)).toContain("pong()");
    expect(names(lua)).toContain("function outer.inner");
    expect(calls(lua, "outer")).toEqual(["inner", "pong"]);
    expect(calls(lua, "outer.inner")).toEqual(["ping"]);
  });
});

describe("fixture: TSX, JS, Python, Go", () => {
  test("tsx component and JSX references", async () => {
    const r = await fixture("src/ui/Button.tsx");
    expect(r.lang).toBe("tsx");
    expect(names(r)).toEqual(["module <module>", "interface ButtonProps", "function Button"]);
    expect(calls(r, "Button")).toEqual(["formatName"]);
    const jsx = await src("a.tsx", "import { Card } from './card';\nexport const A = () => <Card title=\"x\"><b>hi</b></Card>;\n");
    expect(jsx.status).toBe("ok");
    expect(jsx.refs.some((x) => x.kind === "reference" && x.name === "Card")).toBe(true);
    expect(jsx.refs.some((x) => x.name === "b")).toBe(false);
  });

  test("commonjs javascript", async () => {
    const r = await fixture("src/legacy/helper.js");
    expect(r.lang).toBe("javascript");
    expect(names(r)).toEqual(["module <module>", "function resolveInRoot"]);
    expect(r.imports).toEqual([{ source: "node:path", kind: "require", typeOnly: false, line: 1, bindings: [{ imported: "*", local: "path" }] }]);
    expect(r.exports).toEqual([{ exported: "resolveInRoot", local: "resolveInRoot", line: 8 }]);
    expect(r.symbols[1]!.exported).toBe(true);
    expect(r.symbols[1]!.doc).toBe("Join path parts under the app root.");
    expect(calls(r, "resolveInRoot")).toEqual(["path.join"]);
  });

  test("python symbols, docstrings, relative imports, tests", async () => {
    const models = await fixture("py/app/models.py");
    expect(names(models)).toEqual(["module <module>", "const DEFAULT_GREETING", "class Person", "method Person.__init__", "method Person.greet"]);
    expect(models.symbols[0]!.doc).toBe("Data models.");
    expect(models.symbols.find((s) => s.name === "Person")!.doc).toBe("A person with a name.");
    expect(models.symbols.find((s) => s.name === "greet")!.signature).toBe("greet(self, greeting=DEFAULT_GREETING)");
    expect(models.symbols.find((s) => s.name === "greet")!.complexity).toBe(2);
    const svc = await fixture("py/app/service.py");
    expect(svc.imports).toEqual([{ source: ".models", kind: "static", typeOnly: false, line: 2, bindings: [{ imported: "Person", local: "Person" }] }]);
    expect(svc.entry).toBe(true);
    // `make_person(n).greet()`: receiver is a call result, recorded as unnameable, not dropped.
    expect(calls(svc, "greet_all")).toEqual(["?.greet", "make_person"]);
    expect(svc.symbols.find((s) => s.name === "make_person")!.doc).toBe("Build a Person.");
    const t = await fixture("py/app/service_test.py");
    expect(t.tests).toEqual([{ kind: "test", name: "test_greet_all", line: 4, symbol: 1 }]);
    expect(t.imports[0]!.source).toBe("app.service");
    const empty = await fixture("py/app/__init__.py");
    expect(names(empty)).toEqual(["module <module>"]);
  });

  test("go symbols, receivers, imports, tests", async () => {
    const g = await fixture("go/greeter/greeter.go");
    expect(names(g)).toEqual(["module <module>", "struct Greeter", "interface Speaker", "function New", "method Greeter.Greet"]);
    const m = g.symbols.find((s) => s.name === "Greet")!;
    expect(m.parent).toBe(1);
    expect(m.signature).toBe("Greet(name string) string");
    expect(m.doc).toBe("Greet returns a greeting for name.");
    expect(m.exported).toBe(true);
    expect(g.symbols.find((s) => s.name === "Greeter")!.doc).toBe("Greeter builds greetings.");
    const main = await fixture("go/cmd/main.go");
    expect(main.imports.map((i) => [i.source, i.bindings[0]!.local])).toEqual([["fmt", "fmt"], ["example.com/mini/greeter", "greeter"]]);
    expect(main.entry).toBe(true);
    // `greeter.New().Greet(...)`: the operand is a call, so the receiver is recorded as unnameable
    // rather than dropped - a member call, not a bare one (docs/resolution-precision.md).
    expect(calls(main, "main")).toEqual(["fmt.Println", "?.Greet", "greeter.New"]);
    const t = await fixture("go/greeter/greeter_test.go");
    expect(t.tests).toEqual([{ kind: "test", name: "TestGreet", line: 5, symbol: 1 }]);
  });
});

describe("extraction details", () => {
  test("byte offsets are UTF-8 and include the BOM", async () => {
    const code = "// héllo ✓\nexport function f() {}\n";
    const r = await src("a.ts", code);
    const f = r.symbols.find((s) => s.name === "f")!;
    const bytes = Buffer.from(code);
    expect(bytes.subarray(f.startByte, f.endByte).toString()).toBe("export function f() {}");
    const withBom = await src("a.ts", "﻿" + code);
    const g = withBom.symbols.find((s) => s.name === "f")!;
    expect(g.startByte).toBe(f.startByte + 3);
    expect(withBom.status).toBe("ok");
  });

  test("test markers for describe/it/test", async () => {
    const r = await src("a.test.ts", "describe('login', () => {\n  it('works', () => {});\n  test.skip('later', () => {});\n});\nx.test('no');\n");
    expect(r.tests.map((t) => [t.kind, t.name])).toEqual([["suite", "login"], ["test", "works"], ["test", "later"]]);
    // describe/it/test are markers, not call refs; `x.test('no')` is an ordinary member call.
    expect(r.refs.filter((x) => x.kind === "call").map((x) => `${x.memberOf}.${x.name}`)).toEqual(["x.test"]);
  });

  test("export lists, default exports, dynamic import, require", async () => {
    const r = await src(
      "a.ts",
      "function a() {}\nfunction b() {}\nexport { a, b as c };\nexport default function main() {}\nconst m = await import('./m.ts');\nconst { x, y: z } = require('./r');\nexport * from './all';\n",
    );
    expect(r.symbols.filter((s) => s.exported).map((s) => s.name)).toEqual(["a", "b", "main"]);
    expect(r.exports.map((e) => `${e.exported}<-${e.local}`)).toEqual(["a<-a", "c<-b", "default<-main"]);
    expect(r.imports.map((i) => [i.kind, i.source, i.bindings.map((b) => `${b.imported}:${b.local}`)])).toEqual([
      ["dynamic", "./m.ts", []], ["require", "./r", ["x:x", "y:z"]], ["reexport", "./all", ["*:null"]],
    ]);
  });

  test("extends and implements become refs", async () => {
    const r = await src("a.ts", "export class A extends B implements C, D<E> {}\nexport interface I extends J {}\n");
    expect(r.refs.filter((x) => x.kind === "extends" || x.kind === "implements").map((x) => `${x.from}:${x.kind}:${x.name}`)).toEqual([
      "1:extends:B", "1:implements:C", "1:implements:D", "2:extends:J",
    ]);
  });

  test("python from-imports, aliases, star; class bases", async () => {
    const r = await src("m.py", "import os.path as p, sys\nfrom . import y\nfrom ..pkg.mod import a as b, c\nfrom x import *\nclass A(Base, mod.Other):\n    pass\n");
    expect(r.imports.map((i) => [i.source, i.bindings.map((b) => `${b.imported}:${b.local}`).join(",")])).toEqual([
      ["os.path", "*:p"], ["sys", "*:sys"], [".", "y:y"], ["..pkg.mod", "a:b,c:c"], ["x", "*:null"],
    ]);
    expect(r.refs.filter((x) => x.kind === "extends").map((x) => (x.memberOf ? `${x.memberOf}.` : "") + x.name)).toEqual(["Base", "mod.Other"]);
  });

  test("go grouped imports, const and var blocks, generics", async () => {
    const r = await src(
      "a.go",
      'package a\n\nimport (\n\tf "fmt"\n\t"example.com/x/v2"\n)\n\nconst (\n\tMax = 3\n\tmin = 1\n)\n\nvar Default = f.Sprint(1)\n\ntype Box[T any] struct{ v T }\n\nfunc (b *Box[T]) Get() T { return b.v }\n',
    );
    expect(r.imports.map((i) => [i.source, i.bindings[0]!.local])).toEqual([["fmt", "f"], ["example.com/x/v2", "x"]]);
    expect(names(r)).toEqual(["module <module>", "const Max", "variable Default", "struct Box", "method Box.Get"]);
    expect(r.symbols.find((s) => s.name === "Get")!.parent).toBe(3);
    expect(r.symbols.find((s) => s.name === "Box")!.signature).toBe("type Box[T any] struct");
  });
});

describe("malformed input never throws", () => {
  test("empty file", async () => {
    for (const path of ["a.ts", "a.py", "a.go", "a.js", "a.tsx"]) {
      const r = await src(path, "");
      expect(r.status).toBe("ok");
      expect(names(r)).toEqual(["module <module>"]);
      expect(r.loc).toBe(0);
    }
  });

  test("unbalanced brackets give partial results", async () => {
    const r = await src("a.ts", "export function ok(a: number): number { return a }\nfunction broken( { ]] }\nexport function after() {}\n");
    expect(r.status).toBe("partial");
    expect(r.symbols.map((s) => s.name)).toContain("ok");
  });

  test("truncated file", async () => {
    const full = await fixture("src/auth/store.ts");
    const text = await Bun.file(join(FIXTURE_MINI, "src/auth/store.ts")).text();
    const r = await src("src/auth/store.ts", text.slice(0, text.indexOf("  set(session")));
    expect(r.status).toBe("partial");
    expect(names(r)).toEqual(["module <module>", "class SessionStore", "method SessionStore.get"]);
    expect(r.symbols.length).toBeLessThan(full.symbols.length);
    // Cut mid-expression the recovered tree may hold nothing usable; that is still a result.
    const midExpr = await src("src/auth/store.ts", text.slice(0, 150));
    expect(midExpr.status).toBe("partial");
    expect(midExpr.imports.length).toBe(1);
    const py = await src("a.py", "def f(x):\n    return (x +\n");
    expect(py.status).toBe("partial");
    const go = await src("a.go", "package a\nfunc F(a int) int {\n\treturn a +");
    expect(go.status).toBe("partial");
    expect(go.symbols.map((s) => s.name)).toContain("F");
  });

  test("NUL bytes are skipped as binary", async () => {
    const r = await src("a.ts", "export const a = 1;\0\0\0");
    expect(r.status).toBe("skipped");
    expect(r.skipped).toBe("binary");
    expect(r.symbols).toEqual([]);
    const dir = await mkdtemp(join(tmpdir(), "sgx-parse-"));
    try {
      await writeFile(join(dir, "b.py"), new Uint8Array([100, 101, 102, 0, 1, 2, 3, 0]));
      const disk = await parseFile({ path: "b.py", absPath: join(dir, "b.py") });
      expect(disk.skipped).toBe("binary");
      const missing = await parseFile({ path: "gone.py", absPath: join(dir, "gone.py") });
      expect(missing.status).toBe("skipped");
      expect(missing.skipped).toBe("unreadable");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("BOM is stripped and parsing is clean", async () => {
    const r = await src("a.ts", "﻿export function f(): void {}\n");
    expect(r.status).toBe("ok");
    expect(r.symbols[1]!.name).toBe("f");
    const dir = await mkdtemp(join(tmpdir(), "sgx-parse-"));
    try {
      await writeFile(join(dir, "a.py"), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('"""Doc."""\ndef f(): pass\n')]));
      const disk = await parseFile({ path: "a.py", absPath: join(dir, "a.py") });
      expect(disk.status).toBe("ok");
      expect(disk.symbols[0]!.doc).toBe("Doc.");
      expect(disk.size).toBe(3 + '"""Doc."""\ndef f(): pass\n'.length);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("stray markup in a .ts file", async () => {
    const r = await src("a.ts", "export function real() { return 1 }\n<!DOCTYPE html>\n<html><body><h1>Hi</h1></body></html>\n");
    expect(r.status).toBe("partial");
    expect(r.symbols.map((s) => s.name)).toContain("real");
    const leading = await src("c.ts", "<!DOCTYPE html>\n<html><body><h1>Hi</h1></body></html>\nexport function real() { return 1 }\n");
    expect(leading.status).toBe("partial");
    const md = await src("b.ts", "# Title\n\nSome *markdown* here\n```ts\nconst x = 1\n```\n");
    expect(["partial", "ok"]).toContain(md.status);
  });

  test("unknown extension and oversized files are skipped", async () => {
    const r = await src("notes.txt", "hello");
    expect(r.status).toBe("skipped");
    expect(r.skipped).toBe("unsupported-language");
    expect(r.lang).toBeNull();
    const big = await src("big.ts", "x".repeat(1_000_001));
    expect(big.skipped).toBe("too-large");
  });

  test("hostile nesting and garbage do not throw", async () => {
    const deep = "const a = " + "(".repeat(5000) + "1" + ")".repeat(5000) + ";\n";
    expect(["ok", "partial", "skipped"]).toContain((await src("deep.ts", deep)).status);
    const chain = "a" + ".b".repeat(3000) + "();\n";
    expect(["ok", "partial", "skipped"]).toContain((await src("chain.js", chain)).status);
    const garbage = Buffer.from(Array.from({ length: 4000 }, (_, i) => 32 + ((i * 7919) % 90))).toString("latin1");
    for (const p of ["g.ts", "g.py", "g.go", "g.tsx", "g.js"]) expect(["ok", "partial", "skipped"]).toContain((await src(p, garbage)).status);
  });
});

describe("worker pool", () => {
  const pool = new ParsePool(2);
  afterAll(() => pool.close());

  test("parses batches in request order and matches inline results", async () => {
    const paths = ["src/auth/login.ts", "src/auth/store.ts", "py/app/service.py", "go/greeter/greeter.go", "README.md", "src/ui/Button.tsx"];
    const reqs = paths.flatMap((p) => Array.from({ length: 10 }, () => ({ path: p, absPath: join(FIXTURE_MINI, p) })));
    const viaPool = await pool.parse(reqs);
    expect(viaPool.map((r) => r.path)).toEqual(reqs.map((r) => r.path));
    const inline = await Promise.all(paths.map((p) => fixture(p)));
    for (let i = 0; i < paths.length; i++) expect(viaPool[i * 10]).toEqual(inline[i]!);
  });

  test("parseFiles goes inline under 64 files and through the pool above", async () => {
    const small = await parseFiles([{ path: "a.ts", source: "export const a = 1;" }]);
    expect(small[0]!.symbols.map((s) => s.name)).toContain("a");
    const many = await parseFiles(Array.from({ length: 70 }, (_, i) => ({ path: `f${i}.py`, source: `def f${i}(): pass\n` })), { pool });
    expect(many.map((r) => r.symbols[1]!.name)).toEqual(Array.from({ length: 70 }, (_, i) => `f${i}`));
  });

  // Every worker dying used to leave the queued batches waiting forever.
  for (const kind of ["load", "batch"]) {
    test(`workers that all crash on ${kind} fall back to parsing inline`, async () => {
      const crashing = new ParsePool(4, new URL(`../../test/helpers/crash-on-${kind}-worker.ts`, import.meta.url));
      try {
        const reqs = Array.from({ length: 100 }, (_, i) => ({ path: `f${i}.py`, source: `def f${i}(): pass\n` }));
        const results = await crashing.parse(reqs);
        expect(results.map((r) => r.symbols[1]!.name)).toEqual(reqs.map((_, i) => `f${i}`));
        expect(crashing.failures).toBe(4);
      } finally { crashing.close(); }
    }, 15_000);
  }
});

describe("SQL", () => {
  const SCHEMA = `-- Account storage.
-- Owned by the auth team.

CREATE TABLE IF NOT EXISTS accounts (
  id         BIGSERIAL PRIMARY KEY,
  email      TEXT NOT NULL UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT email_lower CHECK (email = lower(email))
);

CREATE TABLE sessions (
  id      UUID PRIMARY KEY,
  account BIGINT NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  -- a comment naming CREATE TABLE decoys should not declare anything
  note    TEXT DEFAULT 'CREATE TABLE fake (x INT)'
);

CREATE INDEX sessions_account ON sessions (account);

CREATE OR REPLACE VIEW active_sessions AS
  SELECT s.id FROM sessions s JOIN accounts a ON a.id = s.account;

CREATE FUNCTION touch_account(id BIGINT) RETURNS void AS $$
  UPDATE accounts SET created_at = now() WHERE id = id;
$$ LANGUAGE sql;
`;

  test("tables, columns, views, functions and the indexes over them", async () => {
    const r = await src("db/schema.sql", SCHEMA);
    expect(r.status).toBe("ok");
    expect(r.lang).toBe("sql");
    expect(names(r)).toEqual([
      "module <module>",
      "table accounts", "column accounts.id", "column accounts.email", "column accounts.created_at",
      "table sessions", "column sessions.id", "column sessions.account", "column sessions.note",
      "key sessions_account",
      "view active_sessions",
      "function touch_account",
    ]);
    // A constraint clause is not a column, and a table name inside a string literal declares nothing.
    expect(names(r)).not.toContain("column accounts.email_lower");
    expect(names(r)).not.toContain("table fake");
    expect(r.symbols.find((s) => s.name === "email")!.signature).toBe("email TEXT NOT NULL UNIQUE");
    expect(r.symbols[0]!.doc).toBe("Account storage. Owned by the auth team.");
  });

  test("foreign keys, alters and joins are ordinary references", async () => {
    const r = await src("db/schema.sql", SCHEMA);
    const refs = r.refs.filter((x) => x.kind === "reference").map((x) => x.name);
    expect(refs).toContain("accounts");
    expect(refs).toContain("sessions");
    // `SELECT`, `SET` and friends are keywords a mention pattern can swallow.
    expect(refs).not.toContain("SELECT");
    expect(refs).not.toContain("set");
    const altered = await src("db/alter.sql", "ALTER TABLE public.accounts ADD COLUMN locked BOOLEAN;");
    expect(altered.refs.map((x) => x.name)).toEqual(["accounts"]);
  });

  test("an unterminated statement still yields what came before it", async () => {
    const r = await src("db/partial.sql", "CREATE TABLE a (id INT);\nCREATE TABLE b (id INT");
    expect(r.symbols.map((s) => s.name)).toContain("a");
    expect(r.symbols.map((s) => s.name)).toContain("b");
  });
});

describe("front matter", () => {
  const DOC = `---
title: Auth design
status: draft
owner: platform
covers:
  - src/auth/**
  - src/util/format.ts
---

# Auth

The [login flow](../src/auth/login.ts#login) is the entry point.

\`\`\`ts src/auth/store.ts
# not a heading
class SessionStore {}
\`\`\`
`;

  test("keys become symbols, the five that matter become metadata", async () => {
    const r = await src("docs/auth.md", DOC);
    expect(r.status).toBe("ok");
    expect(names(r)).toEqual(["module <module>", "key title", "key status", "key owner", "key covers", "section Auth"]);
    expect(r.doc).toEqual({
      title: "Auth design",
      description: "",
      owner: "platform",
      status: "draft",
      covers: ["src/auth/**", "src/util/format.ts"],
    });
    // The front matter's title is the module doc, so search and context can rank the document.
    expect(r.symbols[0]!.doc).toBe("Auth design");
    // A `#` inside a fenced block is a comment, not a heading.
    expect(names(r)).not.toContain("section not a heading");
  });

  test("links and fenced info strings become doc links at their own confidence", async () => {
    const r = await src("docs/auth.md", DOC);
    expect(r.docLinks).toEqual([
      { path: "../src/auth/login.ts", symbol: "login", confidence: 0.9, line: 12 },
      { path: "src/auth/store.ts", symbol: null, confidence: 0.7, line: 14 },
    ]);
    expect(r.imports.map((i) => i.source)).toEqual(["../src/auth/login.ts#login"]);
  });

  test("a document with no front matter keeps its opening paragraph as the doc", async () => {
    const r = await src("README.md", "# mini\n\nFixture repository for tests.\n\nMore.\n");
    expect(r.doc).toBeUndefined();
    expect(r.symbols[0]!.doc).toBe("mini Fixture repository for tests.");
    expect(names(r)).toEqual(["module <module>", "section mini"]);
  });

  test("inline and list forms of covers, and a dangling fence", async () => {
    const inline = await src("a.md", "---\ncovers: [src/**, docs/x.md]\nowner: a, b\n---\n# T\n");
    expect(inline.doc?.covers).toEqual(["src/**", "docs/x.md"]);
    expect(inline.doc?.owner).toBe("a, b");
    // `---` with no closing fence is a horizontal rule, not front matter.
    const none = await src("b.md", "---\njust text\n");
    expect(none.doc).toBeUndefined();
  });
});
