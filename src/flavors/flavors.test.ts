import { afterEach, expect, test } from "bun:test";
import { makeTempRepo, type TempRepo } from "../../test/helpers/repo.ts";
import { detectFlavors } from "./detect.ts";
import type { FlavorContext, FlavorId } from "./types.ts";

const repos: TempRepo[] = [];
afterEach(async () => {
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
