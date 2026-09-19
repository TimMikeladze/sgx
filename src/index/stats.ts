import type { Graph } from "../db/graph.ts";

export interface GraphStats {
  root: string;
  epoch: number;
  files: number;
  loc: number;
  /** Symbols excluding the per-file module symbols. */
  symbols: number;
  refs: number;
  edges: number;
  languages: { lang: string; files: number; loc: number }[];
  kinds: { kind: string; count: number }[];
  edgeKinds: { kind: string; count: number }[];
  /** Edge counts by confidence band: 1.0, >= 0.9, >= 0.5, below. */
  confidence: { certain: number; high: number; medium: number; low: number };
  lastIndex: { ms: number; parseMs: number; scanned: number; parsed: number; added: number; updated: number; removed: number; epoch: number; ts: number } | null;
  git: { head: string | null; churnFiles: number; cochangePairs: number };
}

/** Counts, languages, epoch and last index timing (`cairn stats`, `/api/stats`). */
export function graphStats(graph: Graph): GraphStats {
  const one = (sql: string) => graph.stmt<{ n: number }, []>(sql).get()!.n;
  const conf = graph.stmt<{ certain: number; high: number; medium: number; low: number }, []>(
    `SELECT coalesce(sum(confidence >= 1.0), 0) AS certain, coalesce(sum(confidence >= 0.9 AND confidence < 1.0), 0) AS high,
            coalesce(sum(confidence >= 0.5 AND confidence < 0.9), 0) AS medium, coalesce(sum(confidence < 0.5), 0) AS low FROM edges`,
  ).get()!;
  const li = graph.getMeta("last_index");
  return {
    root: graph.root,
    epoch: graph.epoch(),
    files: one("SELECT count(*) AS n FROM files"),
    loc: one("SELECT coalesce(sum(loc), 0) AS n FROM files"),
    symbols: one("SELECT count(*) AS n FROM symbols WHERE kind != 'module'"),
    refs: one("SELECT count(*) AS n FROM refs"),
    edges: one("SELECT count(*) AS n FROM edges"),
    languages: graph.stmt<{ lang: string; files: number; loc: number }, []>(
      "SELECT CASE WHEN lang = '' THEN 'other' ELSE lang END AS lang, count(*) AS files, sum(loc) AS loc FROM files GROUP BY lang ORDER BY files DESC, lang",
    ).all(),
    kinds: graph.stmt<{ kind: string; count: number }, []>("SELECT kind, count(*) AS count FROM symbols WHERE kind != 'module' GROUP BY kind ORDER BY count DESC, kind").all(),
    edgeKinds: graph.stmt<{ kind: string; count: number }, []>("SELECT kind, count(*) AS count FROM edges GROUP BY kind ORDER BY count DESC, kind").all(),
    confidence: conf,
    lastIndex: li ? JSON.parse(li) : null,
    git: {
      head: graph.getMeta("git_head") ?? null,
      churnFiles: one("SELECT count(*) AS n FROM churn"),
      cochangePairs: one("SELECT count(*) AS n FROM cochange"),
    },
  };
}

const n = (x: number) => x.toLocaleString("en-US");

/** `cairn stats` text. Timings are the last index run's, so they are the only volatile line. */
export function renderStats(s: GraphStats): string {
  const lines = [
    `epoch ${s.epoch} · ${n(s.files)} files · ${n(s.loc)} lines · ${n(s.symbols)} symbols · ${n(s.edges)} edges · ${n(s.refs)} refs`,
    `languages  ${s.languages.map((l) => `${l.lang} ${l.files}`).join(" · ") || "none"}`,
    `symbols    ${s.kinds.map((k) => `${k.kind} ${k.count}`).join(" · ") || "none"}`,
    `edges      ${s.edgeKinds.map((k) => `${k.kind} ${k.count}`).join(" · ") || "none"}`,
    `confidence ${s.confidence.certain} at 1.0 · ${s.confidence.high} at 0.9 · ${s.confidence.medium} at 0.5 · ${s.confidence.low} at 0.2`,
    `git        ${s.git.head ? `HEAD ${s.git.head.slice(0, 7)} · ${s.git.churnFiles} files with history · ${s.git.cochangePairs} co-change pairs` : "no history mined"}`,
  ];
  if (s.lastIndex) {
    const l = s.lastIndex;
    lines.push(`last index ${l.ms} ms (parse ${l.parseMs} ms) · ${l.parsed} of ${l.scanned} files parsed · +${l.added} ~${l.updated} -${l.removed} · epoch ${l.epoch}`);
  }
  return lines.join("\n");
}
