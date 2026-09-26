import { afterEach, expect, test } from "bun:test";
import { openGraph } from "../db/graph.ts";
import { indexRepo } from "../index/indexer.ts";
import { fixtureWithHistory, makeTempRepo, type TempRepo } from "../../test/helpers/repo.ts";
import { mineHistory } from "./mine.ts";
import { fileOwners, gitOverview, listAuthors, listCommits, commitDetail, matchCommits, renderStatus } from "./query.ts";
import { repoPath } from "./cli.ts";
import { parseRemoteUrl, readRefs, workingTree } from "./refs.ts";

const repos: TempRepo[] = [];
afterEach(async () => {
  while (repos.length) await repos.pop()!.cleanup();
});

async function indexed() {
  const repo = await fixtureWithHistory();
  repos.push(repo);
  const graph = openGraph(repo.root);
  await indexRepo(graph);
  return { repo, graph };
}

test("one log pass yields commits, per-file line counts, authors and owners", async () => {
  const { repo } = await indexed();
  const h = await mineHistory(repo.root);
  expect(h.commits).toBe(5);
  expect(h.log).toHaveLength(5);
  const newest = h.log[0]!;
  expect(newest.subject).toBe("format note");
  expect(newest.merge).toBe(false);
  expect(newest.files.map((f) => f.path)).toEqual(["src/util/format.ts"]);
  expect(newest.insertions).toBeGreaterThan(0);

  const initial = h.log[h.log.length - 1]!;
  expect(initial.subject).toBe("initial import");
  expect(initial.files.every((f) => f.status === "A")).toBe(true);

  expect(h.authors).toHaveLength(1);
  expect(h.authors[0]).toMatchObject({ email: "author@example.com", commits: 5 });
  expect(h.authors[0]!.insertions).toBeGreaterThan(0);
  expect(h.owners.find((o) => o.path === "src/auth/login.ts")).toMatchObject({ email: "author@example.com", commits: 4 });
});

test("indexing stores the commit log, ownership and refs; `git status` reads the live tree", async () => {
  const { repo, graph } = await indexed();
  expect(listCommits(graph, { limit: 10 })).toHaveLength(5);
  expect(listCommits(graph, { path: "src/util/format.ts" }).map((c) => c.subject)).toEqual(["format note", "initial import"]);
  expect(listCommits(graph, { path: "src/util/format.ts", author: "author@example.com" })).toHaveLength(2);
  expect(listCommits(graph, { path: "src/util/format.ts", author: "nobody@example.com" })).toHaveLength(0);
  expect(listAuthors(graph)[0]).toMatchObject({ email: "author@example.com", commits: 5 });

  const owners = fileOwners(graph, "src/auth/login.ts");
  expect(owners).toHaveLength(1);
  expect(owners[0]!.share).toBe(1);

  const head = listCommits(graph, { limit: 1 })[0]!;
  const detail = commitDetail(graph, head.sha.slice(0, 7));
  expect(detail?.sha).toBe(head.sha);
  expect(detail?.changed.map((f) => f.path)).toEqual(["src/util/format.ts"]);

  const refs = await readRefs(repo.root);
  expect(refs.branches.map((b) => b.name)).toEqual(["main"]);
  expect(refs.branches[0]!.isHead).toBe(true);
  expect(graph.db.query<{ n: number }, []>("SELECT count(*) AS n FROM branches").get()!.n).toBe(1);

  await repo.write("src/core/a.ts", "// dirty\n");
  await repo.write("new-file.ts", "export const x = 1;\n");
  const wt = await workingTree(repo.root);
  expect(wt.branch).toBe("main");
  expect(wt.clean).toBe(false);
  expect(wt.unstaged.map((e) => e.path)).toContain("src/core/a.ts");
  expect(wt.untracked).toContain("new-file.ts");

  const o = await gitOverview(graph);
  expect(o.commits).toBe(5);
  expect(renderStatus(o)).toContain("main");
  expect(renderStatus(o)).toContain("src/core/a.ts");
  graph.close();
});

test("a repository with no commits mines nothing rather than failing", async () => {
  const repo = await makeTempRepo();
  repos.push(repo);
  const h = await mineHistory(repo.root);
  expect(h).toMatchObject({ commits: 0, log: [], authors: [], owners: [] });
  const refs = await readRefs(repo.root);
  expect(refs.branches).toEqual([]);
  const wt = await workingTree(repo.root);
  expect(wt.clean).toBe(true);
  expect(wt.head).toBeNull();
});

test("remote URLs parse into host, owner and repo", () => {
  expect(parseRemoteUrl("git@github.com:acme/web.git")).toEqual({ host: "github.com", owner: "acme", repo: "web" });
  expect(parseRemoteUrl("https://github.com/acme/web")).toEqual({ host: "github.com", owner: "acme", repo: "web" });
  expect(parseRemoteUrl("ssh://git@gitlab.example.com/group/sub/web.git")).toEqual({ host: "gitlab.example.com", owner: "group/sub", repo: "web" });
  expect(parseRemoteUrl("not a url")).toEqual({ host: "", owner: "", repo: "" });
});

test("git show refuses wildcard and too-short shas instead of matching any commit", async () => {
  const { graph } = await indexed();
  const head = listCommits(graph, { limit: 1 })[0]!;
  expect(commitDetail(graph, "%")).toBeNull();
  expect(commitDetail(graph, head.sha.slice(0, 3))).toBeNull();
  expect(commitDetail(graph, head.sha.slice(0, 6).toUpperCase())?.sha).toBe(head.sha);
  expect(matchCommits(graph, "_%")).toEqual([]);
  graph.close();
});

test("history paths accept ./, absolute and subdirectory-relative spellings", () => {
  const root = "/repo";
  expect(repoPath(root, "./src/a.ts", root)).toBe("src/a.ts");
  expect(repoPath(root, "/repo/src/a.ts", root)).toBe("src/a.ts");
  expect(repoPath(root, "a.ts", "/repo/src")).toBe("src/a.ts");
  expect(repoPath(root, "../elsewhere.ts", root)).toBe("../elsewhere.ts");
});
