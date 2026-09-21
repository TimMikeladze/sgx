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
import { loadConfig } from "../index/config.ts";
import { renderFind } from "../render/find.ts";
import { hasApiKey, isEnriched, isOffline } from "./enrich.ts";
import { fixtureJudge } from "./fixture.ts";
import { DEFAULT_WHERE_LIMIT, matchConcepts, renderWhere, where, type ConceptMatch, type WhereResult } from "./query.ts";
import { cachedRoute, routeMatches, type RouteOptions } from "./route.ts";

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
  if (r.concepts.length === 0 && r.routed) return `no concept covers '${r.query}' (the model, ${r.routed.model}, chose none of these) — matching names instead`;
  if (r.concepts.length === 0) return `no concept matches '${r.query}' — matching names instead`;
  const by = r.routed ? ` (chosen by the model, ${r.routed.model})` : "";
  return `'${r.query}' reached ${r.concepts.map((c) => c.concept).join(", ")}${by} but no symbol cleared the confidence threshold — matching names instead`;
}

/** Words of a question that say what is asked, not what it is about. */
const QUESTION_WORDS = new Set(["a", "an", "and", "are", "by", "call", "callers", "calls", "code", "defined", "does", "do", "find", "for", "from", "function", "how", "in", "is", "of", "on", "or", "show", "that", "the", "to", "used", "uses", "what", "when", "where", "which", "who", "with", "work", "works"]);

/**
 * A question like "callers of estimateTokens" matches no name whole, but one of its words does.
 * Search each word that is not a question word, identifier-shaped ones first, and merge the hits.
 */
function findByWords(graph: Graph, query: string, limit: number): ReturnType<typeof findSymbols> {
  const words = [...new Set(query.split(/[^A-Za-z0-9_$.]+/).filter((w) => w.length > 2 && !QUESTION_WORDS.has(w.toLowerCase())))];
  const shape = (w: string): number => (/[a-z][A-Z]|_|\./.test(w) ? 0 : 1);
  const seen = new Set<string>();
  const out: ReturnType<typeof findSymbols> = [];
  for (const w of words.sort((a, b) => shape(a) - shape(b))) {
    for (const hit of findSymbols(graph, w, { limit })) {
      if (seen.has(hit.handle)) continue;
      seen.add(hit.handle);
      out.push(hit);
    }
    if (out.length >= limit) break;
  }
  return out.slice(0, limit);
}

/** `where` with the lexical fallback attached. Never an error while any hit exists. */
export function whereAnswer(
  graph: Graph,
  query: string,
  opts: { limit?: number; min?: number; concepts?: WhereResult["concepts"]; routed?: WhereResult["routed"] } = {},
): WhereAnswer {
  const limit = opts.limit ?? DEFAULT_WHERE_LIMIT;
  const result = where(graph, query, {
    limit,
    ...(opts.min === undefined ? {} : { min: opts.min }),
    ...(opts.concepts ? { concepts: opts.concepts } : {}),
    ...(opts.routed ? { routed: opts.routed } : {}),
  });
  if (result.hits.length > 0) return { result, fallback: [], text: renderWhere(result), empty: false };
  const whole = findSymbols(graph, query, { limit });
  const fallback = whole.length > 0 ? whole : findByWords(graph, query, limit);
  if (fallback.length === 0) return { result, fallback, text: renderWhere(result), empty: true };
  return { result, fallback, text: [reason(result), renderFind(fallback)].join("\n"), empty: false };
}

/** Why a `where` question did or did not reach the model. Every "no" is named so tests and callers agree. */
export type RouteDecision =
  | { route: true }
  | { route: false; reason: "strong-match" | "config-off" | "unenriched" | "offline" | "no-judge" };

/**
 * The routing policy, pure. An explicit `--route` always asks (when it can); otherwise only a
 * lexical answer that is weak or empty does, and only on an enriched repository with a judge to
 * ask. A strong lexical match never pays a round trip.
 */
export function decideRoute(graph: Graph, lexical: ConceptMatch[], opts: { explicit?: boolean; transport?: boolean } = {}): RouteDecision {
  if (!opts.explicit) {
    if (lexical.some((m) => m.strength === "strong")) return { route: false, reason: "strong-match" };
    if (loadConfig(graph.root).route === "off") return { route: false, reason: "config-off" };
  }
  if (!isEnriched(graph)) return { route: false, reason: "unenriched" };
  if (isOffline()) return { route: false, reason: "offline" };
  if (!opts.transport && !hasApiKey() && !fixtureJudge(graph.root)) return { route: false, reason: "no-judge" };
  return { route: true };
}

export interface AnswerWhereOptions {
  limit?: number;
  min?: number;
  /** `--route`: ask the model even when the lexical match is strong. */
  route?: boolean;
  /** The jev transport, for tests: an injected `fetch` and key. */
  jev?: RouteOptions;
  /** Called when routing fails; the answer is then the lexical one, unchanged. */
  onRouteError?(err: unknown): void;
}

/**
 * `where` as the CLI and the MCP tool both answer it: lexical first, then — on a weak or empty
 * match, or an explicit `--route` — one cached jev call. The model's abstention replaces a weak
 * lexical guess with nothing; a failed call leaves the lexical answer exactly as it was.
 */
export async function answerWhere(graph: Graph, query: string, opts: AnswerWhereOptions = {}): Promise<WhereAnswer & { decision: RouteDecision }> {
  const base = { ...(opts.limit === undefined ? {} : { limit: opts.limit }), ...(opts.min === undefined ? {} : { min: opts.min }) };
  const lexical = matchConcepts(graph, query);
  const decision = decideRoute(graph, lexical, { explicit: opts.route, transport: Boolean(opts.jev?.fetch) });
  if (decision.route) {
    try {
      const route = await cachedRoute(graph, query, opts.jev ?? {});
      if (route) {
        const routed = { model: route.model, cached: route.cached, abstain: route.abstain };
        return { ...whereAnswer(graph, query, { ...base, concepts: routeMatches(graph, route), routed }), decision };
      }
    } catch (err) {
      opts.onRouteError?.(err);
    }
  }
  return { ...whereAnswer(graph, query, { ...base, concepts: lexical }), decision };
}
