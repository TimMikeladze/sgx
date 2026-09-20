/** Concept lookup. Everything here is SQLite: no query ever calls the model. */
import { stem } from "../terms.ts";
import type { Graph } from "../db/graph.ts";
import { listConcepts, symbolsOfConcept, MIN_CONFIDENCE, type ConceptHit, type ConceptRow } from "./store.ts";

/** Query and concept words meet after the same stemmer the context packer uses, so "retry" finds "retries". */
const terms = (text: string): string[] =>
  text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 2)
    .map(stem);

export interface ConceptMatch {
  concept: string;
  detail: string;
  symbols: number;
  /** Why it matched: the concept's name, or words in its description. */
  via: "name" | "detail";
  score: number;
}

/**
 * Concepts a question is about. The question's words are matched against concept names first and
 * their descriptions second, so "where do we retry failed calls" reaches `resilience` through its
 * description without any model call.
 */
/**
 * Below this a "match" is one stray word brushing a description, which produces confident-looking
 * nonsense. A question that scores under it gets no answer rather than a wrong one.
 */
export const MIN_MATCH_SCORE = 1.5;

export function matchConcepts(graph: Graph, query: string, limit = 3): ConceptMatch[] {
  const words = terms(query);
  if (words.length === 0) return [];
  const used = listConcepts(graph, { used: true });

  // A word shared by many descriptions says little; one that appears in a single description says a
  // lot. Without this, "service" scores like "sessions" and the answer is confident nonsense.
  const shared = new Map<string, number>();
  const detailsOf = new Map<string, Set<string>>();
  for (const c of used) {
    const t = new Set(terms(c.detail));
    detailsOf.set(c.name, t);
    for (const w of t) shared.set(w, (shared.get(w) ?? 0) + 1);
  }

  const out: ConceptMatch[] = [];
  for (const c of used) {
    const name = stem(c.name.toLowerCase());
    const detailTerms = detailsOf.get(c.name)!;
    let score = 0;
    let via: ConceptMatch["via"] = "detail";
    for (const w of words) {
      if (name === w) {
        score += 3;
        via = "name";
      } else if (name.startsWith(w) || w.startsWith(name)) {
        score += 1.5;
        via = "name";
      } else if (detailTerms.has(w)) score += MIN_MATCH_SCORE / Math.sqrt(shared.get(w) ?? 1);
    }
    if (score > 0) out.push({ concept: c.name, detail: c.detail, symbols: c.symbols, via, score });
  }
  out.sort((a, b) => b.score - a.score || b.symbols - a.symbols || (a.concept < b.concept ? -1 : 1));
  return out.filter((m) => m.score >= MIN_MATCH_SCORE).slice(0, limit);
}

export interface WhereResult {
  query: string;
  concepts: ConceptMatch[];
  hits: ConceptHit[];
  /** True when the repository has no semantic layer yet. */
  unenriched: boolean;
}

/** Symbols for a concept question, best confidence first, deduplicated across matched concepts. */
export function where(graph: Graph, query: string, opts: { limit?: number; min?: number; concepts?: ConceptMatch[] } = {}): WhereResult {
  const unenriched = graph.stmt<{ n: number }, []>("SELECT count(*) AS n FROM symbol_concepts").get()!.n === 0;
  const limit = Math.max(1, Math.min(opts.limit ?? 20, 200));
  // `concepts` is the routed answer when the caller spent a model call; otherwise match lexically.
  const matched = opts.concepts ?? matchConcepts(graph, query);
  const seen = new Set<string>();
  const hits: ConceptHit[] = [];
  for (const m of matched) {
    for (const hit of symbolsOfConcept(graph, m.concept, { limit, min: opts.min ?? MIN_CONFIDENCE })) {
      if (seen.has(hit.handle)) continue;
      seen.add(hit.handle);
      hits.push(hit);
    }
  }
  hits.sort((a, b) => b.confidence - a.confidence || (a.path < b.path ? -1 : 1) || a.line - b.line);
  return { query, concepts: matched, hits: hits.slice(0, limit), unenriched };
}

const pct = (x: number) => `${Math.round(x * 100)}%`;
const RISK = ["trivial", "moderate", "dangerous"];

export function renderWhere(r: WhereResult): string {
  if (r.unenriched) return "no semantic layer yet — run `sgx enrich`";
  if (r.concepts.length === 0) return `no concept matches '${r.query}' — try \`--route\` to ask the model`;
  if (r.hits.length === 0) return `${r.concepts.map((c) => c.concept).join(", ")} · no symbol above the confidence threshold`;
  const header = `${r.concepts.map((c) => `${c.concept} (${c.symbols})`).join(" · ")} · ${r.hits.length} symbols`;
  const width = Math.max(...r.hits.map((h) => (h.qualname || h.name).length));
  return [
    header,
    ...r.hits.map((h) => `${h.handle} ${pct(h.confidence).padStart(4)} ${h.concept.padEnd(14)} ${(h.qualname || h.name).padEnd(width)}  ${h.path}:${h.line}`),
  ].join("\n");
}

export function renderConcepts(rows: ConceptRow[]): string {
  if (rows.length === 0) return "no concepts yet — run `sgx enrich`";
  const width = Math.max(...rows.map((r) => r.name.length));
  return rows.map((r) => `${r.name.padEnd(width)}  ${String(r.symbols).padStart(5)}  ${r.kind === "role" ? "role" : "repo"}  ${r.detail}`).join("\n");
}

/** One symbol's semantic line for the symbol screen and `show`: concepts, API-ness and risk. */
export function renderSymbolSemantics(hits: ConceptHit[]): string {
  if (hits.length === 0) return "";
  const best = hits[0]!;
  const concepts = hits.map((h) => `${h.concept} ${pct(h.confidence)}`).join(" · ");
  return `concepts ${concepts} · api ${pct(best.api)} · risk ${RISK[Math.round(best.risk)] ?? "unknown"}`;
}
