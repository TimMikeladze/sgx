/**
 * Routing a question to a concept with one model call. Concept matching is lexical, so
 * "where do we prove who the caller is" never reaches `auth` on its own. This closes that gap with
 * one `choice` over the stored vocabulary, ~250 ms, cached in SQLite per question and vocabulary
 * (docs/superpowers/plans/2026-09-21-second-model-proposal.md §A1). `where` spends it on its own
 * only when the lexical answer is weak or empty — see `answerWhere` in answer.ts.
 */
import { createHash } from "node:crypto";
import type { Graph } from "../db/graph.ts";
import { fixtureJudge, questionKey } from "./fixture.ts";
import { hasApiKey } from "./enrich.ts";
import { JevJudge, type JevOptions } from "./jev.ts";
import { listConcepts } from "./store.ts";
import type { ConceptMatch } from "./query.ts";
import type { ConceptScore, Vocabulary } from "./types.ts";

/** The vocabulary as stored, limited to concepts that actually have symbols. */
export function storedVocabulary(graph: Graph): Vocabulary {
  const concepts = new Map<string, string>();
  const kinds = new Map<string, "role" | "repo">();
  for (const c of listConcepts(graph, { used: true })) {
    concepts.set(c.name, c.detail);
    kinds.set(c.name, c.kind === "repo" ? "repo" : "role");
  }
  return { concepts, kinds };
}

/**
 * The abstention option. A `choice` question always picks something, so without a "none of these"
 * in the criteria the model is forced to name a concept for a question about none of them — the
 * same failure the lexical path has, bought at the price of a round trip. It is never returned as a
 * match: its probability is the model saying the vocabulary does not cover the question.
 */
export const NO_CONCEPT = "none of these";

const sha = (text: string): string => createHash("sha1").update(text).digest("hex").slice(0, 16);

/**
 * The vocabulary epoch a route is valid for: a fingerprint of the concepts a question can be routed
 * to — the ones in use — names and criteria. An enrichment pass that adds, drops or rewords a
 * concept changes it, and so does one whose re-judging empties a concept or brings one into use;
 * any other re-judging leaves it alone, so routes survive the passes that cannot change them.
 */
export function vocabularyEpoch(graph: Graph): string {
  const v = storedVocabulary(graph);
  return sha([...v.concepts].sort(([a], [b]) => (a < b ? -1 : 1)).map(([name, detail]) => `${name}\t${detail}`).join("\n"));
}

/** One routed question: the model's whole ranking, "none of these" split out. */
export interface Route {
  /** Real concepts, best first, as the model ranked them. */
  ranking: ConceptScore[];
  /** The model's probability that no concept covers the question. */
  abstain: number;
  model: string;
  /** True when the answer came from `route_cache`, not a call. */
  cached: boolean;
}

export interface RouteOptions extends JevOptions {
  limit?: number;
}

/**
 * Ask for a route. An injected `fetch` is the live transport under test; otherwise a route recorded
 * in `.sgx/semantic.json` wins over the network. A question the recording does not have goes to
 * jev when a key is set — a recording pins the questions it holds, not every question after it.
 */
async function askRoute(graph: Graph, question: string, stored: Vocabulary, opts: RouteOptions): Promise<Route> {
  const recorded = opts.fetch ? undefined : fixtureJudge(graph.root)?.routes.get(questionKey(question));
  let scores: ConceptScore[];
  let model: string;
  if (recorded) {
    scores = [...recorded].sort((a, b) => b.confidence - a.confidence);
    model = fixtureJudge(graph.root)!.model;
  } else if (!opts.fetch && !opts.apiKey && !hasApiKey()) {
    throw new Error(`'${question}' is not in the recorded routes, and there is no TypeSafe API key`);
  } else {
    const vocabulary: Vocabulary = {
      concepts: new Map([...stored.concepts, [NO_CONCEPT, "the question is not about any of the other concepts, or is too vague to place"]]),
      kinds: new Map([...stored.kinds, [NO_CONCEPT, "role" as const]]),
    };
    const judge = new JevJudge({ ...opts, concurrency: 1 });
    // The question is the subject and the vocabulary is the choice: the same primitive the
    // enrichment pass uses, pointed the other way.
    const { judgements, failed } = await judge.judge(
      [{ handle: "question", qualname: question, kind: "question", path: "", signature: "", doc: "", source: question }],
      vocabulary,
    );
    const j = judgements[0];
    if (!j) throw new Error(failed[0]?.reason ?? "the judge returned nothing");
    scores = j.concepts;
    model = j.model;
  }
  return {
    ranking: scores.filter((c) => c.concept !== NO_CONCEPT && stored.concepts.has(c.concept)),
    abstain: scores.find((c) => c.concept === NO_CONCEPT)?.confidence ?? 0,
    model,
    cached: false,
  };
}

/**
 * A route, from the cache when this question was routed against this vocabulary before. Failures
 * throw and are not cached: the next question may find the network back.
 */
export async function cachedRoute(graph: Graph, question: string, opts: RouteOptions = {}): Promise<Route | null> {
  const stored = storedVocabulary(graph);
  if (stored.concepts.size === 0) return null;
  const key = sha(questionKey(question));
  const vocab = vocabularyEpoch(graph);
  const hit = graph
    .stmt<{ concepts: string; abstain: number; model: string }, [string, string]>("SELECT concepts, abstain, model FROM route_cache WHERE question = ? AND vocab = ?")
    .get(key, vocab);
  if (hit) return { ranking: JSON.parse(hit.concepts) as ConceptScore[], abstain: hit.abstain, model: hit.model, cached: true };
  const route = await askRoute(graph, question, stored, opts);
  graph
    .stmt("INSERT OR REPLACE INTO route_cache (question, vocab, text, concepts, abstain, model, ts) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(key, vocab, questionKey(question), JSON.stringify(route.ranking), route.abstain, route.model, Date.now());
  return route;
}

/**
 * A route as `where` matches. Empty when the model prefers abstention over every real concept:
 * that is an answer — the vocabulary does not cover the question — not a failure.
 */
export function routeMatches(graph: Graph, route: Route, limit = 2): ConceptMatch[] {
  const best = route.ranking[0]?.confidence ?? 0;
  if (route.abstain >= best) return [];
  const stored = storedVocabulary(graph);
  const counts = new Map(listConcepts(graph, { used: true }).map((c) => [c.name, c.symbols]));
  return route.ranking
    .slice(0, limit)
    .filter((c) => c.confidence > 0.1)
    .map((c) => ({
      concept: c.concept,
      detail: stored.concepts.get(c.concept) ?? "",
      symbols: counts.get(c.concept) ?? 0,
      via: "model" as const,
      score: c.confidence,
      // The model judged the whole question, so a routed answer covers all of it by construction,
      // and its probability is calibrated: a routed match is never the weak kind.
      coverage: 1,
      words: 1,
      of: 1,
      strength: "strong" as const,
    }));
}

/** Concepts the question is about, as the model ranks them. Empty when nothing is enriched. */
export async function routeConcepts(graph: Graph, question: string, opts: RouteOptions = {}): Promise<ConceptMatch[]> {
  const route = await cachedRoute(graph, question, opts);
  return route ? routeMatches(graph, route, opts.limit) : [];
}
