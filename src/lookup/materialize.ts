import { lookupSymbol } from "../index/handles.ts";
import { loadSymsById, type Level } from "../render/symbols.ts";
import { estimateTokens } from "../render/tokens.ts";
import type { McpSession } from "../mcp/session.ts";
import { emptyReply, type MaterializeRequest, type LookupReply } from "./protocol.ts";
import { coverage, rankContextCandidates, symbolRecord, validBudget, withLookup } from "./candidates.ts";

export async function lookupMaterialize(session: McpSession, request: MaterializeRequest): Promise<LookupReply> {
  validBudget(request.budget);
  if (!request.handle?.startsWith("@")) throw new Error("lookup-handle: expected an indexed handle");
  return withLookup(session, (graph, snapshot, sources) => {
    const expected = request.expected;
    if (expected.root !== snapshot.root || expected.generation !== snapshot.generation || expected.epoch !== snapshot.epoch || expected.sgx_version !== snapshot.sgx_version)
      return emptyReply(snapshot, "stale", "snapshot-changed");
    const found = lookupSymbol(graph, request.handle);
    if (!("symbol" in found)) return emptyReply(snapshot, "not-found", "symbol-not-found");
    const primary = loadSymsById(graph, [found.symbol.id])[0]!;
    const out = emptyReply(snapshot);
    const related = rankContextCandidates(graph, request.handle).filter(r => r.symbol.handle !== request.handle);
    const ranked = [{ symbol: primary, score: null }, ...related.slice(0, 31)];
    out.truncated = related.length > 31;
    const blocks: string[] = [];
    for (const { symbol, score } of ranked) {
      let added = false;
      for (const level of [3, 2, 1, 0] as Level[]) {
        const row = symbolRecord(graph, sources, symbol, level, score);
        const text = [...blocks, row.code].join("\n\n");
        if (estimateTokens(text) <= request.budget) {
          blocks.push(row.code);
          if (!out.primary) out.primary = row; else out.related.push(row);
          if (level < 3) out.truncated = true;
          added = true; break;
        }
      }
      if (!added) {
        out.truncated = true;
        if (!out.primary) { out.primary = symbolRecord(graph, sources, primary, 0); out.primary.code = ""; }
      }
    }
    out.context = blocks.join("\n\n"); out.tokens = estimateTokens(out.context);
    out.coverage = coverage(graph, [out.primary!.path, ...out.related.map(c => c.path)]);
    return out;
  });
}
