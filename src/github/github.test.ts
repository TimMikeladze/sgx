import { afterEach, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { check } from "../analysis/check.ts";
import { openGraph, SGX_DIR } from "../db/graph.ts";
import { indexRepo } from "../index/indexer.ts";
import { fixtureWithHistory, type TempRepo } from "../../test/helpers/repo.ts";
import { ApiProvider } from "./api.ts";
import { FixtureProvider, fixtureProvider } from "./fixture.ts";
import { renderPullList, renderReview, reviewPull } from "./review.ts";
import { listIssues, listPulls, readPull, readRepo, pullsTouching } from "./store.ts";
import { ensureSynced, hasRemote, repoRef, syncGithub } from "./sync.ts";

const repos: TempRepo[] = [];
afterEach(async () => {
  while (repos.length) await repos.pop()!.cleanup();
});

/** Recorded responses pinned to paths that exist in the mini fixture, so the blast radius is real. */
const RECORDED = {
  repo: { slug: "acme/widgets", owner: "acme", name: "widgets", url: "https://github.com/acme/widgets", description: "the widgets", defaultBranch: "main", stars: 12, openIssues: 1 },
  pulls: [
    {
      number: 42,
      title: "Retry login twice on 503",
      body: "The IdP drops the first call after deploys.",
      state: "open",
      draft: false,
      author: "dana",
      base: "main",
      head: "login-retry",
      createdTs: 1_767_000_000,
      updatedTs: 1_767_100_000,
      mergedTs: 0,
      additions: 12,
      deletions: 3,
      labels: ["area:auth"],
      reviewDecision: "REVIEW_REQUIRED",
      url: "https://github.com/acme/widgets/pull/42",
      files: [
        { path: "src/auth/login.ts", status: "modified", additions: 9, deletions: 2 },
        { path: "src/auth/store.ts", status: "modified", additions: 3, deletions: 1 },
      ],
      reviews: [{ id: "r1", author: "sam", state: "APPROVED", submittedTs: 1_767_090_000, body: "Looks good." }],
      checks: [{ id: "c1", name: "test", status: "completed", conclusion: "failure", url: "https://example.invalid/c1" }],
    },
    {
      number: 41,
      title: "Format helper",
      state: "merged",
      author: "sam",
      base: "main",
      head: "format",
      updatedTs: 1_766_000_000,
      mergedTs: 1_766_000_000,
      additions: 4,
      deletions: 0,
      url: "https://github.com/acme/widgets/pull/41",
      files: [{ path: "src/util/format.ts", status: "modified", additions: 4, deletions: 0 }],
    },
  ],
  issues: [{ number: 9, title: "Login retries are undocumented", state: "open", author: "dana", labels: ["docs"], createdTs: 1_766_000_000, updatedTs: 1_766_500_000, url: "https://github.com/acme/widgets/issues/9" }],
};

/** A repo with the recorded responses on disk, indexed and synced through the fixture provider. */
async function synced(now = 1_700_000_000_000) {
  const repo = await fixtureWithHistory();
  repos.push(repo);
  await repo.git("remote", "add", "origin", "git@github.com:acme/widgets.git");
  const graph = openGraph(repo.root);
  await indexRepo(graph, { force: true });
  writeFileSync(join(repo.root, SGX_DIR, "github.json"), JSON.stringify(RECORDED));
  await syncGithub(graph, { now });
  return { repo, graph };
}

test("a recorded fixture on disk is used instead of the network", async () => {
  const { repo, graph } = await synced();
  expect(fixtureProvider(repo.root)).toBeInstanceOf(FixtureProvider);
  const stored = readRepo(graph)!;
  expect(stored).toMatchObject({ slug: "acme/widgets", provider: "fixture", stars: 12, defaultBranch: "main" });
  expect(listPulls(graph, { state: "all" }).map((p) => p.number)).toEqual([42, 41]);
  expect(listPulls(graph, { state: "open" }).map((p) => p.number)).toEqual([42]);
  expect(listIssues(graph, { state: "all" })).toHaveLength(1);
  const full = readPull(graph, 42)!;
  expect(full.files.map((f) => f.path)).toEqual(["src/auth/login.ts", "src/auth/store.ts"]);
  expect(full.reviews[0]).toMatchObject({ author: "sam", state: "APPROVED" });
  expect(full.checks[0]).toMatchObject({ name: "test", conclusion: "failure" });
  expect(full.labels).toEqual(["area:auth"]);
  graph.close();
});

test("a pull request resolves to symbols, callers, tests and reviewers", async () => {
  const { graph } = await synced();
  const review = reviewPull(graph, 42)!;
  expect(review.indexed).toEqual(["src/auth/login.ts", "src/auth/store.ts"]);
  expect(review.unindexed).toEqual([]);
  expect(review.symbols.some((s) => s.qualname === "login")).toBe(true);
  expect(review.impact!.callerCount).toBeGreaterThan(0);
  expect(review.impact!.tests).toContain("tests/login.ts");
  expect(review.suggestedReviewers[0]?.email).toBe("author@example.com");
  expect(review.summary).toContain("symbol");
  expect(renderReview(review)).toContain("#42");
  expect(renderPullList(listPulls(graph, { state: "all" }))).toContain("#42");

  expect(pullsTouching(graph, "src/auth/login.ts").map((p) => p.number)).toEqual([42]);
  expect(pullsTouching(graph, "src/core/a.ts")).toEqual([]);
  expect(reviewPull(graph, 999999)).toBeNull();
  graph.close();
});

test("syncing again updates a pull request without dropping older ones", async () => {
  const { repo, graph } = await synced();
  const later = { ...RECORDED, pulls: [{ ...RECORDED.pulls[0]!, title: "Retry login three times", state: "merged", files: [{ path: "src/auth/login.ts", status: "modified", additions: 20, deletions: 2 }] }] };
  writeFileSync(join(repo.root, SGX_DIR, "github.json"), JSON.stringify(later));
  await syncGithub(graph, { now: 1_700_000_100_000 });

  const all = listPulls(graph, { state: "all" });
  expect(all.map((p) => p.number)).toEqual([42, 41]); // #41 was not in the response and survived
  expect(all[0]).toMatchObject({ title: "Retry login three times", state: "merged" });
  // The files of a pull request that *was* in the response are replaced, not merged.
  expect(readPull(graph, 42)!.files.map((f) => f.path)).toEqual(["src/auth/login.ts"]);
  graph.close();
});

test("reads refresh a stale cache and keep a fresh one", async () => {
  const { graph } = await synced(1_700_000_000_000);
  expect((await ensureSynced(graph, { now: 1_700_000_060_000 })).skipped).toBe("fresh");
  const refreshed = await ensureSynced(graph, { now: 1_700_009_999_999 });
  expect(refreshed.skipped).toBe("");
  expect(refreshed.synced?.provider).toBe("fixture");
  // Recorded responses are not a network call, so `offline` does not block them.
  expect((await ensureSynced(graph, { now: 1_700_019_999_999, offline: true })).skipped).toBe("");
  graph.close();
});

test("offline blocks the network provider, and a sync says so rather than reaching GitHub", async () => {
  const repo = await fixtureWithHistory();
  repos.push(repo);
  await repo.git("remote", "add", "origin", "git@github.com:acme/widgets.git");
  const graph = openGraph(repo.root);
  await indexRepo(graph); // no .sgx/github.json here, so the provider is the live API
  expect((await ensureSynced(graph, { offline: true })).skipped).toBe("offline");

  const previous = process.env.SGX_OFFLINE;
  process.env.SGX_OFFLINE = "1";
  try {
    await expect(syncGithub(graph, { provider: new ApiProvider({ token: "t" }) })).rejects.toThrow(/SGX_OFFLINE/);
    expect((await ensureSynced(graph)).skipped).toBe("offline");
  } finally {
    if (previous === undefined) delete process.env.SGX_OFFLINE;
    else process.env.SGX_OFFLINE = previous;
  }
  graph.close();
});

test("a repository with no remote gets a local slug and is never synced", async () => {
  const repo = await fixtureWithHistory();
  repos.push(repo);
  const graph = openGraph(repo.root);
  await indexRepo(graph);
  expect(repoRef(graph).owner).toBe("local");
  expect(hasRemote(graph)).toBe(false);
  expect((await ensureSynced(graph)).skipped).toBe("no-remote");
  graph.close();
});

test("check warns when a file you changed is also changed by an open pull request", async () => {
  const { repo, graph } = await synced();
  const path = join(repo.root, "src/auth/login.ts");
  await repo.write("src/auth/login.ts", `// local edit\n${await Bun.file(path).text()}`);

  const result = await check(graph, { mode: "diff" });
  const conflict = result.findings.find((f) => f.rule === "open-pr");
  expect(conflict).toBeDefined();
  expect(conflict!.severity).toBe("warn");
  expect(conflict!.path).toBe("src/auth/login.ts");
  expect(conflict!.message).toContain("#42");
  expect(conflict!.message).toContain("dana");

  // A merged pull request is not a conflict.
  expect(result.findings.some((f) => f.rule === "open-pr" && f.path === "src/util/format.ts")).toBe(false);
  graph.close();
});
