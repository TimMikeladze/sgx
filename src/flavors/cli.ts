import type { Command } from "../cli.ts";
import { parseFlags, withFreshGraph } from "../index/cli.ts";
import { renderFlavors } from "./render.ts";
import { listFlavors } from "./store.ts";

export const flavorsCommand: Command = {
  summary: "detected frameworks and ecosystem flavors",
  owner: "flavors",
  run(ctx) {
    const flags = parseFlags(ctx.args);
    const evidence = flags.bools.has("--evidence");
    return withFreshGraph(ctx, (graph) => {
      const report = listFlavors(graph, { evidence });
      ctx.out(ctx.json ? JSON.stringify(report) : renderFlavors(report, evidence));
      return 0;
    });
  },
};

