import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeFileSync } from "node:fs";
import { openGraph, SGX_DIR } from "../db/graph.ts";
import { enrich } from "../semantic/enrich.ts";
import { indexRepo } from "../index/indexer.ts";
import { makeTempRepo, type TempRepo } from "../../test/helpers/repo.ts";
import { conceptNeighbours, federatedWhere, workspaceConcepts } from "./concepts.ts";
import { federatedContext, federatedFind, federatedImpact, federatedStats, workspaceOverview } from "./federate.ts";
import { matchesPackage, refreshLinks } from "./links.ts";
import { addRepo, consumersOf, findRepo, listLinks, listRepos, openRegistry, removeRepo, setActiveWorkspace, type Registry } from "./registry.ts";
import { scanRepos } from "./scan.ts";
import { main } from "../cli.ts";
import { openScope, resolveScope, ScopeError } from "./scope.ts";

const cleanups: (() => Promise<void>)[] = [];
let home = "";
let reg: Registry;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "sgx-home-"));
  process.env.SGX_HOME = home;
  reg = openRegistry(home);
});

afterEach(async () => {
  reg.close();
  delete process.env.SGX_HOME;
  await rm(home, { recursive: true, force: true });
  while (cleanups.length) await cleanups.pop()!();
});

/** A library repo publishing `@acme/ui` and an app repo importing it. */
async function twoRepos(): Promise<{ ui: TempRepo; app: TempRepo }> {
  const ui = await makeTempRepo("sgx-ui-");
  const app = await makeTempRepo("sgx-app-");
  cleanups.push(() => ui.cleanup(), () => app.cleanup());
  await ui.write("package.json", JSON.stringify({ name: "@acme/ui", version: "1.0.0" }));
  await ui.write("src/button.ts", "export function renderButton(label: string): string {\n  return `<button>${label}</button>`;\n}\n");
  await ui.commit("ui: initial", "2026-02-01T10:00:00Z");
  await app.write("package.json", JSON.stringify({ name: "@acme/app", version: "1.0.0" }));
  await app.write("src/page.ts", 'import { renderButton } from "@acme/ui";\n\nexport function page(): string {\n  return renderButton("ok");\n}\n');
  await app.commit("app: initial", "2026-02-02T10:00:00Z");
  for (const repo of [ui, app]) {
    const graph = openGraph(repo.root);
    await indexRepo(graph);
    graph.close();
  }
  return { ui, app };
}

test("workspaces, projects and repositories round-trip through the registry", async () => {
  const { ui, app } = await twoRepos();
  const ws = setActiveWorkspace(reg, "acme");
  addRepo(reg, { root: ui.root, project: "platform", slug: "ui" });
  addRepo(reg, { root: app.root, project: "platform", slug: "app" });
  const rows = listRepos(reg, { workspaceId: ws.id });
  expect(rows.map((r) => `${r.project}/${r.slug}`)).toEqual(["platform/app", "platform/ui"]);
  expect(rows.every((r) => r.present)).toBe(true);

  expect(findRepo(reg, "ui")?.root).toBe(ui.root);
  expect(findRepo(reg, "platform/app")?.root).toBe(app.root);
  expect(findRepo(reg, "acme/platform/ui")?.root).toBe(ui.root);
  expect(findRepo(reg, "nope")).toBeNull();

  // Re-adding the same root moves it rather than duplicating.
  addRepo(reg, { root: ui.root, project: "design", slug: "ui" });
  expect(listRepos(reg, { workspaceId: ws.id })).toHaveLength(2);
  expect(findRepo(reg, "ui")?.project).toBe("design");
  expect(removeRepo(reg, "ui")?.slug).toBe("ui");
  expect(listRepos(reg, { workspaceId: ws.id })).toHaveLength(1);
});

test("workspace use switches to an existing workspace and never creates one", async () => {
  setActiveWorkspace(reg, "acme");
  const orig = console.error;
  console.error = () => {};
  try {
    expect(await main(["workspace", "use", "acm"], () => {})).toBe(1);
  } finally {
    console.error = orig;
  }
  expect(reg.db.query("SELECT slug FROM workspaces").all()).toEqual([{ slug: "acme" }]);
  expect(await main(["workspace", "use", "acme"], () => {})).toBe(0);
});

test("a repository importing another's package becomes a cross-repo link", async () => {
  const { ui, app } = await twoRepos();
  const ws = setActiveWorkspace(reg, "acme");
  const uiRepo = addRepo(reg, { root: ui.root, project: "platform", slug: "ui" });
  addRepo(reg, { root: app.root, project: "platform", slug: "app" });

  const result = refreshLinks(reg, ws.id);
  expect(result.repos).toBe(2);
  expect(result.links).toBe(1);
  const links = listLinks(reg, { workspaceId: ws.id });
  expect(links).toHaveLength(1);
  expect(links[0]).toMatchObject({ fromRepo: "app", toRepo: "ui", package: "@acme/ui", count: 1 });
  expect(links[0]!.files).toEqual(["src/page.ts"]);
  expect(consumersOf(reg, uiRepo.id).map((l) => l.fromRepo)).toEqual(["app"]);
});

test("package matching is exact or a subpath, never a prefix of another name", () => {
  expect(matchesPackage("@acme/ui", "@acme/ui")).toBe(true);
  expect(matchesPackage("@acme/ui/button", "@acme/ui")).toBe(true);
  expect(matchesPackage("@acme/ui-kit", "@acme/ui")).toBe(false);
  expect(matchesPackage("./ui", "@acme/ui")).toBe(false);
});

test("scope resolution: cwd, one repo, a project, the workspace, and what is missing", async () => {
  const { ui, app } = await twoRepos();
  const ws = setActiveWorkspace(reg, "acme");
  addRepo(reg, { root: ui.root, project: "platform", slug: "ui" });
  addRepo(reg, { root: app.root, project: "tools", slug: "app" });

  const cwd = resolveScope(ui.root, {}, openRegistry(home));
  expect(cwd.single).toBe(true);
  expect(cwd.targets[0]!.slug).toBe("ui");
  cwd.close();

  const one = resolveScope(ui.root, { repo: "app" }, openRegistry(home));
  expect(one.targets.map((t) => t.slug)).toEqual(["app"]);
  one.close();

  const project = resolveScope(ui.root, { project: "platform" }, openRegistry(home));
  expect(project.targets.map((t) => t.slug)).toEqual(["ui"]);
  project.close();

  const all = resolveScope(ui.root, { all: true }, openRegistry(home));
  expect(all.targets.map((t) => t.slug).sort()).toEqual(["app", "ui"]);
  expect(all.single).toBe(false);
  all.close();

  expect(() => resolveScope(ui.root, { workspace: "nope" }, openRegistry(home))).toThrow(ScopeError);
  expect(() => resolveScope(ui.root, { project: "nope" }, openRegistry(home))).toThrow(ScopeError);
  expect(ws.slug).toBe("acme");
});

test("federated find, stats, impact and context answer across repositories", async () => {
  const { ui, app } = await twoRepos();
  const ws = setActiveWorkspace(reg, "acme");
  addRepo(reg, { root: ui.root, project: "platform", slug: "ui" });
  addRepo(reg, { root: app.root, project: "platform", slug: "app" });
  refreshLinks(reg, ws.id);

  const scope = openScope(resolveScope(ui.root, { all: true }, openRegistry(home)));
  try {
    const found = federatedFind(scope, "renderButton", { limit: 10 });
    expect(found.repos).toBe(2);
    expect(found.hits.some((h) => h.repo === "ui")).toBe(true);

    const stats = federatedStats(scope);
    expect(stats.totals.repos).toBe(2);
    expect(stats.totals.files).toBeGreaterThan(1);

    const blast = federatedImpact(scope, ["renderButton"], 3);
    expect(blast.map((b) => b.repo)).toEqual(["ui"]);
    expect(blast[0]!.consumers.map((c) => c.fromRepo)).toEqual(["app"]);

    const packed = federatedContext(scope, "render a button", 2000);
    expect(packed.tokens).toBeLessThanOrEqual(2000);
    expect(packed.blocks.length).toBeGreaterThan(0);
    expect(packed.text).toContain("workspace acme");

    const o = workspaceOverview(scope);
    expect(o.repos.map((r) => r.repo).sort()).toEqual(["app", "ui"]);
    expect(o.links).toHaveLength(1);
    expect(o.repos.find((r) => r.repo === "ui")!.packages).toEqual(["@acme/ui"]);
  } finally {
    scope.close();
  }
});

test("scan finds git checkouts and does not descend into one", async () => {
  const { ui, app } = await twoRepos();
  const parent = await mkdtemp(join(tmpdir(), "sgx-scan-"));
  cleanups.push(() => rm(parent, { recursive: true, force: true }));
  await Bun.write(join(parent, "a/marker"), "");
  const found = scanRepos(ui.root, 3);
  expect(found).toEqual([ui.root]);
  expect(scanRepos(parent, 2)).toEqual([]);
  expect(scanRepos(app.root, 0)).toEqual([app.root]);
});

test("a slug collision between two roots is suffixed, not a failed scan", async () => {
  const { ui, app } = await twoRepos();
  setActiveWorkspace(reg, "acme");
  const first = addRepo(reg, { root: ui.root, project: "platform", slug: "ui" });
  const second = addRepo(reg, { root: app.root, project: "platform", slug: "ui" });
  expect(first.slug).toBe("ui");
  expect(second.slug).toBe("ui-2");
  expect(listRepos(reg).filter((r) => r.project === "platform").map((r) => r.slug).sort()).toEqual(["ui", "ui-2"]);
  // Re-adding by root still moves rather than duplicating.
  expect(addRepo(reg, { root: app.root, project: "tools" }).root).toBe(app.root);
  expect(listRepos(reg).filter((r) => r.root === app.root)).toHaveLength(1);
});

test("concepts merge across a workspace, and a question is answered from every repository", async () => {
  const { ui, app } = await twoRepos();
  const ws = setActiveWorkspace(reg, "acme");
  addRepo(reg, { root: ui.root, project: "platform", slug: "ui" });
  addRepo(reg, { root: app.root, project: "platform", slug: "app" });
  refreshLinks(reg, ws.id);

  // Both repositories are judged against their own vocabularies; `auth` is shared, `ui` is not.
  for (const [root, handleConcepts] of [
    [ui.root, [{ concept: "auth", confidence: 0.9 }, { concept: "rendering", confidence: 0.1 }]],
    [app.root, [{ concept: "auth", confidence: 0.8 }]],
  ] as const) {
    const graph = openGraph(root);
    const handles = graph.db.query<{ handle: string }, []>("SELECT handle FROM symbols WHERE kind != 'module'").all();
    writeFileSync(
      join(root, SGX_DIR, "semantic.json"),
      JSON.stringify({ model: "jev-1.13.0", judgements: handles.map((h) => ({ handle: h.handle, concepts: handleConcepts, api: 0.9, risk: 1 })) }),
    );
    await enrich(graph, { now: 1_700_000_000_000 });
    graph.close();
  }

  const scope = openScope(resolveScope(ui.root, { all: true }, openRegistry(home)));
  try {
    const merged = workspaceConcepts(scope);
    const auth = merged.find((c) => c.concept === "auth")!;
    expect(auth.repos.map((r) => r.repo).sort()).toEqual(["app", "ui"]);
    expect(auth.shared).toBe(true);
    expect(auth.symbols).toBe(auth.repos.reduce((n, r) => n + r.symbols, 0));

    // Sharing a concept is relatedness no import records.
    expect(conceptNeighbours(scope).map((c) => c.concept)).toContain("auth");

    const answered = federatedWhere(scope, "authentication sessions credentials");
    expect(answered.concepts.map((c) => c.concept)).toContain("auth");
    expect(new Set(answered.hits.map((h) => h.repo))).toEqual(new Set(["app", "ui"]));
    expect(answered.unenriched).toEqual([]);

    expect(workspaceOverview(scope).shared.some((c) => c.concept === "auth")).toBe(true);
  } finally {
    scope.close();
  }
});

test("a repository with no semantic layer is named rather than silently skipped", async () => {
  const { ui, app } = await twoRepos();
  setActiveWorkspace(reg, "acme");
  addRepo(reg, { root: ui.root, project: "platform", slug: "ui" });
  addRepo(reg, { root: app.root, project: "platform", slug: "app" });
  const scope = openScope(resolveScope(ui.root, { all: true }, openRegistry(home)));
  try {
    const r = federatedWhere(scope, "authentication");
    expect(r.unenriched.sort()).toEqual(["app", "ui"]);
    expect(r.hits).toEqual([]);
  } finally {
    scope.close();
  }
});
