import { afterEach, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { main } from "../cli.ts";
import { openGraph, type Graph } from "../db/graph.ts";
import { indexRepo } from "../index/indexer.ts";
import { copyFixture, type TempRepo } from "../../test/helpers/repo.ts";
import { mapPreEdit, mapSessionDigest, mapShell, mapTouch } from "./hooks.ts";
import type { MapStore } from "./map.ts";
import { runMapAction } from "./ops.ts";
import { approve, saveMapFile } from "./policy.ts";
import { openRepoMap } from "./scope.ts";
import { seedMap } from "./seed.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function fixture(): Promise<{ repo: TempRepo; graph: Graph; map: MapStore }> {
  const repo = await copyFixture();
  const graph = openGraph(repo.root);
  cleanups.push(async () => {
    graph.close();
    await repo.cleanup();
  });
  await indexRepo(graph);
  return { repo, graph, map: openRepoMap(graph) };
}

const agent = { by: "agent" as const, session: "s1" };

test("deciding writes an ADR covering the anchored files, and .sgx/map.json is committed", async () => {
  const { repo, graph, map } = await fixture();
  map.add("Auth", "root", { files: ["src/auth/login.ts"] });
  await runMapAction(map, graph, { action: "add", label: "Session store", parent: "Auth", kind: "decision", options: ["Memory", "Redis"] }, agent, repo.root);
  const r = await runMapAction(map, graph, { action: "decide", node: "Session store", chosen: "redis" }, agent, repo.root);
  expect(r.text).toContain("recorded in docs/decisions/session-store.md");
  const adr = readFileSync(join(repo.root, "docs/decisions/session-store.md"), "utf8");
  expect(adr).toContain("covers:\n  - src/auth/login.ts");
  expect(adr).toContain("**Decision:** Redis");
  expect(readFileSync(join(repo.root, ".sgx/.gitignore"), "utf8")).toContain("!map.json");
  expect(JSON.parse(readFileSync(join(repo.root, ".sgx/map.json"), "utf8")).nodes[0].label).toBe("Auth");
});

test("map.commit false in sgx.json writes no map file", async () => {
  const { repo, map } = await fixture();
  await writeFile(join(repo.root, "sgx.json"), JSON.stringify({ map: { commit: false } }));
  map.add("Auth");
  expect(saveMapFile(map, repo.root)).toBeNull();
  expect(existsSync(join(repo.root, ".sgx/map.json"))).toBe(false);
});

test("an anchored task cannot be marked done by the agent until its covering tests pass after the last edit", async () => {
  const { graph, map } = await fixture();
  map.add("Fix login", "root", { kind: "task", status: "doing", symbols: ["login"] });
  // tests/login.ts covers login but is not a runnable test file, so the gate cannot run it itself.
  expect((await runMapAction(map, graph, { action: "update", node: "Fix login", status: "done" }, agent)).text).toContain("run its covering tests first: tests/login.ts");

  mapShell(graph, "bun test tests/login.ts", false);
  expect((await runMapAction(map, graph, { action: "update", node: "Fix login", status: "done" }, agent)).text).toContain("last test run failed");
  mapShell(graph, "bun test tests/login.ts", true);
  expect((await runMapAction(map, graph, { action: "update", node: "Fix login", status: "done" }, agent)).ok).toBe(true);

  // An edit after the passing run reopens the gate; the human can still mark it done.
  map.update("Fix login", { status: "doing" });
  mapTouch(graph, "src/auth/login.ts", "edit");
  expect((await runMapAction(map, graph, { action: "update", node: "Fix login", status: "done" }, agent)).ok).toBe(false);
  expect((await runMapAction(map, graph, { action: "update", node: "Fix login", status: "done" }, { by: "human" })).ok).toBe(true);
});

test("with no run recorded (fx, opencode), the gate runs the covering tests itself and records them", async () => {
  const { repo, graph, map } = await fixture();
  const write = (ok: boolean) =>
    writeFile(join(repo.root, "tests/session.test.ts"), `import { expect, test } from "bun:test";\nimport { login } from "../src/auth/login.ts";\ntest("login", () => { expect(login({ id: 1, name: "Ada" }).token).toBe(${ok ? '"ada-short"' : '"nope"'}); });\n`);
  await write(false);
  await indexRepo(graph);
  map.add("Fix login", "root", { kind: "task", status: "doing", symbols: ["login"] });
  const failed = await runMapAction(map, graph, { action: "update", node: "Fix login", status: "done" }, agent);
  expect(failed.text).toContain("its covering test tests/session.test.ts fails");
  await write(true);
  expect((await runMapAction(map, graph, { action: "update", node: "Fix login", status: "done" }, agent)).ok).toBe(true);
  expect(map.events().filter((e) => e.type === "tests").map((e) => e.payload.passed)).toEqual([false, true]);
});

test("frozen refuses edits to anchored files; ask-first queues one approval request until approved", async () => {
  const { graph, map } = await fixture();
  map.add("Auth", "root", { files: ["src/auth/login.ts"] });
  map.add("Core", "root", {});
  map.add("Core a", "Core", { files: ["src/core/a.ts"] });

  expect(mapPreEdit(graph, "src/auth/login.ts")).toEqual({ allow: true });
  map.update("Auth", { flags: ["frozen"] });
  const frozen = mapPreEdit(graph, "src/auth/login.ts");
  expect(!frozen.allow && frozen.reason).toContain('"Auth" is frozen');

  // A flag on a parent covers what its children anchor.
  map.update("Core", { flags: ["ask-first"] });
  expect(mapPreEdit(graph, "src/core/a.ts").allow).toBe(false);
  expect(mapPreEdit(graph, "src/core/a.ts").allow).toBe(false);
  expect(map.inbox().filter((i) => i.kind === "ask")).toHaveLength(1);
  approve(map, "Core");
  expect(mapPreEdit(graph, "src/core/a.ts")).toEqual({ allow: true });
  expect(map.inbox().map((i) => i.kind)).toEqual(["approve"]);
});

test("session digest lists what waits on the user, the inbox and stale nodes; empty map says nothing", async () => {
  const { graph, map } = await fixture();
  expect(mapSessionDigest(graph, false)).toBe("");
  map.add("Store", "root", { kind: "decision", options: ["A", "B"] });
  map.add("Fix", "root", { kind: "task", status: "doing" });
  map.post("steer", "focus on auth first");
  map.focus("Fix");
  const start = mapSessionDigest(graph, false);
  expect(start).toContain("waiting on the user: Store [n1]");
  expect(start).toContain("[steer] focus on auth first");
  expect(start).toContain("tasks in progress: Fix [n2] doing");
  expect(start).not.toContain("you were working in");
  expect(mapSessionDigest(graph, true)).toContain("you were working in: Fix [n2]");
});

test("seed builds topics from the architecture lens with symbol anchors; reseeding adds nothing", async () => {
  const { graph, map } = await fixture();
  const first = seedMap(map, graph);
  expect(first.topics).toBeGreaterThan(3);
  expect(map.find("auth")?.anchors.some((a) => a.kind === "symbol")).toBe(true);
  // A parent module takes only its own files' symbols, not its submodules'.
  const auth = new Set(map.find("auth")!.anchors.map((a) => a.target));
  expect(map.find("src")!.anchors.some((a) => auth.has(a.target))).toBe(false);
  expect(seedMap(map, graph).topics).toBe(0);
});

test("sgx mindmap CLI: add, decide, needs, json view", async () => {
  const { repo } = await fixture();
  const out: string[] = [];
  const sgx = (...args: string[]) => main([...args, "--root", repo.root, "--no-refresh"], (t) => out.push(t));
  expect(await sgx("mindmap", "add", "Store", "--kind", "decision", "--option", "Memory", "--option", "Redis")).toBe(0);
  expect(await sgx("mindmap", "needs")).toBe(0);
  expect(out.at(-1)).toContain("[decision·open] Store [n1] {Memory | Redis}");
  expect(await sgx("mindmap", "decide", "Store", "Redis")).toBe(0);
  expect(await sgx("mindmap", "--json")).toBe(0);
  expect(JSON.parse(out.at(-1)!).children[0].chosen).toBe("Redis");
  expect(await sgx("mindmap", "bogus")).toBe(2);
  expect(await readFile(join(repo.root, "docs/decisions/store.md"), "utf8")).toContain("Redis");
});
