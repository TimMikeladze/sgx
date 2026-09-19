import type { Command } from "../cli.ts";
import { parseFlags, withFreshGraph } from "../index/cli.ts";
import { intFlag } from "../render/cli.ts";
import { SessionLedger } from "../watch/ledger.ts";
import { DEFAULT_BUDGET, packContext } from "./pack.ts";

export const contextCommand: Command = {
  summary: "pack task-relevant context into a token budget",
  owner: "T4",
  run(ctx) {
    const flags = parseFlags(ctx.args, ["--budget", "--session"]);
    const task = flags.positional.join(" ");
    if (!task) {
      console.error('cairn context: needs a task, e.g. `cairn context "fix login retries" --budget 4000`');
      return 2;
    }
    const budget = intFlag("context", "--budget", flags.values.get("--budget"), DEFAULT_BUDGET);
    if (typeof budget === "string") {
      console.error(budget);
      return 2;
    }
    return withFreshGraph(ctx, (graph) => {
      const session = flags.values.get("--session");
      const result = packContext(graph, task, {
        budget,
        workingSet: flags.bools.has("--working-set"),
        ...(session ? { ledger: new SessionLedger(graph, session), fresh: flags.bools.has("--fresh") } : {}),
      });
      ctx.out(ctx.json ? JSON.stringify(result) : result.text);
      return 0;
    });
  },
};
