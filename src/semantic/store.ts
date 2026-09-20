/** Writing judgements into the graph, and reading the concept index back. */
import type { Graph } from "../db/graph.ts";
import type { Judgement, Vocabulary } from "./types.ts";

/** Assignments below this are stored but not shown: the judge said it was not sure. */
export const MIN_CONFIDENCE = 0.35;

export function storeVocabulary(graph: Graph, vocabulary: Vocabulary): void {
  graph.stmt("DELETE FROM concepts").run();
  const ins = graph.stmt("INSERT OR REPLACE INTO concepts (name, kind, detail, symbols) VALUES (?, ?, ?, 0)");
  for (const [name, detail] of vocabulary.concepts) ins.run(name, vocabulary.kinds.get(name) ?? "role", detail);
}

/** Replace one symbol's judgement. Call in a transaction. */
export function storeJudgement(graph: Graph, symbolId: number, handle: string, bodyHash: string, j: Judgement, now = Date.now()): void {
  graph.stmt("DELETE FROM symbol_concepts WHERE symbol_id = ?").run(symbolId);
  const ins = graph.stmt("INSERT OR REPLACE INTO symbol_concepts (symbol_id, concept, confidence, rank) VALUES (?, ?, ?, ?)");
  j.concepts.forEach((c, i) => ins.run(symbolId, c.concept, c.confidence, i + 1));
  graph
    .stmt("INSERT OR REPLACE INTO symbol_semantics (symbol_id, api, risk, risk_confidence, model, judged_ts) VALUES (?, ?, ?, ?, ?, ?)")
    .run(symbolId, j.api, j.risk, j.riskConfidence, j.model, now);
  graph.stmt("INSERT OR REPLACE INTO enrich_state (symbol_id, handle, body_hash, epoch) VALUES (?, ?, ?, ?)").run(symbolId, handle, bodyHash, graph.epoch());
}

/**
 * Drop judgements for symbols that are no longer eligible — a file became a test, a symbol became a
 * document heading, or the eligibility rule itself changed. Without this, a narrowed rule leaves
 * yesterday's answers in the index. Returns how many were removed.
 */
export function pruneIneligible(graph: Graph): number {
  const stale = `SELECT s.id FROM symbols s JOIN files f ON f.id = s.file_id WHERE NOT (${ELIGIBLE_WHERE})`;
  const before = graph.stmt<{ n: number }, []>(`SELECT count(*) AS n FROM symbol_concepts WHERE symbol_id IN (${stale})`).get()!.n;
  for (const table of ["symbol_concepts", "symbol_semantics", "enrich_state"]) graph.stmt(`DELETE FROM ${table} WHERE symbol_id IN (${stale})`).run();
  return before;
}

/** Recount `concepts.symbols` from the assignments that pass the threshold. */
export function recountConcepts(graph: Graph, min = MIN_CONFIDENCE): void {
  graph.stmt("UPDATE concepts SET symbols = 0").run();
  graph
    .stmt("UPDATE concepts SET symbols = (SELECT count(*) FROM symbol_concepts sc WHERE sc.concept = concepts.name AND sc.confidence >= ?)")
    .run(min);
}

export interface ConceptRow {
  name: string;
  kind: string;
  detail: string;
  symbols: number;
}

export function listConcepts(graph: Graph, opts: { used?: boolean } = {}): ConceptRow[] {
  const sql = `SELECT name, kind, detail, symbols FROM concepts ${opts.used ? "WHERE symbols > 0" : ""} ORDER BY symbols DESC, name`;
  return graph.stmt<ConceptRow, []>(sql).all();
}

export interface ConceptHit {
  handle: string;
  qualname: string;
  name: string;
  kind: string;
  path: string;
  line: number;
  signature: string;
  concept: string;
  confidence: number;
  rank: number;
  api: number;
  risk: number;
}

const HIT_COLUMNS = `s.handle, s.qualname, s.name, s.kind, f.path, s.start_line AS line, s.signature,
  sc.concept, sc.confidence, sc.rank, coalesce(sem.api, 0) AS api, coalesce(sem.risk, 0) AS risk`;

/** Symbols carrying a concept, best confidence first. */
export function symbolsOfConcept(graph: Graph, concept: string, opts: { limit?: number; min?: number } = {}): ConceptHit[] {
  return graph
    .stmt<ConceptHit, [string, number, number]>(
      `SELECT ${HIT_COLUMNS}
       FROM symbol_concepts sc
       JOIN symbols s ON s.id = sc.symbol_id
       JOIN files f ON f.id = s.file_id
       LEFT JOIN symbol_semantics sem ON sem.symbol_id = s.id
       WHERE sc.concept = ? AND sc.confidence >= ?
       ORDER BY sc.confidence DESC, sc.rank, f.path, s.start_line LIMIT ?`,
    )
    .all(concept, opts.min ?? MIN_CONFIDENCE, Math.max(1, Math.min(opts.limit ?? 30, 500)));
}

/** One symbol's concepts, best first. */
export function conceptsOfSymbol(graph: Graph, handle: string, min = 0): ConceptHit[] {
  return graph
    .stmt<ConceptHit, [string, number]>(
      `SELECT ${HIT_COLUMNS}
       FROM symbol_concepts sc
       JOIN symbols s ON s.id = sc.symbol_id
       JOIN files f ON f.id = s.file_id
       LEFT JOIN symbol_semantics sem ON sem.symbol_id = s.id
       WHERE s.handle = ? AND sc.confidence >= ?
       ORDER BY sc.rank`,
    )
    .all(handle, min);
}

export interface EnrichCoverage {
  /** Symbols eligible for enrichment, and how many have a judgement at their current body hash. */
  eligible: number;
  judged: number;
  stale: number;
  concepts: number;
  model: string | null;
  judgedTs: number | null;
}

/**
 * Document and configuration extractors emit `section`, `key` and friends; a markdown heading is not
 * code and answering "where is auth handled" with a spec heading is noise. The semantic layer is over
 * code, so those kinds are not judged — `find` already searches them.
 */
export const DOCUMENT_KINDS = ["module", "section", "key", "property", "selector", "element"];
export const ELIGIBLE_WHERE = `s.kind NOT IN ('${DOCUMENT_KINDS.join("','")}') AND f.is_test = 0 AND s.body_hash != ''`;

export function coverage(graph: Graph): EnrichCoverage {
  const one = (sql: string, ...args: (string | number)[]) => graph.stmt<{ n: number }, any[]>(sql).get(...args)!.n;
  const latest = graph.stmt<{ model: string; judged_ts: number }, []>("SELECT model, judged_ts FROM symbol_semantics ORDER BY judged_ts DESC LIMIT 1").get();
  return {
    eligible: one(`SELECT count(*) AS n FROM symbols s JOIN files f ON f.id = s.file_id WHERE ${ELIGIBLE_WHERE}`),
    judged: one(
      `SELECT count(*) AS n FROM symbols s JOIN files f ON f.id = s.file_id JOIN enrich_state e ON e.symbol_id = s.id
       WHERE ${ELIGIBLE_WHERE} AND e.body_hash = s.body_hash`,
    ),
    stale: one(
      `SELECT count(*) AS n FROM symbols s JOIN files f ON f.id = s.file_id JOIN enrich_state e ON e.symbol_id = s.id
       WHERE ${ELIGIBLE_WHERE} AND e.body_hash != s.body_hash`,
    ),
    concepts: one("SELECT count(*) AS n FROM concepts WHERE symbols > 0"),
    model: latest?.model ?? null,
    judgedTs: latest?.judged_ts ?? null,
  };
}
