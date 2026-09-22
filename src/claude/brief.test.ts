import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import { openGraph, type Graph } from "../db/graph.ts";
import { indexRepo } from "../index/indexer.ts";
import { fixtureWithHistory, type TempRepo } from "../../test/helpers/repo.ts";
import { loadState } from "./adaptive.ts";
import { preEditBrief, readPrefetch, type BriefState } from "./brief.ts";

const repos: TempRepo[] = [];
afterEach(async () => {
  while (repos.length) await repos.pop()!.cleanup();
});

async function indexed(): Promise<{ repo: TempRepo; graph: Graph }> {
  const repo = await fixtureWithHistory();
  repos.push(repo);
  const graph = openGraph(repo.root);
  await indexRepo(graph);
  return { repo, graph };
}

test("the pre-edit brief names the symbol under the edit, its callers, tests and co-change partners, once per session", async () => {
  const { repo, graph } = await indexed();
  const edit = { session: "s1", path: join(repo.root, "src/auth/login.ts"), oldString: 'throw new Error("invalid user")' };
  const text = preEditBrief(repo.root, graph, edit);
  expect(text).toContain("sgx: before editing login (src/auth/login.ts:");
  expect(text).toMatch(/callers \(\d+\): .*testLogin tests\/login\.ts:\d+/);
  expect(text).toContain("tests: tests/login.ts");
  // `login` is exported: whoever imports the file is named too, for a move or a rename.
  expect(text).toMatch(/imported by: .*tests\/login\.ts/);
  expect(text.split("\n").length).toBeLessThanOrEqual(6);

  // The same body in the same session is not briefed twice; another session is.
  expect(preEditBrief(repo.root, graph, edit)).toBe("");
  expect(preEditBrief(repo.root, graph, { ...edit, session: "s2" })).toContain("before editing login");
  expect((loadState(repo.root, "s1") as BriefState).briefed?.length).toBe(1);

  // A path outside the repository, or one the graph does not know, says nothing.
  expect(preEditBrief(repo.root, graph, { session: "s1", path: "/etc/hosts", oldString: "x" })).toBe("");
  expect(preEditBrief(repo.root, graph, { session: "s1", path: join(repo.root, "new.ts"), oldString: "x" })).toBe("");
  graph.close();
});

test("the read prefetch names where a file is used from and what covers it, skips files already read, and counts hits", async () => {
  const { repo, graph } = await indexed();
  const read = (path: string) => readPrefetch(repo.root, graph, { session: "s1", path: join(repo.root, path) });
  const first = read("src/auth/login.ts");
  expect(first).toContain("sgx: src/auth/login.ts is used from");
  expect(first).toContain("tests/login.ts (covers it): testLogin()");
  const state = () => loadState(repo.root, "s1") as BriefState;
  expect(state().prefetched).toContain("tests/login.ts");

  // Reading a predicted file is a hit, and a file already read is never predicted again.
  read("tests/login.ts");
  expect(state().prefetchHits).toBe(1);
  expect(read("src/auth/login.ts")).not.toContain("tests/login.ts");
  graph.close();
});
