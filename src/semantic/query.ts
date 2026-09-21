/** Concept lookup. Everything here is SQLite: the one model call `where` can make lives in route.ts. */
import { stem } from "../terms.ts";
import type { Graph } from "../db/graph.ts";
import { listConcepts, symbolsOfConcept, MIN_CONFIDENCE, type ConceptHit, type ConceptRow } from "./store.ts";

/**
 * Interrogative scaffolding carries no topic. It can never match a concept, but it does inflate the
 * question's word count, which is what `coverage` divides by — "where do we retry failed calls" is a
 * three-word question about retrying, not a six-word one.
 */
const STOPWORDS = new Set(["and", "are", "but", "can", "did", "does", "doing", "for", "how", "into", "its", "not", "our", "out", "the", "them", "they", "this", "use", "used", "uses", "was", "what", "when", "where", "which", "who", "why", "with", "you", "your"]);

/** Query and concept words meet after the same stemmer the context packer uses, so "retry" finds "retries". */
const terms = (text: string): string[] =>
  text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 2 && !STOPWORDS.has(t))
    .map(stem);

export interface ConceptMatch {
  concept: string;
  detail: string;
  symbols: number;
  /** Why it matched: the concept's name, words in its description, or the model (`--route`). */
  via: "name" | "detail" | "model";
  score: number;
  /**
   * How much of the question this match accounts for: `words` of `of` topic words (1 for a routed
   * answer, which judged the whole question). `where "sessions"` covers all of it; the same word
   * inside `where "session ledger resending bodies"` covers a quarter, and that difference is the
   * only thing separating a real hit from a stray brush — see `strength`.
   */
  coverage: number;
  /** Question words this concept matched, and the topic words there were to match. */
  words: number;
  of: number;
  /**
   * How much this match is worth believing. `strong` is a name match or several description words.
   * `weak` is one word brushing one description: still the best lexical guess, but the caller must
   * say so rather than render it like a judgement (`--route` is the answer to a weak match).
   */
  strength: "strong" | "weak";
}

/**
 * Below this a "match" is one stray word brushing a description, which produces confident-looking
 * nonsense. A question that scores under it gets no answer rather than a wrong one.
 */
export const MIN_MATCH_SCORE = 1.5;
/**
 * Hits returned when the caller names no limit. Twenty was the old default and it made `where` the
 * most expensive tool sgx had: an agent reads the first few lines and pays for all of them.
 */
export const DEFAULT_WHERE_LIMIT = 10;
/** A description match this far below covering the question is a brush, not an answer. */
const STRONG_COVERAGE = 0.5;

/**
 * Concepts a question is about. The question's words are matched against concept names first and
 * their descriptions second, so "where do we retry failed calls" reaches `resilience` through its
 * description without any model call.
 *
 * Every description word unique to one concept scores the same 1.5, so the score alone cannot tell
 * a good detail match from a bad one — `sessions` and `session ledger resending bodies` both reach
 * `auth` with exactly 1.5. What separates them is how much of the question the match explains, so
 * each match carries its `coverage` and a `strength`, and thin ones are labelled rather than hidden:
 * lexical matching genuinely cannot decide these, and pretending otherwise is the failure mode.
 */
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
    let hits = 0;
    let via: ConceptMatch["via"] = "detail";
    for (const w of words) {
      if (name === w) {
        score += 3;
        hits++;
        via = "name";
      } else if (name.startsWith(w) || w.startsWith(name)) {
        score += 1.5;
        hits++;
        via = "name";
      } else if (detailTerms.has(w)) {
        score += MIN_MATCH_SCORE / Math.sqrt(shared.get(w) ?? 1);
        hits++;
      }
    }
    if (score === 0) continue;
    const coverage = hits / words.length;
    // The concept's own name in the question is the question pointing at it; a description word is
    // only evidence in bulk, or when it is most of what was asked.
    const strength: ConceptMatch["strength"] = via === "name" || hits > 1 || coverage >= STRONG_COVERAGE ? "strong" : "weak";
    out.push({ concept: c.name, detail: c.detail, symbols: c.symbols, via, score, coverage, words: hits, of: words.length, strength });
  }
  out.sort((a, b) => b.score - a.score || b.coverage - a.coverage || b.symbols - a.symbols || (a.concept < b.concept ? -1 : 1));
  return out.filter((m) => m.score >= MIN_MATCH_SCORE).slice(0, limit);
}

export interface WhereResult {
  query: string;
  concepts: ConceptMatch[];
  hits: ConceptHit[];
  /** True when the repository has no semantic layer yet. */
  unenriched: boolean;
  /**
   * Set when the concepts came from routing the question through the model rather than from its
   * words: which model, whether the answer was cached, and its "none of these" probability. With
   * `concepts` empty it is the model abstaining — no concept covers the question.
   */
  routed?: { model: string; cached: boolean; abstain: number };
}

/** Symbols for a concept question, best confidence first, deduplicated across matched concepts. */
export function where(graph: Graph, query: string, opts: { limit?: number; min?: number; concepts?: ConceptMatch[]; routed?: WhereResult["routed"] } = {}): WhereResult {
  const unenriched = graph.stmt<{ n: number }, []>("SELECT count(*) AS n FROM symbol_concepts").get()!.n === 0;
  const limit = Math.max(1, Math.min(opts.limit ?? DEFAULT_WHERE_LIMIT, 200));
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
  return { query, concepts: matched, hits: hits.slice(0, limit), unenriched, ...(opts.routed ? { routed: opts.routed } : {}) };
}

const pct = (x: number) => `${Math.round(x * 100)}%`;
/** Who routed a question: the model, and whether this answer is the cached one. */
const routedBy = (r: NonNullable<WhereResult["routed"]>): string => `${r.model}${r.cached ? ", cached" : ""}`;
const RISK = ["trivial", "moderate", "dangerous"];

/**
 * Two different confidences meet here and must not be confused. The percentage on a symbol line is
 * the judge's confidence that the *symbol* belongs to the concept — nothing to do with the question.
 * Whether the *question* is about that concept is the match's own strength, and it is the one a
 * reader needs first, so it goes in the header: a weak match says so, and says what to do about it.
 */
export function renderWhere(r: WhereResult): string {
  if (r.unenriched) return "no semantic layer yet — run `sgx enrich`";
  if (r.concepts.length === 0 && r.routed) return `no concept covers '${r.query}' — the model (${routedBy(r.routed)}) chose none of these`;
  if (r.concepts.length === 0) return `no concept matches '${r.query}' — try \`--route\` to ask the model`;
  if (r.hits.length === 0) return `${r.concepts.map((c) => c.concept).join(", ")} · no symbol above the confidence threshold`;
  const best = r.concepts[0]!;
  const weak = r.concepts.every((c) => c.strength === "weak");
  const header = `${r.concepts.map((c) => `${c.concept} (${c.symbols})`).join(" · ")} · ${r.hits.length} symbols`;
  // A lone description word inside a longer question is the one case lexical matching cannot judge.
  const caveat = r.routed
    ? `concepts chosen by the model (${routedBy(r.routed)}), not by the question's words`
    : weak
      ? `weak match: ${best.words} of ${best.of} question words reached '${best.concept}' — \`--route\` asks the model instead`
      : "";
  const width = Math.max(...r.hits.map((h) => (h.qualname || h.name).length));
  // The concept column repeats a word the header already carries. It only earns its tokens when the
  // hits came from more than one concept and the reader needs to know which — `where` was returning
  // 40% of every token sgx gave one agent, and a column of the same word 20 times was part of it.
  const oneConcept = new Set(r.hits.map((h) => h.concept)).size === 1;
  const cw = oneConcept ? 0 : Math.max(...r.hits.map((h) => h.concept.length));
  return [
    header,
    ...(caveat ? [caveat] : []),
    ...r.hits.map((h) => `${h.handle} ${pct(h.confidence).padStart(4)} ${oneConcept ? "" : `${h.concept.padEnd(cw)} `}${(h.qualname || h.name).padEnd(width)}  ${h.path}:${h.line}`),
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
