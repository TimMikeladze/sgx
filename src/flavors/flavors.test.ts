import { afterEach, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { makeTempRepo, type TempRepo } from "../../test/helpers/repo.ts";
import { openGraph, type Graph } from "../db/graph.ts";
import { indexRepo } from "../index/indexer.ts";
import { detectFlavors } from "./detect.ts";
import { listFlavors } from "./store.ts";
import type { FlavorContext, FlavorId } from "./types.ts";

const repos: TempRepo[] = [];
const graphs: Graph[] = [];
afterEach(async () => {
  while (graphs.length) graphs.pop()!.close();
  while (repos.length) await repos.pop()!.cleanup();
});

async function repo(): Promise<TempRepo> {
  const r = await makeTempRepo("sgx-flavors-");
  repos.push(r);
  return r;
}

function context(root: string, files: string[], imports: [string, string][] = []): FlavorContext {
  return {
    root,
    files: files.map((path) => ({ path, lang: path.endsWith(".tsx") ? "tsx" : path.endsWith(".py") ? "python" : "" })),
    imports: imports.map(([path, source]) => ({ path, source })),
  };
}

test("assigns evidence to the deepest package and activates multiple flavors", async () => {
  const r = await repo();
  await r.write("package.json", JSON.stringify({ private: true, workspaces: ["apps/*"] }));
  await r.write("apps/web/package.json", JSON.stringify({ name: "web", dependencies: { next: "^15.2.1", react: "19.0.0", graphql: "16.9.0" } }));
  await r.write("apps/web/app/page.tsx", "export default function Page() { return <main/> }");

  const scan = detectFlavors(context(r.root, ["package.json", "apps/web/package.json", "apps/web/app/page.tsx"]));

  expect(scan.packages.map((p) => p.root)).toEqual([".", "apps/web"]);
  expect(scan.packages[1]!.flavors.map((f) => [f.id, f.version])).toEqual([
    ["graphql", "16.9.0"],
    ["nextjs", "^15.2.1"],
    ["react", "19.0.0"],
  ]);
});

test("caps repeated evidence classes and requires corroboration", async () => {
  const r = await repo();
  await r.write("src/a.ts", "import { defineConfig } from 'vite'");
  await r.write("src/b.ts", "import { loadEnv } from 'vite'");
  const scan = detectFlavors(context(r.root, ["src/a.ts", "src/b.ts"], [["src/a.ts", "vite"], ["src/b.ts", "vite"]]));
  expect(scan.packages[0]!.flavors.some((f) => f.id === "vite")).toBe(false);
});

test("initial flavor detectors activate from strong or corroborated evidence", async () => {
  const cases: { id: FlavorId; files: Record<string, string>; imports?: [string, string][]; traits?: string[] }[] = [
    { id: "react", files: { "package.json": JSON.stringify({ dependencies: { react: "19.0.0" } }) } },
    { id: "nextjs", files: { "next.config.mjs": "export default {}" } },
    { id: "vite", files: { "src/main.ts": "console.log(import.meta.env.MODE)" }, imports: [["src/main.ts", "vite"]] },
    { id: "svelte", files: { "src/App.svelte": "<h1>Hello</h1>" } },
    { id: "sveltekit", files: { "src/routes/+page.svelte": "<h1>Hello</h1>" }, traits: ["routes"] },
    { id: "fastapi", files: { "app.py": "from fastapi import FastAPI\napp = FastAPI()" }, imports: [["app.py", "fastapi"]] },
    { id: "graphql", files: { "schema.graphql": "type Query { hello: String }" }, traits: ["schema"] },
    { id: "htmx", files: { "index.html": "<button hx-get='/hello'>Go</button>" } },
  ];
  for (const c of cases) {
    const r = await repo();
    for (const [path, source] of Object.entries(c.files)) await r.write(path, source);
    const scan = detectFlavors(context(r.root, Object.keys(c.files), c.imports));
    const found = scan.packages.flatMap((p) => p.flavors).find((f) => f.id === c.id);
    expect(found, c.id).toBeDefined();
    for (const trait of c.traits ?? []) expect(found!.traits).toContain(trait);
  }
});

test("malformed manifests are ignored while syntax evidence remains deterministic", async () => {
  const r = await repo();
  await r.write("package.json", "{ nope");
  await r.write("index.html", "<button hx-post='/orders'>Save</button>");
  const input = context(r.root, ["package.json", "index.html"]);
  expect(detectFlavors(input)).toEqual(detectFlavors(input));
  expect(detectFlavors(input).packages[0]!.flavors.map((f) => f.id)).toEqual(["htmx"]);
});

test("workspace globs create package roots even without a nested manifest", async () => {
  const r = await repo();
  await r.write("package.json", JSON.stringify({ workspaces: ["packages/*"] }));
  await r.write("packages/ui/src/App.svelte", "<main />");
  const scan = detectFlavors(context(r.root, ["package.json", "packages/ui/src/App.svelte"]));
  expect(scan.packages.map((p) => p.root)).toEqual([".", "packages/ui"]);
  expect(scan.packages[1]!.flavors.map((f) => f.id)).toEqual(["svelte"]);
});

test("overlapping and nested workspace globs preserve the deepest package root", async () => {
  const r = await repo();
  await r.write("package.json", JSON.stringify({ workspaces: ["packages/*", "packages/*/plugins/*"] }));
  await r.write("packages/web/package.json", JSON.stringify({ workspaces: ["plugins/*"] }));
  await r.write("packages/web/plugins/forms/src/App.svelte", "<main />");
  const files = ["package.json", "packages/web/package.json", "packages/web/plugins/forms/src/App.svelte"];
  const scan = detectFlavors(context(r.root, files));
  expect(scan.packages.map((pkg) => pkg.root)).toEqual([".", "packages/web", "packages/web/plugins/forms"]);
  expect(scan.packages.at(-1)!.flavors.map((flavor) => flavor.id)).toEqual(["svelte"]);
  expect(scan.packages[1]!.flavors).toEqual([]);
});

test("workspace exclusions do not create excluded package roots", async () => {
  const r = await repo();
  await r.write("package.json", JSON.stringify({ workspaces: ["packages/*", "!packages/legacy"] }));
  await r.write("packages/current/src/App.svelte", "<main />");
  await r.write("packages/legacy/src/App.svelte", "<main />");
  const scan = detectFlavors(context(r.root, ["package.json", "packages/current/src/App.svelte", "packages/legacy/src/App.svelte"]));
  expect(scan.packages.map((pkg) => pkg.root)).toEqual([".", "packages/current"]);
});

test("pyproject metadata is not dependency evidence", async () => {
  const r = await repo();
  await r.write("pyproject.toml", `[project]\nname = "fastapi"\nversion = "1.0"\n`);
  expect(detectFlavors(context(r.root, ["pyproject.toml"])).packages[0]!.flavors).toEqual([]);
  await r.write("pyproject.toml", `[project]\nname = "service"\ndependencies = ["fastapi>=0.115"]\n`);
  expect(detectFlavors(context(r.root, ["pyproject.toml"])).packages[0]!.flavors.map((flavor) => flavor.id)).toEqual(["fastapi"]);
  await r.write("pyproject.toml", `[project]\ndependencies = ["fastapi"\n`);
  expect(detectFlavors(context(r.root, ["pyproject.toml"])).packages[0]!.flavors).toEqual([]);
});

test("modern Next.js proxy and legacy middleware conventions detect Next.js", async () => {
  for (const path of ["proxy.ts", "src/proxy.ts", "middleware.ts"]) {
    const r = await repo();
    await r.write(path, `export function ${path.includes("proxy") ? "proxy" : "middleware"}() {}`);
    expect(detectFlavors(context(r.root, [path])).packages[0]!.flavors.map((f) => f.id), path).toContain("nextjs");
  }
});

test("index persists flavors, removes stale evidence, and leaves a no-op epoch unchanged", async () => {
  const r = await repo();
  const graph = openGraph(r.root);
  graphs.push(graph);
  await r.write("package.json", JSON.stringify({ dependencies: { vite: "^7.0.0", react: "19.0.0" } }));
  await r.write("vite.config.ts", "export default {}");
  const first = await indexRepo(graph);
  expect(listFlavors(graph).packages[0]!.flavors.map((f) => f.id)).toEqual(["react", "vite"]);
  expect((await indexRepo(graph)).epoch).toBe(first.epoch);
  await r.write("package.json", JSON.stringify({ dependencies: { react: "19.0.0" } }));
  rmSync(join(r.root, "vite.config.ts"));
  await indexRepo(graph);
  expect(listFlavors(graph, { evidence: true }).packages[0]!.flavors.map((f) => f.id)).toEqual(["react"]);
});

test("mixed-case evidence order remains stable across no-op refreshes", async () => {
  const r = await repo();
  const graph = openGraph(r.root);
  graphs.push(graph);
  await r.write("a.html", "<button hx-get='/a'>A</button>");
  await r.write("Z.html", "<button hx-get='/z'>Z</button>");
  const first = await indexRepo(graph);
  expect((await indexRepo(graph)).epoch).toBe(first.epoch);
  expect((await indexRepo(graph)).epoch).toBe(first.epoch);
});

test("partial indexing refreshes all flavor rows without deleting sibling packages", async () => {
  const r = await repo();
  const graph = openGraph(r.root);
  graphs.push(graph);
  await r.write("package.json", JSON.stringify({ workspaces: ["apps/*"] }));
  await r.write("apps/web/package.json", JSON.stringify({ dependencies: { next: "15.0.0" } }));
  await r.write("apps/api/requirements.txt", "fastapi==0.115.0\n");
  await r.write("apps/api/app.py", "from fastapi import FastAPI\napp = FastAPI()\n");
  await indexRepo(graph);
  await r.write("apps/web/next.config.mjs", "export default {}\n");
  await indexRepo(graph, { files: ["apps/web/next.config.mjs"] });
  expect(listFlavors(graph).packages.filter((p) => p.flavors.length).map((p) => [p.root, p.flavors.map((f) => f.id)])).toEqual([
    ["apps/api", ["fastapi"]],
    ["apps/web", ["nextjs"]],
  ]);
});

test("cached syntax evidence invalidates after partial body edits and file removal", async () => {
  const r = await repo();
  const graph = openGraph(r.root);
  graphs.push(graph);
  await r.write("a.html", "<button hx-get='/a'>A</button>");
  await r.write("b.html", "<button>B</button>");
  await indexRepo(graph);
  const sources = () => listFlavors(graph, { evidence: true }).packages[0]!.flavors
    .find((flavor) => flavor.id === "htmx")?.evidence.map((e) => e.source) ?? [];
  expect(sources()).toEqual(["a.html"]);
  await r.write("a.html", "<button>A</button>");
  await r.write("b.html", "<button hx-get='/b'>B</button>");
  await indexRepo(graph, { files: ["a.html", "b.html"] });
  expect(sources()).toEqual(["b.html"]);
  const epoch = graph.epoch();
  expect((await indexRepo(graph)).epoch).toBe(epoch);
  rmSync(join(r.root, "b.html"));
  await indexRepo(graph, { files: ["b.html"] });
  expect(sources()).toEqual([]);
});
