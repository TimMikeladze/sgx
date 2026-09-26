import type { CliContext, Command } from "../cli.ts";
import { parseFlags, withFreshGraph } from "../index/cli.ts";
import { intFlag } from "../render/cli.ts";
import { forgetRecall, ingestRecall } from "./ingest.ts";
import { RECALL_LIMIT, type RecallKind, liveSession, recall, renderRecall } from "./query.ts";

const USAGE = "usage: sgx recall <text> [--kind turn|commit|branch] [--since 14d] [--limit n] | sgx recall --forget <session> | --forget-since 1d | --forget-all";

/** `14d`, `12h`, `30m`, `2w` before now, in milliseconds since the epoch. */
export function parseSince(v: string, now = Date.now()): number | undefined {
  const m = /^(\d+)([mhdw])$/.exec(v.trim());
  if (!m) return undefined;
  const unit = { m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 }[m[2] as "m" | "h" | "d" | "w"];
  return now - Number(m[1]) * unit;
}

export const recallCommand: Command = {
  summary: "Search what agents said and what was committed: turns, commits, branches",
  owner: "T16",
  run(ctx: CliContext) {
    const flags = parseFlags(ctx.args, ["--kind", "--since", "--limit", "--forget", "--forget-since"]);
    const kind = flags.values.get("--kind") as RecallKind | undefined;
    if (kind && !["turn", "commit", "branch"].includes(kind)) {
      console.error(USAGE);
      return 2;
    }
    const sinceRaw = flags.values.get("--since") ?? flags.values.get("--forget-since");
    const since = sinceRaw === undefined ? undefined : parseSince(sinceRaw);
    if (sinceRaw !== undefined && since === undefined) {
      console.error("sgx recall: --since takes a duration like 30m, 12h, 14d or 2w");
      return 2;
    }
    const forget = flags.values.get("--forget");
    const forgetting = forget !== undefined || flags.values.has("--forget-since") || flags.bools.has("--forget-all");
    const text = flags.positional.join(" ").trim();
    if (!forgetting && !text) {
      console.error(USAGE);
      return 2;
    }
    const limit = intFlag("recall", "--limit", flags.values.get("--limit"), RECALL_LIMIT);
    if (typeof limit === "string") {
      console.error(limit);
      return 2;
    }
    return withFreshGraph(ctx, async (graph) => {
      if (forgetting) {
        const n = forgetRecall(graph, flags.bools.has("--forget-all") ? { all: true } : forget ? { session: forget } : { since });
        ctx.out(ctx.json ? JSON.stringify({ forgotten: n }) : `forgot ${n} recall row${n === 1 ? "" : "s"}`);
        return 0;
      }
      await ingestRecall(graph);
      const hits = recall(graph, text, { ...(kind ? { kind } : {}), ...(since ? { since } : {}), limit, excludeSession: liveSession(graph) });
      ctx.out(ctx.json ? JSON.stringify({ hits }) : renderRecall(text, hits));
      return 0;
    });
  },
};
