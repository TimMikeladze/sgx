import type { Command } from "../cli.ts";
import { parseFlags, withFreshGraph } from "../index/cli.ts";
import { DEFAULT_MAP_BUDGET, repoMap } from "./map.ts";
import { outline } from "./outline.ts";
import { SessionLedger } from "../watch/ledger.ts";
import { parseRange, showSymbols } from "../watch/show.ts";
import type { Level } from "./symbols.ts";
import { outlineReach, showReach } from "../workspace/reach.ts";

/** A positive integer from a `--flag <n>` value, or a message naming the flag. */
export function intFlag(command: string, name: string, raw: string | undefined, fallback: number, min = 1): number | string {
  if (raw === undefined) return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n >= min ? n : `sgx ${command}: ${name} needs an integer >= ${min}`;
}

export const outlineCommand: Command = {
  summary: "skeleton of a file or directory",
  owner: "T4",
  run(ctx) {
    const flags = parseFlags(ctx.args);
    const target = flags.positional[0];
    if (!target) {
      console.error("sgx outline: needs a file or directory, e.g. `sgx outline src/auth/login.ts`");
      return 2;
    }
    return withFreshGraph(ctx, (graph) => {
      const result = outline(graph, target);
      if (!result) {
        // A path in a registered sibling repository is outlined from that repository's graph.
        const reach = outlineReach(graph, [target], process.cwd());
        if (reach.text) {
          ctx.out(ctx.json ? JSON.stringify(reach) : reach.text);
          return 0;
        }
        console.error(`sgx outline: nothing indexed at '${target}'`);
        return 1;
      }
      ctx.out(ctx.json ? JSON.stringify(result) : result.text);
      return 0;
    });
  },
};

export const showCommand: Command = {
  summary: "full source of symbols by handle",
  owner: "T4",
  run(ctx) {
    const flags = parseFlags(ctx.args, ["--level", "--session", "--range", "--around"]);
    if (flags.positional.length === 0) {
      console.error("sgx show: needs a handle, `path#name` or unique name, e.g. `sgx show @k3f9a`");
      return 2;
    }
    const level = intFlag("show", "--level", flags.values.get("--level"), 3, 0);
    if (typeof level === "string" || level > 3) {
      console.error(typeof level === "string" ? level : "sgx show: --level is 0, 1, 2 or 3");
      return 2;
    }
    const rawRange = flags.values.get("--range");
    const range = rawRange === undefined ? undefined : parseRange(rawRange);
    if (range === null) {
      console.error(`sgx show: --range '${rawRange}' is not a line range like 40-80`);
      return 2;
    }
    const around = flags.values.get("--around");
    return withFreshGraph(ctx, (graph) => {
      const session = flags.values.get("--session");
      const { blocks, errors } = showReach(graph, flags.positional, {
        level: level as Level,
        lines: flags.bools.has("--lines"),
        full: flags.bools.has("--full"),
        ...(range ? { range } : {}),
        ...(around ? { around } : {}),
        ...(session ? { ledger: new SessionLedger(graph, session), fresh: flags.bools.has("--fresh") } : {}),
      });
      for (const e of errors) console.error(`sgx show: ${e}`);
      if (blocks.length > 0) ctx.out(ctx.json ? JSON.stringify(blocks) : blocks.map((b) => b.text).join("\n\n"));
      return errors.length > 0 ? 1 : 0;
    });
  },
};

export const mapCommand: Command = {
  summary: "budgeted repo map",
  owner: "T4",
  run(ctx) {
    const flags = parseFlags(ctx.args, ["--budget"]);
    const budget = intFlag("map", "--budget", flags.values.get("--budget"), DEFAULT_MAP_BUDGET);
    if (typeof budget === "string") {
      console.error(budget);
      return 2;
    }
    return withFreshGraph(ctx, (graph) => {
      const map = repoMap(graph, { budget });
      ctx.out(ctx.json ? JSON.stringify(map) : map.text);
      return 0;
    });
  },
};
