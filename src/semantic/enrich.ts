/**
 * The enrichment pass: judge every eligible symbol whose body has changed since it was last judged,
 * and store the result. Shaped like `sgx github sync` — explicit, resumable, incremental, and the
 * only code in the semantic layer that reaches the network.
 */
import type { Graph } from "../db/graph.ts";
import { Sources } from "../render/symbols.ts";
import { fixtureJudge } from "./fixture.ts";
import { DEFAULT_CONCURRENCY, JevJudge, findApiKey } from "./jev.ts";
import { ELIGIBLE_WHERE, pruneIneligible, recountConcepts, storeJudgement, storeVocabulary } from "./store.ts";
import { buildVocabulary } from "./taxonomy.ts";
import type { Judge, Judgement, Subject, Vocabulary } from "./types.ts";

export const isOffline = (): boolean => process.env.SGX_OFFLINE === "1";

/**
 * Judgements written per transaction. Small enough that an interrupted pass loses seconds of work,
 * large enough that the write is not what the pass is waiting on.
 */
export const STORE_BATCH = 25;

/**
 * Input tokens per symbol, measured over a real run: 2,311,847 tokens for 1,694 symbols against a
 * 40-concept vocabulary. The vocabulary is most of a request, so the estimate scales with it.
 */
const TOKENS_PER_SYMBOL_BASE = 900;
const TOKENS_PER_CONCEPT = 12;
/** TypeSafe's published input price, $42 per billion tokens. */
export const USD_PER_INPUT_TOKEN = 42 / 1_000_000_000;

export interface CostEstimate {
  symbols: number;
  concepts: number;
  inputTokens: number;
  usd: number;
  /** Wall-clock seconds at the given concurrency, from a measured ~250 ms per request. */
  seconds: number;
}

/** What a pass would cost before it runs. Estimates, and printed as estimates. */
export function estimateCost(graph: Graph, opts: { force?: boolean; limit?: number; concurrency?: number } = {}): CostEstimate {
  const concepts = buildVocabulary(graph).concepts.size;
  const pending = graph
    .stmt<{ n: number }, []>(
      `SELECT count(*) AS n FROM symbols s JOIN files f ON f.id = s.file_id LEFT JOIN enrich_state e ON e.symbol_id = s.id
       WHERE ${ELIGIBLE_WHERE} ${opts.force ? "" : "AND (e.body_hash IS NULL OR e.body_hash != s.body_hash)"}`,
    )
    .get()!.n;
  const symbols = opts.limit !== undefined ? Math.min(pending, opts.limit) : pending;
  const inputTokens = symbols * (TOKENS_PER_SYMBOL_BASE + concepts * TOKENS_PER_CONCEPT);
  return { symbols, concepts, inputTokens, usd: inputTokens * USD_PER_INPUT_TOKEN, seconds: (symbols * 0.25) / Math.max(1, opts.concurrency ?? DEFAULT_CONCURRENCY) };
}

interface Candidate extends Subject {
  id: number;
  bodyHash: string;
  startByte: number;
  endByte: number;
}

/** Symbols a pass would judge, counted without reading their sources: the gate auto-enrichment checks. */
export function countPendingSubjects(graph: Graph): number {
  return graph
    .stmt<{ n: number }, []>(
      `SELECT count(*) AS n FROM symbols s JOIN files f ON f.id = s.file_id LEFT JOIN enrich_state e ON e.symbol_id = s.id
       WHERE ${ELIGIBLE_WHERE} AND (e.body_hash IS NULL OR e.body_hash != s.body_hash)`,
    )
    .get()!.n;
}

/**
 * Symbols needing a judgement: eligible ones never judged, or judged at a different body hash.
 * `force` re-judges everything. Ordered by handle so a capped run is deterministic.
 */
export function pendingSubjects(graph: Graph, opts: { force?: boolean; limit?: number } = {}): Candidate[] {
  const rows = graph
    .stmt<
      { id: number; handle: string; qualname: string; name: string; kind: string; path: string; signature: string; doc: string; body_hash: string; start_byte: number; end_byte: number },
      []
    >(
      `SELECT s.id, s.handle, s.qualname, s.name, s.kind, f.path, s.signature, s.doc, s.body_hash, s.start_byte, s.end_byte
       FROM symbols s JOIN files f ON f.id = s.file_id
       LEFT JOIN enrich_state e ON e.symbol_id = s.id
       WHERE ${ELIGIBLE_WHERE} ${opts.force ? "" : "AND (e.body_hash IS NULL OR e.body_hash != s.body_hash)"}
       ORDER BY s.handle`,
    )
    .all();
  const capped = opts.limit !== undefined ? rows.slice(0, Math.max(0, opts.limit)) : rows;
  const sources = new Sources(graph.root);
  return capped.map((r) => {
    const file = sources.get(r.path);
    const source = file ? file.buf.subarray(r.start_byte, r.end_byte).toString("utf8") : "";
    return {
      id: r.id,
      handle: r.handle,
      qualname: r.qualname || r.name,
      kind: r.kind,
      path: r.path,
      signature: r.signature,
      doc: r.doc,
      source,
      bodyHash: r.body_hash,
      startByte: r.start_byte,
      endByte: r.end_byte,
    };
  });
}

export interface EnrichResult {
  vocabulary: number;
  /** Symbols considered, sent, and successfully stored. */
  eligible: number;
  sent: number;
  judged: number;
  failed: { handle: string; reason: string }[];
  concepts: number;
  /** Judgements dropped because their symbol is no longer eligible. */
  pruned: number;
  model: string;
  requests: number;
  inputTokens: number;
  outputTokens: number;
  ms: number;
}

export interface EnrichOptions {
  judge?: Judge;
  force?: boolean;
  /** Cap on symbols sent in this run, so a big repository can be enriched in slices. */
  limit?: number;
  concurrency?: number;
  now?: number;
  /** Called after each batch reaches disk, for a progress line on a pass that takes minutes. */
  onProgress?(p: { judged: number; sent: number }): void;
}

/** Recorded judgements on disk win over the network, exactly as the GitHub layer does it. */
export function resolveJudge(graph: Graph, concurrency?: number): Judge {
  return fixtureJudge(graph.root) ?? new JevJudge({ concurrency });
}

export async function enrich(graph: Graph, opts: EnrichOptions = {}): Promise<EnrichResult> {
  const t0 = performance.now();
  const judge = opts.judge ?? resolveJudge(graph, opts.concurrency);
  if (judge.kind === "jev" && isOffline()) {
    throw new Error("SGX_OFFLINE=1 is set, so sgx will not reach the judge. Unset it, or put recorded judgements in .sgx/semantic.json.");
  }
  const vocabulary: Vocabulary = buildVocabulary(graph);
  let pruned = 0;
  graph.tx(() => {
    storeVocabulary(graph, vocabulary);
    pruned = pruneIneligible(graph);
  });

  const eligible = graph.stmt<{ n: number }, []>(`SELECT count(*) AS n FROM symbols s JOIN files f ON f.id = s.file_id WHERE ${ELIGIBLE_WHERE}`).get()!.n;
  const subjects = pendingSubjects(graph, { force: opts.force, limit: opts.limit });
  const byHandle = new Map(subjects.map((s) => [s.handle, s]));

  const now = opts.now ?? Date.now();
  // Judgements land on disk as they arrive, in batches, rather than all at the end. A pass over a
  // few thousand symbols takes minutes, and holding everything in memory until the last request
  // meant an interrupted run kept nothing and `where` stayed unusable for the whole pass
  // (docs/routing.md). Each batch is one transaction, so the file is never half a judgement.
  let batch: Judgement[] = [];
  let stored = 0;
  const flush = () => {
    if (batch.length === 0) return;
    const pending = batch;
    batch = [];
    graph.tx(() => {
      for (const j of pending) {
        const subject = byHandle.get(j.handle);
        if (subject) storeJudgement(graph, subject.id, j.handle, subject.bodyHash, j, now);
      }
    });
    opts.onProgress?.({ judged: (stored += pending.length), sent: subjects.length });
  };

  const result = subjects.length === 0
    ? { judgements: [], usage: { requests: 0, inputTokens: 0, outputTokens: 0 }, failed: [] }
    : await judge.judge(subjects, vocabulary, {
        onJudgement: (j) => {
          batch.push(j);
          if (batch.length >= STORE_BATCH) flush();
        },
      }).finally(flush);
  flush();
  graph.tx(() => recountConcepts(graph));

  return {
    vocabulary: vocabulary.concepts.size,
    eligible,
    sent: subjects.length,
    judged: result.judgements.length,
    failed: result.failed,
    concepts: graph.stmt<{ n: number }, []>("SELECT count(*) AS n FROM concepts WHERE symbols > 0").get()!.n,
    pruned,
    model: judge.model,
    requests: result.usage.requests,
    inputTokens: result.usage.inputTokens,
    outputTokens: result.usage.outputTokens,
    ms: performance.now() - t0,
  };
}

/** Whether this repository has any semantic layer at all. */
export const isEnriched = (graph: Graph): boolean => graph.stmt<{ n: number }, []>("SELECT count(*) AS n FROM symbol_concepts").get()!.n > 0;

export const hasApiKey = (): boolean => findApiKey() !== null;
