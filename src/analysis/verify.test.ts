import { afterEach, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openGraph } from "../db/graph.ts";
import { indexRepo } from "../index/indexer.ts";
import { fixtureWithHistory, type TempRepo } from "../../test/helpers/repo.ts";
import { renderVerify, typecheckCommand, typeErrorFiles, verifyEdit } from "./verify.ts";

const repos: TempRepo[] = [];
afterEach(async () => {
  while (repos.length) await repos.pop()!.cleanup();
});

test("type errors are attributed to the files the change did not touch", () => {
  const out = "src/a.ts(3,5): error TS2554: Expected 2 arguments, but got 1.\nsrc/b.ts(9,1): error TS2554: Expected 2 arguments, but got 1.\nsrc/a.ts(8,5): error TS2322: nope";
  expect(typeErrorFiles(out)).toEqual(["src/a.ts", "src/b.ts"]);
});

test("verify-edit: a clean tree verifies; a change that breaks a caller is named by the covering test, with the log on disk", async () => {
  const repo = await fixtureWithHistory();
  repos.push(repo);
  const graph = openGraph(repo.root);
  await indexRepo(graph);
  // The fixture declares a typecheck script; it is found but not run here (no npm on every runner).
  expect(typecheckCommand(repo.root)).toEqual(["npm", "run", "typecheck"]);

  const clean = await verifyEdit(graph, { typecheck: false });
  expect(clean.ok).toBe(true);
  expect(clean.steps.map((s) => `${s.name}:${s.status}`)).toEqual(["check:ok", "types:skipped", "tests:skipped"]);

  // `login` now requires a second argument its callers do not pass; the test that covers it fails.
  const file = join(repo.root, "src/auth/login.ts");
  writeFileSync(file, readFileSync(file, "utf8").replace("export function login(user: User, opts: LoginOpts = {}): Session {", 'export function login(user: User, opts: LoginOpts): Session {\n  if (!opts) throw new Error("opts required");'));
  await repo.write("package.json", JSON.stringify({ name: "fixture", scripts: { test: "bun test" } }));
  await indexRepo(graph);
  const broken = await verifyEdit(graph, { typecheck: false });
  expect(broken.ok).toBe(false);
  const tests = broken.steps.find((s) => s.name === "tests")!;
  expect(tests.status).toBe("failed");
  expect(tests.detail).toContain("tests/login.ts");
  const text = renderVerify(broken);
  expect(text.startsWith("not verified · ")).toBe(true);
  expect(text.split("\n")[1]).toMatch(/^FAIL tests/);
  expect(readFileSync(join(repo.root, broken.log), "utf8")).toContain("## tests (tests/login.ts)");
  graph.close();
});
