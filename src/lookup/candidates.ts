import type { Graph } from "../db/graph.ts";
import { getCsr, pageRank } from "../context/csr.ts";
import { findSeeds, personalization } from "../context/seeds.ts";
import { lookupSymbol } from "../index/handles.ts";
import { languageDefinition } from "../parse/registry.ts";
import type { LangId } from "../parse/types.ts";
import { childrenOf, loadFileSyms, loadSymsById, renderSymbol, type Sources, type Sym, type Level } from "../render/symbols.ts";
import { estimateTokens } from "../render/tokens.ts";
import type { McpSession } from "../mcp/session.ts";
import { emptyReply, type CandidatesRequest, type CodeSymbol, type Coverage, type LookupReply, type Snapshot } from "./protocol.ts";
import { LookupStale } from "./snapshot.ts";

/** Reuse SGX's seed and PageRank primitives, but never turn a seedless query into a match. */
export function rankContextCandidates(graph: Graph, task: string): { symbol: Sym; score: number }[] {
  const seeds = findSeeds(graph, task);
  if (!seeds.weights.size) return [];
  const csr = getCsr(graph);
  const rank = pageRank(csr, personalization(csr, seeds));
  const nodes = Array.from({ length: csr.n }, (_, i) => i)
    .filter(i => !csr.isModule[i] && rank[i]! > 0)
    .sort((a, b) => rank[b]! - rank[a]! || csr.ids[a]! - csr.ids[b]!).slice(0, 150);
  const best = rank[nodes[0]!] || 1;
  return loadSymsById(graph, nodes.map(i => csr.ids[i]!)).map((symbol, i) => ({ symbol, score: rank[nodes[i]!]! / best }));
}
export function symbolRecord(graph: Graph, sources: Sources, symbol: Sym, level: Level, score: number | null = null): CodeSymbol {
  // Validate source even when rendering only an indexed signature.
  sources.get(symbol.path);
  return { handle: symbol.handle, path: symbol.path, qualname: symbol.qualname, kind: symbol.kind,
    start_line: symbol.startLine, end_line: symbol.endLine, body_hash: symbol.bodyHash,
    signature: symbol.signature.slice(0, 1000), doc: symbol.doc.slice(0, 1000),
    code: renderSymbol(symbol, level, sources, level === 2 ? childrenOf(loadFileSyms(graph, symbol.fileId)) : new Map(), { location: "path" }), level, score };
}
export function coverage(graph: Graph, paths: string[]): Coverage[] {
  return graph.stmt<{ path: string; lang: string; parse_status: Coverage["status"] }, [string]>(
    "SELECT path, lang, parse_status FROM files WHERE path IN (SELECT value FROM json_each(?)) OR parse_status = 'partial' ORDER BY path LIMIT 64",
  ).all(JSON.stringify(paths)).map(r => ({ path: r.path, status: r.parse_status,
    parser: !r.lang ? "none" : languageDefinition(r.lang as LangId)?.parser === "tree-sitter" ? "tree-sitter" : "structural" }));
}
export function validBudget(budget: number): void {
  if (!Number.isInteger(budget) || budget < 1 || budget > 50000) throw new Error("lookup-budget: expected 1..50000");
}
/** Convert only typed source races into structured stale; programming/protocol errors still raise. */
export async function withLookup(session: McpSession, fn: (g: Graph, s: Snapshot, sources: Sources) => LookupReply): Promise<LookupReply> {
  let snapshot: Snapshot | undefined;
  try { return await session.withLookupSnapshot((g, s, sources) => { snapshot = s; return fn(g, s, sources); }); }
  catch (e) {
    if (!(e instanceof LookupStale) || !snapshot) throw e;
    return emptyReply(snapshot, "stale", "snapshot-changed");
  }
}
export async function lookupCandidates(session: McpSession, request: CandidatesRequest): Promise<LookupReply> {
  validBudget(request.budget);
  // Requests arrive as JSON: a non-string query is a malformed request, not a TypeError from `.trim()`.
  if (typeof request.query !== "string" || !["symbol", "concept"].includes(request.kind) || !Number.isInteger(request.limit) || request.limit < 0 || request.limit > 32 ||
      (request.limit > 0 && !request.query.trim()) || typeof request.expand !== "boolean") throw new Error("lookup-candidates: invalid request");
  return withLookup(session, (graph, snapshot, sources) => {
    const out = emptyReply(snapshot);
    if (request.limit === 0) return out;
    let ranked: { symbol: Sym; score: number | null }[];
    if (request.kind === "symbol") {
      const found = lookupSymbol(graph, request.query);
      if ("none" in found) return emptyReply(snapshot, "not-found", "symbol-not-found");
      const rows = "symbol" in found ? [found.symbol] : found.candidates;
      ranked = loadSymsById(graph, rows.map(r => r.id)).map(symbol => ({ symbol, score: null }));
      if (rows.length > 1) out.status = "ambiguous";
    } else ranked = rankContextCandidates(graph, request.query);
    const limit = Math.min(request.limit, request.expand ? 32 : 16);
    out.truncated = ranked.length > limit;
    for (const { symbol, score } of ranked.slice(0, limit)) {
      let chosen: CodeSymbol | undefined;
      for (const level of [3, 2, 1, 0] as Level[]) {
        const row = symbolRecord(graph, sources, symbol, level, score);
        // At low fidelity, retain a compact signature rather than an oversized doc comment.
        if (level < 2) row.doc = "";
        if (estimateTokens(JSON.stringify([...out.candidates, row])) <= request.budget) { chosen = row; break; }
      }
      if (chosen) { out.candidates.push(chosen); if (chosen.level < 3) out.truncated = true; }
      else out.truncated = true;
    }
    out.context = out.candidates.map(c => c.code).join("\n\n");
    out.tokens = estimateTokens(out.context);
    out.coverage = coverage(graph, out.candidates.map(c => c.path));
    if (!out.candidates.length) { out.status = "not-found"; out.diagnostic = { code: ranked.length ? "evidence-budget" : "no-candidates", message: ranked.length ? "Candidates did not fit the evidence budget." : "No indexed evidence matches this query." }; }
    return out;
  });
}
