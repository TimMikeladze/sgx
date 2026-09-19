# Ecosystem Flavor Detection Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Detect package-scoped ecosystem flavors, persist explainable evidence, enrich the graph with framework semantics, and expose compact CLI/MCP/map/UI output.

**Architecture:** `src/flavors/` is a deep module whose small public interface discovers, scores, persists, and reports flavors. Detection consumes the indexed file/import inventory and static manifest/source reads; framework enrichers emit ordinary parser records and graph edges so existing search, context, impact, and rendering continue to work.

**Tech Stack:** Bun, TypeScript, `bun:sqlite`, existing parser/extractor records, Bun test.

**Spec:** `docs/superpowers/specs/2026-09-19-flavor-detection-design.md`

## Global Constraints

- Initial flavors are React, Next.js, Vite, Svelte, SvelteKit, FastAPI, GraphQL, and HTMX.
- Multiple flavors may activate per package; evidence belongs to the deepest package root.
- Detection is static and deterministic and never executes repository code or configuration.
- Dependency/config evidence scores `0.80`; convention `0.40`; import/syntax `0.35`; unambiguous rules may score `0.80`; activation threshold is `0.70`.
- Repeated evidence in one class contributes only its highest weight.
- Malformed manifests, source, and GraphQL input must not abort indexing.
- Preserve compiled standalone binary behavior and token-efficient deterministic output.
- Do not touch the user's existing `.ship/run.lock` deletion.

## Review Focus

- Nested monorepo packages assign evidence to the deepest root, including overlapping workspace globs.
- Partial indexing does not erase unrelated packages or leave deleted evidence indefinitely.
- Malformed manifests and unreadable files are ignored without making an otherwise valid scan fail.
- Route normalization handles groups, dynamic/catch-all segments, trailing slashes, and query strings consistently.
- Flavor-only changes advance the epoch exactly once, while a byte-identical rescan remains a no-op.

---

### Task 1: Package discovery and detector registry

**Files:**
- Create: `src/flavors/types.ts`
- Create: `src/flavors/registry.ts`
- Create: `src/flavors/detect.ts`
- Test: `src/flavors/flavors.test.ts`

**Interfaces:**
- Produces: `FlavorId`, `FlavorEvidence`, `DetectedFlavor`, `DetectedPackage`, `FlavorScan`, `FlavorContext`.
- Produces: `detectFlavors(context: FlavorContext): FlavorScan`.
- `FlavorContext` contains `root: string`, `files: readonly { path: string; lang: string }[]`, and `imports: readonly { path: string; source: string }[]`.

- [ ] **Step 1: Write failing package ownership and scoring tests**

```ts
test("assigns evidence to the deepest package and activates multiple flavors", async () => {
  const repo = await makeTempRepo("cairn-flavors-");
  await repo.write("package.json", JSON.stringify({ private: true, workspaces: ["apps/*"] }));
  await repo.write("apps/web/package.json", JSON.stringify({ name: "web", dependencies: { next: "^15.2.1", react: "19.0.0", graphql: "16.9.0" } }));
  await repo.write("apps/web/app/page.tsx", "export default function Page() { return <main/> }");
  const scan = detectFlavors({
    root: repo.root,
    files: ["package.json", "apps/web/package.json", "apps/web/app/page.tsx"].map((path) => ({ path, lang: path.endsWith(".tsx") ? "tsx" : "json" })),
    imports: [],
  });
  expect(scan.packages.map((p) => p.root)).toEqual([".", "apps/web"]);
  expect(scan.packages[1]!.flavors.map((f) => [f.id, f.version])).toEqual([
    ["graphql", "16.9.0"], ["nextjs", "^15.2.1"], ["react", "19.0.0"],
  ]);
});

test("caps repeated evidence classes and requires corroboration", async () => {
  const repo = await makeTempRepo("cairn-flavor-score-");
  await repo.write("src/a.ts", "import { defineConfig } from 'vite'");
  await repo.write("src/b.ts", "import { loadEnv } from 'vite'");
  const scan = detectFlavors({
    root: repo.root,
    files: ["src/a.ts", "src/b.ts"].map((path) => ({ path, lang: "typescript" })),
    imports: [{ path: "src/a.ts", source: "vite" }, { path: "src/b.ts", source: "vite" }],
  });
  expect(scan.packages[0]!.flavors.some((f) => f.id === "vite")).toBe(false);
});
```

- [ ] **Step 2: Run the tests and confirm RED**

Run: `bun test src/flavors/flavors.test.ts`

Expected: FAIL because `detectFlavors` and its types do not exist.

- [ ] **Step 3: Implement package discovery, evidence collection, and scoring**

Implement literal JSON dependency/workspace reads, Python requirement parsing, deepest-root ownership, stable ordering, score-by-distinct-class, and safe read/parse helpers. Keep detector-specific rules in `registry.ts`; `detect.ts` owns the generic algorithm.

- [ ] **Step 4: Add table-driven tests for all initial detectors and malformed input**

Use literal cases proving React, Next.js, Vite, Svelte, SvelteKit, FastAPI, GraphQL, and HTMX activate from their specified strong evidence and weak evidence pairs. Add a malformed `package.json` case that still detects HTMX from `hx-get` source syntax.

- [ ] **Step 5: Run focused and full tests**

Run: `bun test src/flavors/flavors.test.ts && bun test`

Expected: PASS with no warnings.

- [ ] **Step 6: Commit**

```bash
git add src/flavors
git commit -m "feat: detect package ecosystem flavors"
```

### Task 2: Persistence and indexing integration

**Files:**
- Create: `src/flavors/store.ts`
- Modify: `src/db/migrations.ts`
- Modify: `src/db/graph.test.ts`
- Modify: `src/index/indexer.ts`
- Modify: `src/index/index.test.ts`
- Test: `src/flavors/flavors.test.ts`

**Interfaces:**
- Consumes: `detectFlavors(context): FlavorScan` from Task 1.
- Produces: `refreshFlavors(graph: Graph, files?: readonly string[]): FlavorScan`.
- Produces: `listFlavors(graph: Graph, options?: { evidence?: boolean }): FlavorReport`.
- `refreshFlavors` returns `changed: boolean` in its scan and owns transactional replacement of `packages`, `flavors`, and `flavor_evidence`.

- [ ] **Step 1: Add the migration test first**

```ts
test("migration creates cascading flavor tables", () => {
  const graph = openGraph(repo.root);
  const tables = graph.db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name);
  expect(tables).toContain("packages");
  expect(tables).toContain("flavors");
  expect(tables).toContain("flavor_evidence");
});
```

- [ ] **Step 2: Run the migration test and confirm RED**

Run: `bun test src/db/graph.test.ts`

Expected: FAIL because the tables do not exist.

- [ ] **Step 3: Append migration 4**

Add the three spec tables with cascading foreign keys and indexes on `flavors(flavor)` and `flavor_evidence(source)`. Never edit migrations 1–3.

- [ ] **Step 4: Add failing persistence/incrementality tests**

```ts
test("index persists flavors, removes stale evidence, and leaves no-op epoch unchanged", async () => {
  await repo.write("package.json", JSON.stringify({ dependencies: { vite: "^7.0.0", react: "19.0.0" } }));
  await repo.write("vite.config.ts", "export default {}");
  const first = await indexRepo(graph);
  expect(listFlavors(graph).packages[0]!.flavors.map((f) => f.id)).toEqual(["react", "vite"]);
  expect((await indexRepo(graph)).epoch).toBe(first.epoch);
  await repo.write("package.json", JSON.stringify({ dependencies: { react: "19.0.0" } }));
  rmSync(join(repo.root, "vite.config.ts"));
  await indexRepo(graph);
  expect(listFlavors(graph).packages[0]!.flavors.map((f) => f.id)).toEqual(["react"]);
});
```

Add a partial-index test proving a source-only change refreshes its package without deleting sibling-package rows.

- [ ] **Step 5: Run the persistence tests and confirm RED**

Run: `bun test src/flavors/flavors.test.ts src/index/index.test.ts`

Expected: FAIL because store/query integration is missing.

- [ ] **Step 6: Implement store reconciliation and index integration**

Build the context from the complete SQLite `files` and `imports` inventory and reconcile the complete flavor state after every changed index batch; this is cheap and prevents partial scans from erasing sibling packages. Compare canonical serialized scans before writing. Perform reconciliation inside the index transaction after parse rows exist so a parse plus flavor change bumps once and a flavor-only file change also records one epoch.

- [ ] **Step 7: Run focused and full tests**

Run: `bun test src/db/graph.test.ts src/flavors/flavors.test.ts src/index/index.test.ts && bun test`

Expected: PASS.

- [ ] **Step 8: Commit**

```bash
git add src/db/migrations.ts src/index/indexer.ts src/index/index.test.ts src/flavors
git commit -m "feat: persist flavors during indexing"
```

### Task 3: GraphQL structural language support

**Files:**
- Create: `src/parse/extract/graphql.ts`
- Modify: `src/parse/language-meta.ts`
- Modify: `src/parse/registry.ts`
- Modify: `src/parse/types.ts`
- Modify: `src/parse/parse.test.ts`
- Modify: `src/index/resolve.ts`
- Modify: `src/index/index.test.ts`

**Interfaces:**
- Produces: language id `graphql` for `.graphql` and `.gql`.
- Produces standard `ParseResult` symbols and refs for schema declarations, fields, operations, and fragments.

- [ ] **Step 1: Write failing literal extraction tests**

```ts
test("GraphQL emits schema, field, operation, fragment, and reference records", async () => {
  const r = await parseFile({ path: "schema.graphql", source: `
    type User { id: ID! name: String! }
    type Query { user(id: ID!): User }
    query GetUser { user(id: "1") { ...UserFields } }
    fragment UserFields on User { id name }
  ` });
  expect(r.symbols.map((s) => `${s.kind}:${s.qualname}`)).toEqual([
    "module:", "type:User", "field:User.id", "field:User.name",
    "type:Query", "field:Query.user", "operation:GetUser", "fragment:UserFields",
  ]);
  expect(r.refs.map((x) => `${x.kind}:${x.name}`)).toContain("reference:UserFields");
});
```

Add an incomplete-document case proving earlier declarations survive with `status: "partial"`.

- [ ] **Step 2: Run parser tests and confirm RED**

Run: `bun test src/parse/parse.test.ts`

Expected: FAIL because GraphQL is unsupported.

- [ ] **Step 3: Implement the tolerant structural extractor and registry entry**

Use a focused tokenizer that skips comments/string contents, balances braces/parens, records UTF-8 byte spans through `TextContext`, and returns `partial` on unbalanced delimiters. Emit named type and fragment refs; avoid scalar/noise symbols.

- [ ] **Step 4: Add repository resolution tests and implement GraphQL resolution**

Prove fragment spreads and named schema types resolve within and across imported `.graphql` files using existing `references`/`imports` edge kinds. Extend the relative resolver only as needed for `#import "./fragment.graphql"`.

- [ ] **Step 5: Run focused and full tests**

Run: `bun test src/parse/parse.test.ts src/index/index.test.ts && bun test`

Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add src/parse src/index/resolve.ts src/index/index.test.ts
git commit -m "feat: index GraphQL structure"
```

### Task 4: Next.js and FastAPI route enrichment with HTMX links

**Files:**
- Create: `src/flavors/enrich.ts`
- Create: `src/flavors/routes.ts`
- Modify: `src/parse/parse.ts`
- Modify: `src/parse/types.ts`
- Modify: `src/parse/extract/html.ts`
- Modify: `src/index/indexer.ts`
- Test: `src/flavors/enrich.test.ts`
- Test: `src/index/index.test.ts`

**Interfaces:**
- Produces: `enrichParseResult(result: ParseResult, source: string): ParseResult`.
- Produces: `normalizeRoute(method: string, path: string): RouteKey` and `linkFrameworkRoutes(graph: Graph, changedFiles?: ReadonlySet<number>): void`.
- Framework symbols use kinds `route`, `page`, `layout`, and `middleware`; route signatures begin with the uppercase method and normalized path.
- `src/flavors/enrich.test.ts` defines `fixture(path, source)` as a literal minimal `ParseResult`; index tests query real symbols/edges directly through `graph.stmt`.

- [ ] **Step 1: Write failing Next.js route tests**

```ts
test("Next app and pages conventions produce normalized framework symbols", () => {
  expect(enrich(fixture("app/(shop)/products/[id]/page.tsx", "export default function Page() {}"))).toMatchObject({
    symbols: expect.arrayContaining([expect.objectContaining({ kind: "page", name: "/products/:id" })]),
  });
  expect(enrich(fixture("app/api/users/[...slug]/route.ts", "export async function GET() {}"))).toMatchObject({
    symbols: expect.arrayContaining([expect.objectContaining({ kind: "route", name: "GET /api/users/*slug" })]),
  });
});
```

Cover route groups, parallel/intercepting segments, catch-alls, pages `index`, `_middleware`, and non-route lookalikes.

- [ ] **Step 2: Run enrichment tests and confirm RED**

Run: `bun test src/flavors/enrich.test.ts`

Expected: FAIL because enrichers do not exist.

- [ ] **Step 3: Implement Next.js enrichment**

Append generated records after language extraction using real source spans and deterministic ordering. Do not require an already-persisted flavor: conventions themselves are detection evidence and must work on the first index.

- [ ] **Step 4: Write failing FastAPI and HTMX integration tests**

```ts
test("FastAPI endpoints link from matching HTMX method and parameter path", async () => {
  await repo.write("api.py", `from fastapi import FastAPI\napp = FastAPI()\n@app.get("/users/{id}")\ndef user(id: int): return id\n`);
  await repo.write("index.html", `<button hx-get="/users/42">Load</button>`);
  await indexRepo(graph);
  const route = symbol(graph, "api.py", "GET /users/:id");
  const html = moduleSymbol(graph, "index.html");
  expect(edge(graph, html.id, route.id)).toMatchObject({ kind: "references", confidence: 0.8 });
});
```

Add exact static (`1.0`), method mismatch, query-string stripping, router prefix, and malformed decorator cases.

- [ ] **Step 5: Implement FastAPI extraction and route linking**

Scan Python decorators and literal `APIRouter(prefix=...)`/`include_router(..., prefix=...)` forms without evaluating code. Change HTML endpoint ref names to include HTTP method. Reconcile framework route edges after normal resolver work; use exact method plus normalized-template matching only.

- [ ] **Step 6: Run focused and full tests**

Run: `bun test src/flavors/enrich.test.ts src/index/index.test.ts src/parse/parse.test.ts && bun test`

Expected: PASS.

- [ ] **Step 7: Commit**

```bash
git add src/flavors src/parse src/index/indexer.ts src/index/index.test.ts
git commit -m "feat: enrich framework routes and endpoint links"
```

### Task 5: CLI, MCP, map, UI API, and documentation

**Files:**
- Create: `src/flavors/render.ts`
- Create: `src/flavors/cli.ts`
- Modify: `src/cli.ts`
- Modify: `src/mcp/tools.ts`
- Modify: `src/render/map.ts`
- Modify: `src/index/stats.ts`
- Modify: `src/ui/api.ts`
- Modify: `src/cli.test.ts`
- Modify: `src/mcp/mcp.test.ts`
- Modify: `src/render/render.test.ts`
- Modify: `src/ui/ui.test.ts`
- Modify: `README.md`
- Modify: `docs/spec.md`

**Interfaces:**
- Produces: `renderFlavors(report: FlavorReport, evidence?: boolean): string`.
- Produces public `cairn flavors [--evidence] [--json]` command and MCP `flavors` tool.
- Adds `flavors` and framework counts to map/overview data without changing existing fields.

- [ ] **Step 1: Write failing renderer and CLI tests**

Assert this exact compact output from a literal report:

```text
. · Next.js 15.2.1 [app-router] · React 19.0.0
apps/api · FastAPI 0.115 · GraphQL [schema]
```

Assert `--evidence` adds sorted indented lines, JSON is the report object, and an empty report prints `no flavors detected`.

- [ ] **Step 2: Run CLI/render tests and confirm RED**

Run: `bun test src/cli.test.ts src/render/render.test.ts`

Expected: FAIL because the command and renderer do not exist.

- [ ] **Step 3: Implement rendering, CLI, map header, and overview fields**

Strip only common range prefixes for display, preserve stored versions, and keep output deterministic. Repo map gets at most two short flavor/framework summary lines.

- [ ] **Step 4: Add failing MCP and UI API tests, then implement adapters**

Assert the MCP tool accepts `{ evidence: false }`, returns compact text, and remains listed with the other tools. Assert `/api/overview` returns package-scoped flavors and counts of `route`, `page`, `layout`, `middleware`, and GraphQL operation symbols.

- [ ] **Step 5: Update docs**

Document supported flavors, evidence/confidence semantics, the extension seam, GraphQL language support, the CLI/MCP query, and compact map output in `README.md` and `docs/spec.md`.

- [ ] **Step 6: Run adapter tests and full suite**

Run: `bun test src/cli.test.ts src/mcp/mcp.test.ts src/render/render.test.ts src/ui/ui.test.ts && bun test`

Expected: PASS.

- [ ] **Step 7: Commit**

```bash
git add src README.md docs/spec.md
git commit -m "feat: expose ecosystem flavor insights"
```

### Task 6: Release verification and end-to-end proof

**Files:**
- Create: `test/fixtures/flavors/package.json`
- Create: `test/fixtures/flavors/apps/web/package.json`
- Create: `test/fixtures/flavors/apps/web/app/page.tsx`
- Create: `test/fixtures/flavors/apps/api/requirements.txt`
- Create: `test/fixtures/flavors/apps/api/app.py`
- Create: `test/fixtures/flavors/schema.graphql`
- Create: `test/fixtures/flavors/index.html`
- Modify: `scripts/e2e.ts`

**Interfaces:**
- Consumes every public interface from Tasks 1–5.
- Produces a compiled-binary end-to-end assertion for detection, enrichment, persistence, and querying.

- [ ] **Step 1: Add end-to-end fixture assertions**

Run the compiled binary against the fixture and assert that `cairn flavors --json` reports all expected package/flavor pairs, `cairn find "GET /users/:id"` finds the FastAPI route, `cairn find GetUser` finds the GraphQL operation, and `cairn map` contains the compact flavor summary.

- [ ] **Step 2: Run E2E and inspect the result**

Run: `bun run build && bun run e2e`

Expected: PASS if Tasks 1–5 compose correctly. If an assertion fails, its literal mismatch is the integration defect to reproduce in Step 3; a first-run pass requires no production change.

- [ ] **Step 3: Make only integration fixes proven by the E2E failures**

For each failure, add or tighten the narrowest automated test before changing production code, then rerun that focused test.

- [ ] **Step 4: Run final verification**

Run: `bun run typecheck && bun test && bun run build && bun run e2e`

Expected: all commands exit 0 with no warnings or unreported failures.

- [ ] **Step 5: Commit**

```bash
git add test/fixtures/flavors scripts/e2e.ts src
git commit -m "test: verify flavor detection end to end"
```
