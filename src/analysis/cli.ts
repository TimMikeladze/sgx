import type { Command } from "../cli.ts";
import { renderVerify, verifyEdit } from "./verify.ts";
import { withSpinner } from "../render/term.ts";
import type { Graph } from "../db/graph.ts";
import { parseFlags, withFreshGraph } from "../index/cli.ts";
import { intFlag } from "../render/cli.ts";
import { normalizePath } from "../render/outline.ts";
import { check, renderCheck } from "./check.ts";
import { documentCovers, documentsCovering, listDocuments, renderDocuments, renderDocumentsOf, renderStale, staleDocuments } from "./documents.ts";
import { DEFAULT_LIMIT, hotspots, renderHotspots } from "./hotspots.ts";
import { DEFAULT_DEPTH, diffTargets, impact, renderImpact, resolveTargets } from "./impact.ts";
import type { SymLite } from "./diff.ts";
import { testsFor } from "./tests.ts";
import { federatedHotspots, federatedImpact } from "../workspace/federate.ts";
import { renderFederatedHotspots, renderFederatedImpact } from "../workspace/render.ts";

/** Targets from `--diff` (the default with no arguments) or the positional arguments; a message string when they don't resolve. */
async function targetsOf(command: string, ctxGraph: Graph, positional: string[], diff: boolean): Promise<SymLite[] | string> {
  // No target means the working diff, as it does for the MCP tool: the reason to run either.
  if (diff || positional.length === 0) return diffTargets(ctxGraph);
  const found = resolveTargets(ctxGraph, positional);
  return "error" in found ? `sgx ${command}: ${found.error}` : found.symbols;
}

export const impactCommand: Command = {
  summary: "callers, tests and co-change for a target or the diff",
  owner: "T5",
  run(ctx) {
    const flags = parseFlags(ctx.args, ["--depth"]);
    const depth = intFlag("impact", "--depth", flags.values.get("--depth"), DEFAULT_DEPTH);
    if (typeof depth === "string") {
      console.error(depth);
      return 2;
    }
    return withFreshGraph(ctx, async (graph) => {
      const targets = await targetsOf("impact", graph, flags.positional, flags.bools.has("--diff"));
      if (typeof targets === "string") {
        console.error(targets);
        return flags.positional.length === 0 && !flags.bools.has("--diff") ? 2 : 1;
      }
      if (targets.length === 0) {
        ctx.out(ctx.json ? JSON.stringify({ targets: [], callers: [], tests: [], cochange: [], summary: "no changed symbols" }) : "no changed symbols");
        return 0;
      }
      const result = impact(graph, targets, depth);
      ctx.out(ctx.json ? JSON.stringify(result) : renderImpact(result));
      return 0;
    });
  },
  federated(ctx, scope) {
    const flags = parseFlags(ctx.args, ["--depth"]);
    const depth = intFlag("impact", "--depth", flags.values.get("--depth"), DEFAULT_DEPTH);
    if (typeof depth === "string") {
      console.error(depth);
      return 2;
    }
    if (flags.positional.length === 0) {
      console.error("sgx impact: needs a target across repositories (--diff is one repository at a time)");
      return 2;
    }
    const rows = federatedImpact(scope, flags.positional, depth);
    ctx.out(ctx.json ? JSON.stringify({ workspace: scope.workspace, repos: rows }) : renderFederatedImpact(rows));
    return rows.length === 0 ? 1 : 0;
  },
};

export const testsCommand: Command = {
  summary: "test files to run for a target or the diff",
  owner: "T5",
  run(ctx) {
    const flags = parseFlags(ctx.args);
    return withFreshGraph(ctx, async (graph) => {
      const targets = await targetsOf("tests", graph, flags.positional, flags.bools.has("--diff"));
      if (typeof targets === "string") {
        console.error(targets);
        return flags.positional.length === 0 && !flags.bools.has("--diff") ? 2 : 1;
      }
      const files = testsFor(graph, targets);
      if (ctx.json) ctx.out(JSON.stringify({ tests: files }));
      else if (files.length > 0) ctx.out(files.join("\n"));
      // stdout stays empty for pipes; stderr says why, since `| xargs bun test` then runs everything.
      else console.error(targets.length === 0 ? "sgx tests: no changed symbols" : "sgx tests: no test reaches the target");
      return 0;
    });
  },
};

export const checkCommand: Command = {
  summary: "edit-time guard findings",
  owner: "T5",
  run(ctx) {
    const flags = parseFlags(ctx.args, ["--file"]);
    const file = flags.values.get("--file");
    if (flags.bools.has("--file") || file === "") {
      console.error("sgx check: --file needs a path");
      return 2;
    }
    if (file !== undefined && flags.bools.has("--all")) {
      console.error("sgx check: use --file or --all, not both");
      return 2;
    }
    return withFreshGraph(ctx, async (graph) => {
      const result = await withSpinner(flags.bools.has("--all") ? "checking every contract" : "checking the diff", () => check(graph, { mode: flags.bools.has("--all") ? "all" : "diff", file }));
      ctx.out(ctx.json ? JSON.stringify(result) : renderCheck(result));
      return result.counts.error > 0 ? 1 : 0;
    });
  },
};

export const hotspotsCommand: Command = {
  summary: "churn x complexity x fan-in ranking",
  owner: "T5",
  run(ctx) {
    const flags = parseFlags(ctx.args, ["--limit"]);
    const limit = intFlag("hotspots", "--limit", flags.values.get("--limit"), DEFAULT_LIMIT);
    if (typeof limit === "string") {
      console.error(limit);
      return 2;
    }
    return withFreshGraph(ctx, (graph) => {
      const rows = hotspots(graph, limit);
      ctx.out(ctx.json ? JSON.stringify(rows) : renderHotspots(rows));
      return 0;
    });
  },
  federated(ctx, scope) {
    const limit = intFlag("hotspots", "--limit", parseFlags(ctx.args, ["--limit"]).values.get("--limit"), DEFAULT_LIMIT);
    if (typeof limit === "string") {
      console.error(limit);
      return 2;
    }
    const rows = federatedHotspots(scope, limit);
    ctx.out(ctx.json ? JSON.stringify(rows) : renderFederatedHotspots(rows));
    return 0;
  },
};

export const docsCommand: Command = {
  summary: "documents and the code they cover, and what has fallen behind",
  owner: "T5",
  run(ctx) {
    const flags = parseFlags(ctx.args);
    return withFreshGraph(ctx, (graph) => {
      if (flags.bools.has("--stale")) {
        const rows = staleDocuments(graph);
        ctx.out(ctx.json ? JSON.stringify(rows) : renderStale(rows));
        return rows.length === 0 ? 0 : 1;
      }
      const raw = flags.positional[0];
      if (raw === undefined) {
        const rows = listDocuments(graph);
        ctx.out(ctx.json ? JSON.stringify(rows) : renderDocuments(rows));
        return 0;
      }
      const target = normalizePath(graph, raw);
      const covering = documentsCovering(graph, [target]);
      const covers = documentCovers(graph, target);
      if (covering.length === 0 && covers.length === 0 && !graph.stmt<{ id: number }, [string]>("SELECT id FROM files WHERE path = ?").get(target)) {
        console.error(`sgx docs: no file '${raw}' in the graph`);
        return 1;
      }
      ctx.out(ctx.json ? JSON.stringify({ target, covering, covers }) : renderDocumentsOf(target, covering, covers));
      return 0;
    });
  },
};

/** `sgx verify-edit`: check, types, covering tests — one verdict on the working tree's change. */
export const verifyCommand: Command = {
  summary: "one verdict on the working tree's change: check, the type-check, then only the covering tests (--no-types, --no-tests)",
  owner: "T5",
  run(ctx) {
    const flags = parseFlags(ctx.args, []);
    return withFreshGraph(ctx, async (graph) => {
      const r = await verifyEdit(graph, { typecheck: !flags.bools.has("--no-types"), tests: !flags.bools.has("--no-tests") });
      ctx.out(ctx.json ? JSON.stringify(r) : renderVerify(r));
      return r.ok ? 0 : 1;
    });
  },
};
