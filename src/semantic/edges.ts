/**
 * The precision pass. Resolution guesses when a name is ambiguous — up to five candidates at 0.2
 * confidence — and `tests` edges are three-hop reachability, which is generous. Both are places the
 * graph already admits it is unsure, and both are a bounded question a judge answers well.
 *
 * Verdicts are stored by handle, so they survive re-indexing and are re-applied after every pass.
 */
import type { Graph } from "../db/graph.ts";
import { Sources } from "../render/symbols.ts";
import { pool, type Answer, type JevJudge } from "./jev.ts";

/** Resolution's own confidence for an ambiguous name match; these are the edges worth asking about. */
export const AMBIGUOUS = 0.2;
/** What a confirmed edge is worth. Never 1.0: a judge's answer is evidence, not a type checker. */
export const CONFIRMED = 0.85;
/** A rejected candidate keeps a trace rather than vanishing — sgx never claims a call graph is complete. */
export const REJECTED = 0.05;
/** Below this a `tests` edge is dropped: the test does not exercise the symbol. */
export const TEST_FLOOR = 0.3;
const SOURCE_BUDGET = 1200;
/** Questions about one test file per request; more makes the response unwieldy. */
const TEST_QUESTIONS = 12;

export interface AmbiguousGroup {
  srcHandle: string;
  srcQualname: string;
  srcPath: string;
  line: number;
  kind: string;
  /** The name as written at the call site. */
  name: string;
  candidates: { handle: string; qualname: string; path: string; line: number; kind: string }[];
}

export interface TestEdge {
  srcHandle: string;
  srcPath: string;
  dstHandle: string;
  dstQualname: string;
  dstPath: string;
  dstSignature: string;
}

export interface EdgeVerdict {
  srcHandle: string;
  dstHandle: string;
  kind: string;
  verdict: number;
}

const clip = (t: string, max = SOURCE_BUDGET): string => (t.length <= max ? t : `${t.slice(0, max)}\n…`);

/**
 * Call sites whose name resolved to several candidates. Grouped by the calling symbol and the name,
 * because that is the question: at this site, which of these did the author mean?
 */
export function ambiguousGroups(graph: Graph, limit = 200): AmbiguousGroup[] {
  const rows = graph
    .stmt<
      { src: number; src_handle: string; src_qualname: string; src_path: string; kind: string; line: number; dst_handle: string; dst_qualname: string; dst_path: string; dst_line: number; dst_kind: string; name: string },
      [number]
    >(
      `SELECT e.src, ss.handle AS src_handle, ss.qualname AS src_qualname, sf.path AS src_path, e.kind, e.line,
              ds.handle AS dst_handle, ds.qualname AS dst_qualname, df.path AS dst_path, ds.start_line AS dst_line, ds.kind AS dst_kind, ds.name
       FROM edges e
       JOIN symbols ss ON ss.id = e.src JOIN files sf ON sf.id = ss.file_id
       JOIN symbols ds ON ds.id = e.dst JOIN files df ON df.id = ds.file_id
       WHERE e.confidence <= ? AND e.kind != 'tests'
       ORDER BY ss.handle, ds.name, ds.handle`,
    )
    .all(AMBIGUOUS);
  const groups = new Map<string, AmbiguousGroup>();
  for (const r of rows) {
    const key = `${r.src_handle}\0${r.name}\0${r.kind}`;
    let g = groups.get(key);
    if (!g) {
      g = { srcHandle: r.src_handle, srcQualname: r.src_qualname, srcPath: r.src_path, line: r.line, kind: r.kind, name: r.name, candidates: [] };
      groups.set(key, g);
    }
    g.candidates.push({ handle: r.dst_handle, qualname: r.dst_qualname, path: r.dst_path, line: r.dst_line, kind: r.dst_kind });
  }
  // One candidate is not ambiguous; more than five is not a choice worth asking.
  return [...groups.values()].filter((g) => g.candidates.length >= 2 && g.candidates.length <= 5).slice(0, limit);
}

/** `tests` edges not yet judged, worst first: the ones three hops out are the least likely to be real. */
export function unjudgedTestEdges(graph: Graph, limit = 200): TestEdge[] {
  return graph
    .stmt<TestEdge, [number]>(
      `SELECT ss.handle AS srcHandle, sf.path AS srcPath, ds.handle AS dstHandle, ds.qualname AS dstQualname,
              df.path AS dstPath, ds.signature AS dstSignature
       FROM edges e
       JOIN symbols ss ON ss.id = e.src JOIN files sf ON sf.id = ss.file_id
       JOIN symbols ds ON ds.id = e.dst JOIN files df ON df.id = ds.file_id
       LEFT JOIN edge_judgements j ON j.src_handle = ss.handle AND j.dst_handle = ds.handle AND j.kind = 'tests'
       WHERE e.kind = 'tests' AND j.verdict IS NULL AND ds.kind != 'module'
       ORDER BY e.confidence, ss.handle, ds.handle LIMIT ?`,
    )
    .all(limit);
}

/** The source of a symbol, for the judge to read. */
function sourceOf(graph: Graph, handle: string, sources: Sources): string {
  const row = graph
    .stmt<{ path: string; start_byte: number; end_byte: number }, [string]>(
      "SELECT f.path, s.start_byte, s.end_byte FROM symbols s JOIN files f ON f.id = s.file_id WHERE s.handle = ?",
    )
    .get(handle);
  if (!row) return "";
  const file = sources.get(row.path);
  return file ? clip(file.buf.subarray(row.start_byte, row.end_byte).toString("utf8")) : "";
}

/** Ask which candidate a call site meant. The chosen one is confirmed; the rest keep their probability. */
export async function judgeAmbiguous(graph: Graph, judge: Pick<JevJudge, "ask">, groups: AmbiguousGroup[], concurrency = 8): Promise<EdgeVerdict[]> {
  const sources = new Sources(graph.root);
  const batches = await pool(groups, concurrency, async (g): Promise<EdgeVerdict[]> => {
    const criteria = Object.fromEntries(g.candidates.map((c) => [c.handle, `${c.kind} ${c.qualname || g.name} at ${c.path}:${c.line}`]));
    let answers: Record<string, Answer>;
    try {
      ({ answers } = await judge.ask(
        { path: g.srcPath, symbol: g.srcQualname, referenced_name: g.name, code: sourceOf(graph, g.srcHandle, sources) },
        {
          target: {
            type: "choice",
            instructions: `The code references \`${g.name}\`. Which of these definitions does it mean? Judge from the imports and the way it is used.`,
            criteria,
          },
        },
      ));
    } catch {
      return []; // One unanswerable call site is not the pass failing.
    }
    const probabilities = answers.target?.probabilities ?? {};
    const chosen = answers.target?.choice;
    return g.candidates.map((c) => {
      const p = Number(probabilities[c.handle] ?? (c.handle === chosen ? (answers.target?.confidence ?? 1) : 0)) || 0;
      return { srcHandle: g.srcHandle, dstHandle: c.handle, kind: g.kind, verdict: c.handle === chosen ? Math.max(p, CONFIRMED) : Math.min(p, CONFIRMED - 0.01) };
    });
  });
  return batches.flat();
}

/** Ask whether a test really exercises a symbol, rather than merely reaching it in three hops. */
export async function judgeTestEdges(graph: Graph, judge: Pick<JevJudge, "ask">, edges: TestEdge[], concurrency = 8): Promise<EdgeVerdict[]> {
  const sources = new Sources(graph.root);
  const byTest = new Map<string, TestEdge[]>();
  for (const e of edges) byTest.set(e.srcHandle, [...(byTest.get(e.srcHandle) ?? []), e]);
  // One request per test file carries a question per candidate symbol: the parallel-questions shape,
  // so a test file reaching a dozen symbols costs one round trip rather than a dozen.
  const slices: { srcHandle: string; slice: TestEdge[] }[] = [];
  for (const [srcHandle, group] of byTest) {
    for (let i = 0; i < group.length; i += TEST_QUESTIONS) slices.push({ srcHandle, slice: group.slice(i, i + TEST_QUESTIONS) });
  }
  const batches = await pool(slices, concurrency, async ({ srcHandle, slice }): Promise<EdgeVerdict[]> => {
    const questions = Object.fromEntries(
      slice.map((e, n) => [
        `q${n}`,
        { type: "noul", instructions: `Does this test file exercise \`${e.dstQualname}\` (${e.dstSignature || e.dstPath})? Answer for real coverage, not incidental imports.` },
      ]),
    );
    try {
      const { answers } = await judge.ask({ test_file: slice[0]!.srcPath, code: sourceOf(graph, srcHandle, sources) }, questions);
      return slice.map((e, n) => ({ srcHandle, dstHandle: e.dstHandle, kind: "tests", verdict: Number(answers[`q${n}`]?.noul ?? 1) || 0 }));
    } catch {
      return [];
    }
  });
  return batches.flat();
}

export function storeVerdicts(graph: Graph, verdicts: EdgeVerdict[], model: string, now = Date.now()): void {
  const ins = graph.stmt("INSERT OR REPLACE INTO edge_judgements (src_handle, dst_handle, kind, verdict, model, judged_ts) VALUES (?, ?, ?, ?, ?, ?)");
  for (const v of verdicts) ins.run(v.srcHandle, v.dstHandle, v.kind, v.verdict, model, now);
}

export interface ApplyResult {
  /** Edges whose confidence a verdict changed, and `tests` edges a verdict removed. */
  adjusted: number;
  dropped: number;
}

/**
 * Re-apply stored verdicts to the current edges. Called after every index, because resolution
 * rebuilds edges from scratch and the verdicts are the durable part.
 */
export function applyEdgeJudgements(graph: Graph): ApplyResult {
  const rows = graph
    .stmt<{ src: number; dst: number; kind: string; verdict: number }, []>(
      `SELECT e.src, e.dst, e.kind, j.verdict
       FROM edge_judgements j
       JOIN symbols ss ON ss.handle = j.src_handle
       JOIN symbols ds ON ds.handle = j.dst_handle
       JOIN edges e ON e.src = ss.id AND e.dst = ds.id AND e.kind = j.kind`,
    )
    .all();
  if (rows.length === 0) return { adjusted: 0, dropped: 0 };
  const update = graph.stmt("UPDATE edges SET confidence = ? WHERE src = ? AND dst = ? AND kind = ?");
  const remove = graph.stmt("DELETE FROM edges WHERE src = ? AND dst = ? AND kind = 'tests'");
  let adjusted = 0;
  let dropped = 0;
  for (const r of rows) {
    if (r.kind === "tests" && r.verdict < TEST_FLOOR) {
      remove.run(r.src, r.dst);
      dropped++;
      continue;
    }
    update.run(r.kind === "tests" ? Math.max(r.verdict, TEST_FLOOR) : r.verdict === REJECTED ? REJECTED : r.verdict, r.src, r.dst, r.kind);
    adjusted++;
  }
  return { adjusted, dropped };
}

export interface EdgePrecision {
  ambiguousEdges: number;
  ambiguousGroups: number;
  testEdges: number;
  judged: number;
  /** Edges a verdict confirmed, rejected, and `tests` edges it would drop. */
  confirmed: number;
  rejected: number;
  droppable: number;
}

/**
 * Where edge verdicts come from: the live judge, or verdicts recorded on disk. Expressed as a plain
 * shape rather than a class so `jev.ts` never has to import this module back.
 */
export interface EdgeSource {
  readonly kind: string;
  readonly model: string;
  ask?(state: unknown, questions: Record<string, unknown>): Promise<{ answers: Record<string, Answer>; model: string }>;
  /** Recorded verdicts keyed `src\0dst\0kind`. */
  recorded?: Map<string, number>;
}

export interface EdgeEnrichResult {
  groups: number;
  testEdges: number;
  verdicts: number;
  applied: ApplyResult;
  model: string;
  ms: number;
}

/** One precision pass: pick the unsure edges, ask about them, store the verdicts, re-apply them. */
export async function enrichEdges(graph: Graph, source: EdgeSource, opts: { limit?: number; now?: number } = {}): Promise<EdgeEnrichResult> {
  const t0 = performance.now();
  const limit = opts.limit ?? 200;
  const groups = ambiguousGroups(graph, limit);
  const tests = unjudgedTestEdges(graph, limit);

  let verdicts: EdgeVerdict[];
  if (source.recorded) {
    const look = (src: string, dst: string, kind: string) => source.recorded!.get(`${src}\0${dst}\0${kind}`);
    verdicts = [
      ...groups.flatMap((g) => g.candidates.map((c) => ({ srcHandle: g.srcHandle, dstHandle: c.handle, kind: g.kind, verdict: look(g.srcHandle, c.handle, g.kind) })).filter((v): v is EdgeVerdict => v.verdict !== undefined)),
      ...tests.map((e) => ({ srcHandle: e.srcHandle, dstHandle: e.dstHandle, kind: "tests", verdict: look(e.srcHandle, e.dstHandle, "tests") })).filter((v): v is EdgeVerdict => v.verdict !== undefined),
    ];
  } else if (source.ask) {
    const asker = source as Parameters<typeof judgeAmbiguous>[1];
    verdicts = [...(await judgeAmbiguous(graph, asker, groups)), ...(await judgeTestEdges(graph, asker, tests))];
  } else verdicts = [];

  const applied = graph.tx(() => {
    storeVerdicts(graph, verdicts, source.model, opts.now);
    return applyEdgeJudgements(graph);
  });
  return { groups: groups.length, testEdges: tests.length, verdicts: verdicts.length, applied, model: source.model, ms: performance.now() - t0 };
}

export function edgePrecision(graph: Graph): EdgePrecision {
  const one = (sql: string, ...a: (string | number)[]) => graph.stmt<{ n: number }, any[]>(sql).get(...a)!.n;
  return {
    ambiguousEdges: one("SELECT count(*) AS n FROM edges WHERE confidence <= ? AND kind != 'tests'", AMBIGUOUS),
    ambiguousGroups: ambiguousGroups(graph, 100_000).length,
    testEdges: one("SELECT count(*) AS n FROM edges WHERE kind = 'tests'"),
    judged: one("SELECT count(*) AS n FROM edge_judgements"),
    confirmed: one("SELECT count(*) AS n FROM edge_judgements WHERE kind != 'tests' AND verdict >= ?", CONFIRMED),
    rejected: one("SELECT count(*) AS n FROM edge_judgements WHERE kind != 'tests' AND verdict < ?", CONFIRMED),
    droppable: one("SELECT count(*) AS n FROM edge_judgements WHERE kind = 'tests' AND verdict < ?", TEST_FLOOR),
  };
}
