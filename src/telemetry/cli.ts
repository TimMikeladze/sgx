import type { Command } from "../cli.ts";
import { openGraph } from "../db/graph.ts";
import { parseFlags } from "../index/cli.ts";
import { clearUsage } from "./record.ts";
import { normalizeAgent } from "./agent.ts";
import { accumulate, finishGroups, isLocalGroup, parseWindow, renderGroups, renderSessions, renderTrace, renderUsage, sessions, trace, usageBy, usageSummary, type GroupBy, type UsageFilter } from "./usage.ts";
import { federatedUsage } from "../workspace/federate.ts";
import { openRegistryIfExists } from "../workspace/registry.ts";
import { targetForRoot } from "../workspace/scope.ts";
import { basename, resolve } from "node:path";

/** `sgx usage` reads what the MCP server and the CLI recorded (docs/telemetry.md); it never indexes. */
export const usageCommand: Command = {
  summary: "how agents are using sgx: calls by tool, agent, repo or project, latency and traces",
  owner: "T13",
  run(ctx) {
    const parsed = parseUsageArgs(ctx.args);
    if (typeof parsed === "number") return parsed;
    const { flags, filter, limit, by } = parsed;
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
      if (by && by !== "tool") {
        // `--by repo|project` over one repository is still a legitimate question: it is this
        // repository's row. A wider scope takes the federated path instead.
        const rows = isLocalGroup(by) ? usageBy(graph, filter, by) : finishGroups(accumulate(graph, filter, "tool", new Map(), () => repoKey(ctx.root, by)).values());
        ctx.out(ctx.json ? JSON.stringify({ by, rows }) : renderGroups(by, rows));
        return 0;
      }
      const summary = usageSummary(graph, filter, { traceLimit: limit });
      ctx.out(ctx.json ? JSON.stringify(summary) : renderUsage(summary));
      return 0;
    } finally {
      graph.close();
    }
  },
  /** Only the breakdowns run wide: a trace or a session list means little merged across repos. */
  federated(ctx, scope) {
    const parsed = parseUsageArgs(ctx.args);
    if (typeof parsed === "number") return parsed;
    const { filter, by } = parsed;
    const rows = federatedUsage(scope, filter, by ?? "tool");
    ctx.out(ctx.json ? JSON.stringify({ workspace: scope.workspace, repos: scope.repos.length, by: by ?? "tool", rows }) : renderGroups(by ?? "tool", rows));
    return 0;
  },
};

/** This repository's name in the registry, for a `--by repo|project` row; `-` when unregistered. */
function repoKey(root: string, by: "repo" | "project"): string {
  const reg = openRegistryIfExists();
  try {
    const target = reg ? targetForRoot(reg, root) : null;
    if (target) return by === "repo" ? target.slug : target.project || "-";
  } catch {
    // An unreadable registry is not worth failing a report over.
  } finally {
    reg?.close();
  }
  return by === "repo" ? (basename(resolve(root)) || "repo") : "-";
}

const GROUPS: GroupBy[] = ["tool", "agent", "surface", "session", "repo", "project"];

interface UsageArgs {
  flags: ReturnType<typeof parseFlags>;
  filter: UsageFilter;
  limit: number;
  by: GroupBy | undefined;
}

/** Flags shared by the single-repo and federated paths; a number is the exit code to return. */
function parseUsageArgs(args: string[]): UsageArgs | number {
  const flags = parseFlags(args, ["--since", "--session", "--tool", "--surface", "--limit", "--by", "--agent"]);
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
  const byText = flags.values.get("--by");
  if (byText !== undefined && !GROUPS.includes(byText as GroupBy)) {
    console.error(`sgx usage: --by takes ${GROUPS.join(", ")}`);
    return 2;
  }
  const limitText = flags.values.get("--limit");
  const limit = limitText === undefined ? 40 : Number(limitText);
  if (!Number.isInteger(limit) || limit < 1) {
    console.error("sgx usage: --limit needs a positive integer");
    return 2;
  }
  return {
    flags,
    limit,
    by: byText as GroupBy | undefined,
    filter: {
      ...(since === undefined ? {} : { since }),
      ...(flags.values.has("--session") ? { session: flags.values.get("--session")! } : {}),
      ...(flags.values.has("--tool") ? { tool: flags.values.get("--tool")! } : {}),
      ...(flags.values.has("--agent") ? { client: normalizeAgent(flags.values.get("--agent")!) } : {}),
      ...(surface ? { surface } : {}),
    },
  };
}
