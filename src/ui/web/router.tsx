import { createRootRoute, createRoute, createRouter } from "@tanstack/react-router";
import { AppShell } from "@/components/app-shell";
import { ContextPage, FileIndexPage, FilePage, HotspotsPage, ModulesPage, SymbolIndexPage, SymbolPage } from "@/pages/pages";
import { OverviewPage } from "@/pages/overview";
import { GraphPage } from "@/pages/graph";
import { SearchPage } from "@/pages/search";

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
const contextRoute = createRoute({ getParentRoute: () => rootRoute, path: "/context", component: ContextPage });

const routeTree = rootRoute.addChildren([indexRoute, searchRoute, graphRoute, symbolIndexRoute, symbolRoute, fileIndexRoute, fileRoute, modulesRoute, hotspotsRoute, contextRoute]);

export const router = createRouter({ routeTree, defaultPreload: "intent" });

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}
