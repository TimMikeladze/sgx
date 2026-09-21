import { createRootRoute, createRoute, createRouter } from "@tanstack/react-router";
import { AppShell } from "@/components/app-shell";
import { ContextPage, FileIndexPage, FilePage, HotspotsPage, ModulesPage, SymbolIndexPage, SymbolPage } from "@/pages/pages";
import { OverviewPage } from "@/pages/overview";
import { FlowPage } from "@/pages/flow";
import { GraphPage } from "@/pages/graph";
import { SearchPage } from "@/pages/search";
import { WorkspacePage } from "@/pages/workspace";
import { ConceptsPage } from "@/pages/concepts";
import { GitPage } from "@/pages/git";
import { UsagePage } from "@/pages/usage";
import { GithubPage } from "@/pages/github";
import { PullPage } from "@/pages/pull";
import { RunPage, RunsPage } from "@/pages/runs";

const rootRoute = createRootRoute({ component: AppShell });

const indexRoute = createRoute({ getParentRoute: () => rootRoute, path: "/", component: OverviewPage });

const searchRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/search",
  validateSearch: (s: Record<string, unknown>): { q: string } => ({ q: typeof s.q === "string" ? s.q : "" }),
  component: function Search() {
    return <SearchPage q={searchRoute.useSearch().q} />;
  },
});

const graphRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/graph",
  validateSearch: (s: Record<string, unknown>): { seed: string; depth: number; limit: number; kinds: string } => ({
    seed: typeof s.seed === "string" ? s.seed : "",
    depth: typeof s.depth === "number" && s.depth >= 1 && s.depth <= 3 ? Math.floor(s.depth) : 2,
    limit: typeof s.limit === "number" && s.limit >= 1 && s.limit <= 500 ? Math.floor(s.limit) : 180,
    kinds: typeof s.kinds === "string" ? s.kinds : "calls,references,imports,extends,implements,tests",
  }),
  component: function Graph() {
    return <GraphPage {...graphRoute.useSearch()} />;
  },
});

const flowRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/flow",
  validateSearch: (s: Record<string, unknown>): { lens: "architecture" | "feature"; expand: string; seed: string; depth: number } => ({
    lens: s.lens === "feature" ? "feature" : "architecture",
    expand: typeof s.expand === "string" ? s.expand : "",
    seed: typeof s.seed === "string" ? s.seed : "",
    depth: typeof s.depth === "number" && s.depth >= 1 && s.depth <= 6 ? Math.floor(s.depth) : 3,
  }),
  component: function Flow() {
    return <FlowPage {...flowRoute.useSearch()} />;
  },
});

const symbolIndexRoute = createRoute({ getParentRoute: () => rootRoute, path: "/symbol", component: SymbolIndexPage });
const symbolRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/symbol/$handle",
  component: function Symbol() {
    return <SymbolPage handle={symbolRoute.useParams().handle} />;
  },
});

const fileIndexRoute = createRoute({ getParentRoute: () => rootRoute, path: "/file", component: FileIndexPage });
const fileRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/file/$",
  component: function File() {
    return <FilePage path={fileRoute.useParams()._splat ?? ""} />;
  },
});

const modulesRoute = createRoute({ getParentRoute: () => rootRoute, path: "/modules", component: ModulesPage });
const hotspotsRoute = createRoute({ getParentRoute: () => rootRoute, path: "/hotspots", component: HotspotsPage });
const usageRoute = createRoute({ getParentRoute: () => rootRoute, path: "/usage", component: UsagePage });
const contextRoute = createRoute({ getParentRoute: () => rootRoute, path: "/context", component: ContextPage });
const workspaceRoute = createRoute({ getParentRoute: () => rootRoute, path: "/workspace", component: WorkspacePage });
const gitRoute = createRoute({ getParentRoute: () => rootRoute, path: "/git", component: GitPage });
const conceptsRoute = createRoute({ getParentRoute: () => rootRoute, path: "/concepts", component: ConceptsPage });
const githubRoute = createRoute({ getParentRoute: () => rootRoute, path: "/github", component: GithubPage });
const pullRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/github/$number",
  component: function Pull() {
    return <PullPage number={Number(pullRoute.useParams().number)} />;
  },
});

const runsRoute = createRoute({ getParentRoute: () => rootRoute, path: "/runs", component: RunsPage });
const runRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/runs/$id",
  component: function Run() {
    return <RunPage id={runRoute.useParams().id} />;
  },
});

const routeTree = rootRoute.addChildren([indexRoute, searchRoute, graphRoute, flowRoute, symbolIndexRoute, symbolRoute, fileIndexRoute, fileRoute, modulesRoute, hotspotsRoute, usageRoute, contextRoute, workspaceRoute, gitRoute, conceptsRoute, githubRoute, pullRoute, runsRoute, runRoute]);

export const router = createRouter({ routeTree, defaultPreload: "intent" });

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}
