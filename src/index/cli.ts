import { openGraph, type Graph } from "../db/graph.ts";
import { federatedFind, federatedIndex, federatedStats } from "../workspace/federate.ts";
import { renderFederatedFind, renderFederatedIndex, renderFederatedStats } from "../workspace/render.ts";
import { renderFind } from "../render/find.ts";
import type { CliContext, Command } from "../cli.ts";
import { indexRepo, type IndexResult } from "./indexer.ts";
import { findSymbols, normalizeScope, type FindHit } from "./search.ts";
import { symbolsOfConcept } from "../semantic/store.ts";
import { maybeAutoEnrich } from "../semantic/auto.ts";
import { graphStats, renderStats } from "./stats.ts";
import { PULSE_FRAMES, withSpinner } from "../render/term.ts";

export interface Flags {
  positional: string[];
  values: Map<string, string>;
  bools: Set<string>;
}

/** Split command arguments into positionals, `--flag value` pairs (for `valued` flags) and bare flags. */
export function parseFlags(args: string[], valued: string[] = []): Flags {
  const f: Flags = { positional: [], values: new Map(), bools: new Set() };
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--") { f.positional.push(...args.slice(i + 1)); break; }
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      const name = eq < 0 ? a : a.slice(0, eq);
      if (valued.includes(name)) f.values.set(name, eq < 0 ? (args[++i] ?? "") : a.slice(eq + 1));
      else f.bools.add(name);
    } else f.positional.push(a);
  }
  return f;
}

/**
 * Open the graph for `ctx.root` and run the freshness pass first (skipped with --no-refresh).
 * Other commands build on this so short-lived CLI runs always see current code.
 */
export async function withFreshGraph<T>(ctx: CliContext, fn: (graph: Graph) => Promise<T> | T): Promise<T> {
  const graph = openGraph(ctx.root);
  try {
    if (!ctx.noRefresh) {
      // The refresh is the only slow step of a short command, so it is the one that animates.
      try {
        await withSpinner("refreshing the graph", () => indexRepo(graph));
      } catch (err) {
        // Another process (a hook, the MCP server) is writing the graph for longer than
        // busy_timeout. The refresh is best-effort: a one-epoch-stale graph beats a dead command.
        if ((err as { code?: unknown } | null)?.code !== "SQLITE_BUSY") throw err;
        console.error("sgx: the graph is busy in another process; using it as last indexed");
      }
    }
    return await fn(graph);
  } finally {
    graph.close();
  }
}

export function renderIndexResult(r: IndexResult): string {
  const counts = `${r.files} files · ${r.symbols} symbols · ${r.edges} edges`;
  if (!r.changed) return `up to date · ${counts} · epoch ${r.epoch} · ${Math.round(r.ms)} ms`;
  return `indexed ${r.parsed} of ${r.scanned} files (+${r.added} ~${r.updated} -${r.removed}) · ${counts} · epoch ${r.epoch} · ${Math.round(r.ms)} ms${r.gitMined ? " · history mined" : ""}`;
}

export const indexCommand: Command = {
  summary: "index or refresh the repository",
  owner: "T3",
  async run(ctx) {
    const flags = parseFlags(ctx.args);
    const graph = openGraph(ctx.root);
    try {
      const r = await withSpinner("indexing", () => indexRepo(graph, { force: flags.bools.has("--force") }));
      ctx.out(ctx.json ? JSON.stringify(r) : renderIndexResult(r));
      // Auto-enrichment is config-gated per repository (docs/spec.md §14): one line, one detached
      // child, and only when there is something to judge.
      maybeAutoEnrich(ctx.root, graph, {
        announce: ({ pending, log }) =>
          ctx.out(ctx.json ? JSON.stringify({ event: "auto-enrich", pending, log }) : `auto-enriching ${pending} symbol${pending === 1 ? "" : "s"} in the background · log: ${log}`),
      });
      return 0;
    } finally {
      graph.close();
    }
  },
  async federated(ctx, scope) {
    const rows = await withSpinner(`indexing ${scope.repos.length} repositories`, () => federatedIndex(scope, { force: parseFlags(ctx.args).bools.has("--force") }), { frames: PULSE_FRAMES });
    ctx.out(ctx.json ? JSON.stringify({ workspace: scope.workspace, repos: rows }) : renderFederatedIndex(rows));
    return 0;
  },
};

export const findCommand: Command = {
  summary: "search symbols by name",
  owner: "T3",
  run(ctx) {
    const flags = parseFlags(ctx.args, ["--limit", "--kind", "--concept", "--in"]);
    const query = flags.positional.join(" ");
    const concept = flags.values.get("--concept");
    if (!query && !concept) {
      console.error("sgx find: needs a query, e.g. `sgx find login` (or --concept <name>)");
      return 2;
    }
    const limit = flags.values.has("--limit") ? Number(flags.values.get("--limit")) : 20;
    if (!Number.isFinite(limit) || limit < 1) {
      console.error("sgx find: --limit needs a positive number");
      return 2;
    }
    return withFreshGraph(ctx, (graph) => {
      const opts = { limit, kind: flags.values.get("--kind"), in: flags.values.get("--in") };
      const hits = concept ? conceptHits(graph, concept, query, opts) : findSymbols(graph, query, opts);
      ctx.out(ctx.json ? JSON.stringify(hits) : renderFind(hits));
      return 0;
    });
  },
  federated(ctx, scope) {
    const flags = parseFlags(ctx.args, ["--limit", "--kind", "--in"]);
    const query = flags.positional.join(" ");
    if (!query) {
      console.error("sgx find: needs a query, e.g. `sgx find login`");
      return 2;
    }
    const limit = flags.values.has("--limit") ? Number(flags.values.get("--limit")) : 20;
    if (!Number.isFinite(limit) || limit < 1) {
      console.error("sgx find: --limit needs a positive number");
      return 2;
    }
    const r = federatedFind(scope, query, { limit, kind: flags.values.get("--kind"), in: flags.values.get("--in") });
    ctx.out(ctx.json ? JSON.stringify(r) : renderFederatedFind(r));
    return 0;
  },
};

/**
 * `--concept` filters to symbols the semantic layer assigned that concept, best confidence first.
 * `--kind` and `--in` narrow it the same way they narrow a name search.
 */
function conceptHits(graph: Graph, concept: string, query: string, opts: { limit: number; kind?: string; in?: string }): FindHit[] {
  const { limit, kind } = opts;
  const wanted = query.toLowerCase();
  const scope = normalizeScope(opts.in);
  return symbolsOfConcept(graph, concept, { limit: 500 })
    .filter((h) => !kind || h.kind === kind)
    .filter((h) => !scope || h.path === scope || h.path.startsWith(`${scope}/`))
    .filter((h) => !wanted || h.qualname.toLowerCase().includes(wanted) || h.name.toLowerCase().includes(wanted) || h.path.toLowerCase().includes(wanted))
    .slice(0, limit)
    .map((h) => ({ handle: h.handle, kind: h.kind, name: h.name, qualname: h.qualname, signature: h.signature, path: h.path, line: h.line, exported: h.api >= 0.5, score: -h.confidence }));
}

export const statsCommand: Command = {
  summary: "counts, languages, epoch and timings",
  owner: "T3",
  run(ctx) {
    return withFreshGraph(ctx, (graph) => {
      const s = graphStats(graph);
      ctx.out(ctx.json ? JSON.stringify(s) : renderStats(s));
      return 0;
    });
  },
  federated(ctx, scope) {
    const s = federatedStats(scope);
    ctx.out(ctx.json ? JSON.stringify(s) : renderFederatedStats(s));
    return 0;
  },
};
