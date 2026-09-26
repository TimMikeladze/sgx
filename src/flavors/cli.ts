import type { Command } from "../cli.ts";
import { parseFlags, withFreshGraph } from "../index/cli.ts";
import { renderFlavors, renderRoutes } from "./render.ts";
import { routeReport } from "./routes.ts";
import { listFlavors } from "./store.ts";

export const flavorsCommand: Command = {
  summary: "detected frameworks and ecosystem flavors (--evidence; --routes lists routes, callers and unmatched endpoint references)",
  owner: "flavors",
  run(ctx) {
    const flags = parseFlags(ctx.args);
    const evidence = flags.bools.has("--evidence");
    const routes = flags.bools.has("--routes");
    return withFreshGraph(ctx, (graph) => {
      if (routes) {
        const report = routeReport(graph);
        ctx.out(ctx.json ? JSON.stringify(report) : renderRoutes(report));
        return 0;
      }
      const report = listFlavors(graph, { evidence });
      ctx.out(ctx.json ? JSON.stringify(report) : renderFlavors(report, evidence));
      return 0;
    });
  },
};

