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
  const r = await makeTempRepo("cairn-flavors-");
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
