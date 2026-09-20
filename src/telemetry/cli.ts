import type { Command } from "../cli.ts";
import { openGraph } from "../db/graph.ts";
import { parseFlags } from "../index/cli.ts";
import { clearUsage } from "./record.ts";
import { parseWindow, renderSessions, renderTrace, renderUsage, sessions, trace, usageSummary, type UsageFilter } from "./usage.ts";

/** `sgx usage` reads what the MCP server and the CLI recorded (docs/telemetry.md); it never indexes. */
export const usageCommand: Command = {
  summary: "how agents are using sgx: per-tool calls, latency, tokens returned and traces",
  owner: "T13",
  run(ctx) {
    const flags = parseFlags(ctx.args, ["--since", "--session", "--tool", "--surface", "--limit"]);
    const sinceText = flags.values.get("--since");
    let since: number | undefined;
    if (sinceText !== undefined) {
      const span = parseWindow(sinceText);
      if (span === null) {
        console.error("sgx usage: --since takes 90s, 30m, 24h, 7d or 2w");
        return 2;
      }
      since = Date.now() - span;
    }
    const surface = flags.values.get("--surface");
    if (surface !== undefined && surface !== "mcp" && surface !== "cli") {
      console.error("sgx usage: --surface takes mcp or cli");
      return 2;
    }
    const limitText = flags.values.get("--limit");
    const limit = limitText === undefined ? 40 : Number(limitText);
    if (!Number.isInteger(limit) || limit < 1) {
      console.error("sgx usage: --limit needs a positive integer");
      return 2;
    }
    const filter: UsageFilter = {
      ...(since === undefined ? {} : { since }),
      ...(flags.values.has("--session") ? { session: flags.values.get("--session")! } : {}),
      ...(flags.values.has("--tool") ? { tool: flags.values.get("--tool")! } : {}),
      ...(surface ? { surface } : {}),
    };

    const graph = openGraph(ctx.root);
    try {
      if (flags.bools.has("--clear")) {
        const dropped = clearUsage(graph);
        ctx.out(ctx.json ? JSON.stringify({ cleared: dropped }) : `cleared ${dropped} recorded call${dropped === 1 ? "" : "s"}`);
        return 0;
      }
      if (flags.bools.has("--trace")) {
        const rows = trace(graph, filter, limit);
        ctx.out(ctx.json ? JSON.stringify({ calls: rows }) : renderTrace(rows));
        return 0;
      }
      if (flags.bools.has("--sessions")) {
        const rows = sessions(graph, filter, limit);
        ctx.out(ctx.json ? JSON.stringify({ sessions: rows }) : renderSessions(rows));
        return 0;
      }
      const summary = usageSummary(graph, filter, { traceLimit: limit });
      ctx.out(ctx.json ? JSON.stringify(summary) : renderUsage(summary));
      return 0;
    } finally {
      graph.close();
    }
  },
};
