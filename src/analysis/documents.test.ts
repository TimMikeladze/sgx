import { afterEach, expect, test } from "bun:test";
import { openGraph, type Graph } from "../db/graph.ts";
import { indexRepo } from "../index/indexer.ts";
import { fixtureWithHistory, makeTempRepo, type TempRepo } from "../../test/helpers/repo.ts";
import { check } from "./check.ts";
import { coversMatcher, documentCovers, documentsCovering, listDocuments, resolveDocPath, staleDocuments } from "./documents.ts";
import { impact, resolveTargets } from "./impact.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function open(repo: TempRepo): Promise<Graph> {
  const graph = openGraph(repo.root);
  cleanups.push(async () => {
    graph.close();
    await repo.cleanup();
  });
  await indexRepo(graph);
  return graph;
}

const covers = (graph: Graph, doc: string) => documentCovers(graph, doc).map((c) => `${c.covered}${c.symbol ? `#${c.symbol}` : ""} ${c.confidence}`);

test("a covers glob, a link and a fenced path each document at their own confidence", async () => {
  const repo = await makeTempRepo("sgx-docs-");
  await repo.write("src/auth/login.ts", "export function login(): void {}\n");
  await repo.write("src/auth/store.ts", "export const store = 1;\n");
  await repo.write("src/util/format.ts", "export function formatName(): string { return ''; }\n");
  await repo.write("src/unrelated.ts", "export const x = 1;\n");
  await repo.write(
    "docs/auth.md",
    `---
title: Auth design
owner: platform
covers:
  - src/auth/**
---

# Auth

The [formatter](../src/util/format.ts#formatName) is used by it.

\`\`\`ts src/unrelated.ts
const x = 1;
\`\`\`
`,
  );
  const graph = await open(repo);

  expect(covers(graph, "docs/auth.md")).toEqual([
    "src/auth/login.ts 1",
    "src/auth/store.ts 1",
    "src/util/format.ts#formatName 0.9",
    "src/unrelated.ts 0.7",
  ]);
  // And the other direction, which is what `impact` and `check` ask.
  expect(documentsCovering(graph, ["src/auth/login.ts"]).map((d) => d.path)).toEqual(["docs/auth.md"]);
  expect(documentsCovering(graph, ["src/nothing.ts"])).toEqual([]);

  const summary = listDocuments(graph);
  expect(summary).toHaveLength(1);
  expect(summary[0]).toMatchObject({ path: "docs/auth.md", title: "Auth design", owner: "platform", covers: 4 });
});

test("edges follow the document: rewrite the covers glob and they move", async () => {
  const repo = await makeTempRepo("sgx-docs-");
  await repo.write("src/a.ts", "export const a = 1;\n");
  await repo.write("src/b.ts", "export const b = 1;\n");
  await repo.write("docs/d.md", "---\ncovers: src/a.ts\n---\n\n# D\n");
  const graph = await open(repo);
  expect(covers(graph, "docs/d.md")).toEqual(["src/a.ts 1"]);

  await repo.write("docs/d.md", "---\ncovers: src/b.ts\n---\n\n# D\n");
  await indexRepo(graph);
  expect(covers(graph, "docs/d.md")).toEqual(["src/b.ts 1"]);

  // A file that appears later must be picked up by a glob that already matched it.
  await repo.write("docs/d.md", "---\ncovers: src/**\n---\n\n# D\n");
  await indexRepo(graph);
  await repo.write("src/c.ts", "export const c = 1;\n");
  await indexRepo(graph);
  expect(covers(graph, "docs/d.md")).toEqual(["src/a.ts 1", "src/b.ts 1", "src/c.ts 1"]);
});

test("stale-doc fires when you change covered code and leave the document alone", async () => {
  const repo = await fixtureWithHistory();
  await repo.write("docs/auth.md", "---\ntitle: Auth\nowner: platform\ncovers: src/auth/**\n---\n\n# Auth\n");
  await repo.commit("document auth", "2026-01-02T10:00:00Z");
  const graph = await open(repo);

  // Nothing changed in the working tree yet.
  expect((await check(graph, { mode: "diff" })).findings.filter((f) => f.rule === "stale-doc")).toEqual([]);

  const file = `${repo.root}/src/auth/login.ts`;
  await Bun.write(file, `// edit\n${await Bun.file(file).text()}`);
  const changed = await check(graph, { mode: "diff" });
  const stale = changed.findings.filter((f) => f.rule === "stale-doc");
  expect(stale).toHaveLength(1);
  expect(stale[0]!.path).toBe("docs/auth.md");
  expect(stale[0]!.severity).toBe("warn");
  // The document was committed before two later commits touched login.ts.
  expect(stale[0]!.message).toContain("documents src/auth/login.ts, which you changed");
  expect(stale[0]!.message).toContain("commits behind it");
  expect(stale[0]!.message).toContain("owner: platform");

  // Editing the document alongside the code is exactly what the finding asks for.
  await Bun.write(`${repo.root}/docs/auth.md`, "---\ntitle: Auth\nowner: platform\ncovers: src/auth/**\n---\n\n# Auth\n\nUpdated.\n");
  expect((await check(graph, { mode: "diff" })).findings.filter((f) => f.rule === "stale-doc")).toEqual([]);
});

test("a deprecated document never goes stale, and --all sweeps the whole repository", async () => {
  const repo = await fixtureWithHistory();
  await repo.write("docs/old.md", "---\ntitle: Old\nstatus: deprecated\ncovers: src/auth/**\n---\n\n# Old\n");
  await repo.write("docs/live.md", "---\ntitle: Live\ncovers: src/auth/**\n---\n\n# Live\n");
  await repo.commit("documents", "2026-01-02T10:00:00Z");
  const graph = await open(repo);

  const all = await check(graph, { mode: "all" });
  const stale = all.findings.filter((f) => f.rule === "stale-doc").map((f) => f.path);
  expect(stale).toContain("docs/live.md");
  expect(stale).not.toContain("docs/old.md");

  expect(staleDocuments(graph).map((s) => s.doc)).toEqual(["docs/live.md"]);
});

test("impact reports the prose a change invalidates", async () => {
  const repo = await makeTempRepo("sgx-docs-");
  await repo.write("src/auth/login.ts", "export function login(): void {}\n");
  await repo.write("docs/auth.md", "---\ncovers: src/auth/**\n---\n\n# Auth\n");
  const graph = await open(repo);
  const found = resolveTargets(graph, ["login"]);
  expect("symbols" in found).toBe(true);
  const r = impact(graph, (found as { symbols: never[] }).symbols);
  expect(r.documents).toEqual([{ path: "docs/auth.md", confidence: 1 }]);
});

test("path resolution and covers matching", () => {
  expect(resolveDocPath("docs/auth.md", "../src/a.ts")).toBe("src/a.ts");
  expect(resolveDocPath("docs/auth.md", "./b.md")).toBe("docs/b.md");
  expect(resolveDocPath("docs/deep/a.md", "../../src/a.ts")).toBe("src/a.ts");
  expect(resolveDocPath("a.md", "/src/a.ts")).toBe("src/a.ts");

  expect(coversMatcher("src/auth/**")("src/auth/login.ts")).toBe(true);
  expect(coversMatcher("src/auth/**")("src/util/a.ts")).toBe(false);
  // A bare path matches itself; a bare directory matches everything under it, never a sibling.
  expect(coversMatcher("src/a.ts")("src/a.ts")).toBe(true);
  expect(coversMatcher("src/auth")("src/auth/login.ts")).toBe(true);
  expect(coversMatcher("src/auth")("src/authz/login.ts")).toBe(false);
});
