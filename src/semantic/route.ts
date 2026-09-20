/**
 * Routing a question to a concept with one model call. Concept matching is lexical, so
 * "where do we prove who the caller is" never reaches `auth` on its own. This closes that gap for
 * an explicit query — one `choice` over the stored vocabulary, ~250 ms — and is never on by default,
 * because nothing else in sgx puts the network on a query path.
 */
import type { Graph } from "../db/graph.ts";
import { JevJudge, type JevOptions } from "./jev.ts";
import { listConcepts } from "./store.ts";
import type { ConceptMatch } from "./query.ts";
import type { Vocabulary } from "./types.ts";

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

/** Concepts the question is about, as the model ranks them. Empty when nothing is enriched. */
export async function routeConcepts(graph: Graph, question: string, opts: JevOptions & { limit?: number } = {}): Promise<ConceptMatch[]> {
  const vocabulary = storedVocabulary(graph);
  if (vocabulary.concepts.size === 0) return [];
  const judge = new JevJudge({ ...opts, concurrency: 1 });
  const counts = new Map(listConcepts(graph, { used: true }).map((c) => [c.name, c.symbols]));
  // The question is the subject and the vocabulary is the choice: the same primitive the enrichment
  // pass uses, pointed the other way.
  const { judgements } = await judge.judge(
    [{ handle: "question", qualname: question, kind: "question", path: "", signature: "", doc: "", source: question }],
    vocabulary,
  );
  const j = judgements[0];
  if (!j) return [];
  return j.concepts
    .slice(0, opts.limit ?? 2)
    .filter((c) => c.confidence > 0.1)
    .map((c) => ({ concept: c.concept, detail: vocabulary.concepts.get(c.concept) ?? "", symbols: counts.get(c.concept) ?? 0, via: "detail" as const, score: c.confidence }));
}
