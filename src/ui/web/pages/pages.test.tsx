import { afterAll, beforeAll, expect, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from "@tanstack/react-router";
import { renderToStaticMarkup } from "react-dom/server";
import { AppShell } from "../components/app-shell";
import { join } from "node:path";
import { fixtureWithHistory, type TempRepo } from "../../../../test/helpers/repo.ts";
import { copyFileSync, writeFileSync } from "node:fs";
import { openGraph, SGX_DIR, type Graph } from "../../../db/graph.ts";
import { overview as repoOverview } from "../../api.ts";
import { reviewPull } from "../../../github/review.ts";
import { listIssues, listPulls, readRepo } from "../../../github/store.ts";
import { syncGithub } from "../../../github/sync.ts";
import { gitOverview, listAuthors, listCommits } from "../../../git/query.ts";
import { indexRepo } from "../../../index/indexer.ts";
import { enrich, estimateCost } from "../../../semantic/enrich.ts";
import { coverage, listConcepts, symbolsOfConcept } from "../../../semantic/store.ts";
import { workspaceOverview } from "../../../workspace/federate.ts";
import { MEMORY_REGISTRY, openRegistry } from "../../../workspace/registry.ts";
import { openScope, resolveScope } from "../../../workspace/scope.ts";
import { ConceptsPage } from "./concepts";
import { GitPage } from "./git";
import { GithubPage } from "./github";
import { PullPage } from "./pull";
import { WorkspacePage } from "./workspace";

let repo: TempRepo;
let graph: Graph;
let client: QueryClient;
let prNumber: number;

/** Render one of the new screens at `path` with the query cache already holding the server's answer. */
async function render(path: string, shell = false): Promise<string> {
  const root = createRootRoute(shell ? { component: AppShell } : {});
  const routes = [
    createRoute({ getParentRoute: () => root, path: "/workspace", component: WorkspacePage }),
    createRoute({ getParentRoute: () => root, path: "/git", component: GitPage }),
    createRoute({ getParentRoute: () => root, path: "/concepts", component: ConceptsPage }),
    createRoute({ getParentRoute: () => root, path: "/github", component: GithubPage }),
    createRoute({ getParentRoute: () => root, path: "/github/$number", component: () => <PullPage number={prNumber} /> }),
    createRoute({ getParentRoute: () => root, path: "/file/$", component: () => null }),
    createRoute({ getParentRoute: () => root, path: "/symbol/$handle", component: () => null }),
  ];
  const router = createRouter({ routeTree: root.addChildren(routes), history: createMemoryHistory({ initialEntries: [path] }) });
  await router.load();
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <RouterProvider router={router as never} />
    </QueryClientProvider>,
  );
}

beforeAll(async () => {
  repo = await fixtureWithHistory();
  graph = openGraph(repo.root);
  await indexRepo(graph);
  // Recorded responses on disk: the screens render real provider data without touching the network.
  writeFileSync(
    join(repo.root, SGX_DIR, "github.json"),
    JSON.stringify({
      repo: { slug: "acme/widgets", owner: "acme", name: "widgets", url: "https://github.com/acme/widgets", defaultBranch: "main", stars: 12 },
      pulls: [{
        number: 42, title: "Retry login twice on 503", state: "open", author: "dana", base: "main", head: "login-retry",
        createdTs: 1_767_000_000, updatedTs: 1_767_100_000, additions: 12, deletions: 3, labels: ["area:auth"], reviewDecision: "REVIEW_REQUIRED",
        url: "https://github.com/acme/widgets/pull/42",
        files: [{ path: "src/auth/login.ts", status: "modified", additions: 9, deletions: 2 }],
        reviews: [{ id: "r1", author: "sam", state: "APPROVED", submittedTs: 1_767_090_000, body: "Looks good." }],
        checks: [{ id: "c1", name: "test", status: "completed", conclusion: "success", url: "" }],
      }],
      issues: [{ number: 9, title: "Login retries are undocumented", state: "open", author: "dana", labels: ["docs"], createdTs: 1_766_000_000, updatedTs: 1_766_500_000, url: "" }],
    }),
  );
  await syncGithub(graph, { now: 1_700_000_000_000 });
  prNumber = listPulls(graph, { state: "all" })[0]!.number;

  const scope = openScope(resolveScope(repo.root, {}, openRegistry(MEMORY_REGISTRY)));
  const overview = workspaceOverview(scope);
  scope.close();

  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(["workspace"], overview);
  client.setQueryData(["git"], await gitOverview(graph));
  client.setQueryData(["git", "commits"], { commits: listCommits(graph, { limit: 100 }) });
  client.setQueryData(["git", "authors"], { authors: listAuthors(graph, 20) });
  client.setQueryData(["github"], { repo: readRepo(graph), pulls: listPulls(graph, { state: "all" }), issues: listIssues(graph, { state: "all" }) });
  client.setQueryData(["github", "pr", prNumber], reviewPull(graph, prNumber));
  client.setQueryData(["overview"], await repoOverview(graph));
  copyFileSync(join(import.meta.dir, "..", "..", "..", "..", "test", "fixtures", "semantic", "mini.json"), join(repo.root, SGX_DIR, "semantic.json"));
  await enrich(graph, { now: 1_700_000_000_000 });
  client.setQueryData(["concepts"], { concepts: listConcepts(graph, { used: true }), coverage: coverage(graph), estimate: estimateCost(graph, { limit: 300 }) });
  client.setQueryData(["concept", "auth"], { concept: "auth", symbols: symbolsOfConcept(graph, "auth") });
  client.setQueryData(["repos"], {
    workspace: "acme",
    active: "ui",
    repos: [
      { slug: "ui", name: "ui", project: "platform", root: "/w/ui", registered: true, epoch: 3 },
      { slug: "app", name: "app", project: "platform", root: "/w/app", registered: true, epoch: 4 },
    ],
  });
});

afterAll(async () => {
  graph.close();
  await repo.cleanup();
});

test("/workspace renders the repositories the scope serves", async () => {
  const html = await render("/workspace");
  expect(html).toContain("Workspace");
  expect(html).toContain(">Cross-repo imports<");
  // The cwd's repository is served even when it is not registered.
  expect(html).toContain("sgx-mini");
});

test("/git renders the working tree, the commit stream and the authors", async () => {
  const html = await render("/git");
  expect(html).toContain(">Working tree<");
  expect(html).toContain("format note");
  expect(html).toContain("auth tweak 3");
  expect(html).toContain("Test Author");
  expect(html).toContain("Select a commit");
});

test("/github renders pull requests and issues from the provider", async () => {
  const html = await render("/github");
  expect(html).toContain(`#${prNumber}`);
  expect(html).toContain(">Issues<");
  expect(html).toContain("/github/");
});

test("/github/:number renders a pull request's blast radius", async () => {
  const html = await render(`/github/${prNumber}`);
  expect(html).toContain(">Changed files<");
  expect(html).toContain(">Blast radius<");
  expect(html).toContain(">Downstream repositories<");
  expect(html).toContain(">Reviewers<");
  expect(html).toContain("Test Author");
});

test("the shell offers a repository picker when more than one repository is served", async () => {
  // The shell prints the page's own host; server rendering has no `location`.
  (globalThis as { location?: unknown }).location ??= { host: "127.0.0.1:4817" };
  const html = await render("/git", true);
  expect(html).toContain('aria-label="Repository"');
  expect(html).toContain(">platform/ui<");
  expect(html).toContain(">platform/app<");
  expect(html).toContain("acme · 2 repos");
  // The new screens are reachable from the nav.
  expect(html).toContain('href="/workspace"');
  expect(html).toContain('href="/github"');
  expect(html).toContain('href="/map"');
});

test("/concepts renders the vocabulary and a concept's symbols", async () => {
  const html = await render("/concepts");
  expect(html).toContain(">Concepts<");
  expect(html).toContain(">auth<");
  expect(html).toContain("jev-1.13.0");
  // The question box is answered from the index, so it needs no model call to render.
  expect(html).toContain('aria-label="Concept question"');
  expect(html).toContain("Pick a concept above");
});
