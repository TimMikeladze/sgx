import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JSONValue, QuestionSchema } from "jevlang";
import { openGraph } from "../../db/graph.ts";
import { gitOk } from "../../git/git.ts";
import { indexRepo } from "../../index/indexer.ts";
import { makeTempRepo } from "../../../test/helpers/repo.ts";
import type { Asker } from "../../loop/jev.ts";
import { mergeConfig } from "../config.ts";
import { loadPlugins } from "../plugin.ts";
import { emptyBase, runBuild } from "../run.ts";
import { appName, appTasks, bunAppPlugin, scaffoldStage, writeScaffold } from "./bun-app.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

const calm: Asker = {
  kind: "test",
  async ask(_state: JSONValue, questions: Record<string, QuestionSchema>) {
    const answers: Record<string, JSONValue> = {};
    for (const id of Object.keys(questions)) answers[id] = { type: "noul", noul: 0.05 };
    return { answers, model: "test-judge", requestId: null, usage: null };
  },
};

test("the scaffold is written, not generated: the same files every time, and never overwritten", () => {
  const dir = mkdtempSync(join(tmpdir(), "sgx-bunapp-"));
  const written = writeScaffold(dir, "notes");
  expect(written).toContain("package.json");
  expect(written).toContain("src/db/schema.ts");
  expect(written).toContain("tsconfig.json");

  const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { name: string; dependencies: Record<string, string>; devDependencies: Record<string, string>; scripts: Record<string, string> };
  expect(pkg.name).toBe("notes");
  expect(pkg.dependencies["drizzle-orm"]).toBeDefined();
  expect(pkg.devDependencies["drizzle-kit"]).toBeDefined();
  // The build type-checks before it bundles, so a type error cannot reach a green build.
  expect(pkg.scripts.build).toContain("tsc --noEmit");

  const tsconfig = JSON.parse(readFileSync(join(dir, "tsconfig.json"), "utf8")) as { compilerOptions: Record<string, unknown> };
  expect(tsconfig.compilerOptions.strict).toBe(true);
  expect(tsconfig.compilerOptions.noUncheckedIndexedAccess).toBe(true);
  // Measured, not assumed: without these the shell does not type-check or migrate at all —
  // `@types/bun` for `bun:sqlite`, `skipLibCheck` for Drizzle's and Vite's clashing declarations,
  // and `better-sqlite3` because drizzle-kit does not use bun:sqlite.
  expect(tsconfig.compilerOptions.skipLibCheck).toBe(true);
  expect(pkg.devDependencies["@types/bun"]).toBeDefined();
  expect(pkg.devDependencies["better-sqlite3"]).toBeDefined();
  // `index.html` loads `src/main.ts`, so the shell ships one: the build is green from commit one.
  expect(written).toContain("src/main.ts");
  // The schema is the source of truth, and the row types are inferred from it.
  expect(readFileSync(join(dir, "src/db/schema.ts"), "utf8")).toContain("InferSelectModel");
  expect(readFileSync(join(dir, "src/db/client.ts"), "utf8")).toContain("drizzle-orm/bun-sqlite");

  // A second pass writes nothing: a worker's edits are never clobbered by the scaffold.
  writeFileSync(join(dir, "src/db/schema.ts"), "// mine\n");
  expect(writeScaffold(dir, "notes")).toEqual([]);
  expect(readFileSync(join(dir, "src/db/schema.ts"), "utf8")).toBe("// mine\n");
});

test("the plan is six tasks from one line, schema first, each carrying only its own rules", () => {
  const tasks = appTasks("a notes app with tags");
  expect(tasks.map((t) => t.id)).toEqual(["scaffold", "schema", "server", "ui", "style", "readme"]);
  // Everything downstream infers its types from the schema, so the schema is a dependency of all.
  expect(tasks.find((t) => t.id === "server")?.deps).toEqual(["schema"]);
  expect(tasks.find((t) => t.id === "ui")?.deps).toEqual(["server"]);
  expect(tasks.find((t) => t.id === "style")?.deps).toEqual(["ui"]);

  const server = tasks.find((t) => t.id === "server")!;
  const style = tasks.find((t) => t.id === "style")!;
  // Sliced: the server task is not sent the design bar, and the style task is not sent the
  // validation rules. Both carry the house rules.
  expect(server.brief).toContain("Drizzle handle");
  expect(server.brief).not.toContain("default template");
  expect(style.brief).toContain("prefers-color-scheme");
  expect(style.brief).not.toContain("Bun.serve({ routes })");
  expect(server.brief).toContain("no `any`");
  expect(style.brief).toContain("no `any`");
});

test("the preset makes type-safety a check rather than an instruction", () => {
  const preset = bunAppPlugin.presets!["bun-app"]!;
  const config = mergeConfig(preset.config as unknown);
  expect(config.checks.map((c) => c.name)).toEqual(["typecheck", "build", "tests", "drift"]);
  expect(config.checks.find((c) => c.name === "typecheck")?.run).toBe("bun run typecheck");
  // The scaffold runs before the brief is packed, so the worker sees the project it will edit.
  expect(config.flow.slice(0, 4)).toEqual(["route", "scaffold", "context", "work"]);
  expect(config.human).toBe("none");
});

test("appName makes a directory-safe name out of the first words of a brief", () => {
  expect(appName("A notes app with tags")).toBe("a-notes-app");
  expect(appName("!!!")).toBe("app");
});

test("the scaffold stage writes into the worktree and the run plans without asking a model", async () => {
  const repo = await makeTempRepo("sgx-bunapp-run-");
  cleanups.push(() => repo.cleanup());
  await repo.write("README.md", "# empty\n");
  await repo.commit("first", "2024-01-01T00:00:00Z");
  const graph = openGraph(repo.root);
  cleanups.push(() => graph.close());
  await indexRepo(graph);

  const loaded = await loadPlugins(repo.root, ["bun-app"]);
  const result = await runBuild(graph, repo.root, "a notes app with tags", {
    config: mergeConfig({ ...(bunAppPlugin.presets!["bun-app"]!.config as object), attempts: 1 }),
    plugins: loaded,
    asker: calm,
    planOnly: true,
    runId: "bunapp-plan",
  });
  // Six tasks, from one line, with no planner call.
  expect(result.plan.map((p) => p.id)).toEqual(["scaffold", "schema", "server", "ui", "style", "readme"]);
  expect(result.plan.find((p) => p.id === "server")?.blockedBy).toContain("schema");

  // The stage itself, run against a directory: files written, install skipped (it is a network).
  const dir = mkdtempSync(join(tmpdir(), "sgx-bunapp-stage-"));
  const logged: string[] = [];
  const outcome = await scaffoldStage.run(
    { dir, config: {}, task: { id: "scaffold", title: "x", kind: "setup", brief: "a notes app" }, log: (e: string) => logged.push(e) } as never,
    { install: false },
  );
  expect(outcome.status).toBe("ok");
  expect(logged).toEqual(["scaffold"]);
  expect(existsSync(join(dir, "drizzle.config.ts"))).toBe(true);
});

test("the scaffold refuses a directory that already belongs to another project", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sgx-bunapp-occupied-"));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "sgx" }));
  const outcome = await scaffoldStage.run(
    { dir, config: {}, task: { id: "scaffold", title: "x", kind: "setup", brief: "a notes app" }, log: () => {} } as never,
    { install: false },
  );
  expect(outcome.status).toBe("stop");
  expect(outcome.reason).toContain("'sgx' already has a package.json here");
  // Nothing of the app was written beside it.
  expect(existsSync(join(dir, "drizzle.config.ts"))).toBe(false);
});

test("a greenfield retry finds its own scaffold and carries on, named after the app", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sgx-bunapp-retry-"));
  const scaffold = appTasks("a pick-em football game")[0]!;
  // The scaffold task has a check that counts: `setup` is no check's kind, and with only the
  // optional drift check left it could never pass.
  expect(scaffold.checks).toEqual(["typecheck"]);
  const ctx = { dir, config: { greenfield: true }, task: scaffold, log: () => {} } as never;
  expect((await scaffoldStage.run(ctx, { install: false })).status).toBe("ok");
  // The name is the app's, not the task's own wording.
  expect((JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { name: string }).name).toBe("a-pick-em");
  // Attempt two: the worktree holds attempt one's package.json, which is not someone else's.
  const again = await scaffoldStage.run(ctx, { install: false });
  expect(again.status).toBe("ok");
  expect(again.reason).toBe("already scaffolded");
});

test("a greenfield run bases its branch on an empty commit", async () => {
  const repo = await makeTempRepo("sgx-bunapp-green-");
  cleanups.push(() => repo.cleanup());
  await repo.write("package.json", JSON.stringify({ name: "host" }));
  await repo.commit("first", "2024-01-01T00:00:00Z");

  const sha = await emptyBase(repo.root);
  expect((await gitOk(repo.root, ["ls-tree", "-r", sha])).trim()).toBe("");
  expect((await gitOk(repo.root, ["rev-list", "--count", sha])).trim()).toBe("1");
  // The preset asks for it, so `runBuild` does not have to be told.
  expect(mergeConfig(bunAppPlugin.presets!["bun-app"]!.config as object).greenfield).toBe(true);
});
