/**
 * `where`, guaranteed to answer (docs/routing.md §Four rules, rule 1).
 *
 * A concept question on a repository with no semantic layer used to come back as an error telling
 * the agent to run `sgx enrich`. That is a dead end: the agent greps instead, and `improve` then
 * writes the failure into `.sgx/instructions.md` as a standing instruction never to call `where`
 * again. So a question the concept index cannot answer falls through to lexical name search — the
 * weaker answer, labelled as the weaker answer, which is still better than sending the agent back
 * to grep.
 */
import type { Graph } from "../db/graph.ts";
import { findSymbols, type FindHit } from "../index/search.ts";
import { renderFind } from "../render/find.ts";
import { DEFAULT_WHERE_LIMIT, renderWhere, where, type WhereResult } from "./query.ts";

export interface WhereAnswer {
  result: WhereResult;
  /** Lexical hits used because the concept index had nothing. */
  fallback: FindHit[];
  text: string;
  /** True only when neither the concepts nor the names matched: there is genuinely nothing to say. */
  empty: boolean;
}

/** Why the answer is the lexical one, in the agent's terms. */
function reason(r: WhereResult): string {
  if (r.unenriched) return "no semantic layer here (`sgx enrich` builds it) — matching names instead";
  if (r.concepts.length === 0) return `no concept matches '${r.query}' — matching names instead`;
  return `'${r.query}' reached ${r.concepts.map((c) => c.concept).join(", ")} but no symbol cleared the confidence threshold — matching names instead`;
}

/** `where` with the lexical fallback attached. Never an error while any hit exists. */
export function whereAnswer(graph: Graph, query: string, opts: { limit?: number; min?: number; concepts?: WhereResult["concepts"] } = {}): WhereAnswer {
  const limit = opts.limit ?? DEFAULT_WHERE_LIMIT;
  const result = where(graph, query, { limit, ...(opts.min === undefined ? {} : { min: opts.min }), ...(opts.concepts ? { concepts: opts.concepts } : {}) });
  if (result.hits.length > 0) return { result, fallback: [], text: renderWhere(result), empty: false };
  const fallback = findSymbols(graph, query, { limit });
  if (fallback.length === 0) return { result, fallback, text: renderWhere(result), empty: true };
  return { result, fallback, text: [reason(result), renderFind(fallback)].join("\n"), empty: false };
}
