import type { Graph } from "../db/graph.ts";

export interface FindHit {
  handle: string;
  kind: string;
  name: string;
  qualname: string;
  signature: string;
  path: string;
  line: number;
  exported: boolean;
  /** bm25 plus name-match boosts; lower is better. Not stable across versions, only for ordering. */
  score: number;
}

export interface FindOptions {
  limit?: number;
  kind?: string;
  /** Only symbols in this file or under this directory (repo-relative; `./` and a trailing `/` are ignored). */
  in?: string;
}

/** `./src/lookup/` → `src/lookup`; `.` or empty means the whole repository. */
export function normalizeScope(path: string | undefined): string {
  const p = (path ?? "").trim().replace(/\\/g, "/").replace(/^(\.\/)+/, "").replace(/\/+$/, "");
  return p === "." ? "" : p;
}

const CANDIDATES = 200;
/** Boosts subtracted from the bm25 rank (bm25 is negative, more negative = better). */
const BOOST_EXACT = 100;
const BOOST_PREFIX = 30;
const BOOST_NAME_SUBSTRING = 5;

interface Row {
  handle: string;
  kind: string;
  name: string;
  qualname: string;
  signature: string;
  path: string;
  line: number;
  exported: number;
  rank: number;
}

const COLS = `s.handle, s.kind, s.name, s.qualname, s.signature, f.path, s.start_line AS line, s.exported`;

/**
 * Symbol search (docs/spec.md §1, §3): FTS5 trigram over name, qualname, path and doc ranked
 * with bm25 (name weighted highest), exact and prefix name matches boosted. Terms are ANDed.
 * Queries with a term shorter than 3 characters (below the trigram size) fall back to a LIKE scan.
 * Per-file module symbols only appear for path-like queries (containing `/` or `.`).
 * `in` scopes the search to one file or directory before the candidate cap.
 */
export function findSymbols(graph: Graph, query: string, opts: FindOptions = {}): FindHit[] {
  const limit = opts.limit ?? 20;
  const q = query.trim();
  const terms = q.split(/\s+/).filter(Boolean);
  if (terms.length === 0 || limit <= 0) return [];

  const lower = q.toLowerCase();
  const pathy = /[/.]/.test(q);
  // Apply eligibility and boosts before the candidate cap, including the short-query fallback.
  const boost = `CASE WHEN lower(s.name) = ?3 THEN ${BOOST_EXACT}
    WHEN substr(lower(s.name), 1, length(?3)) = ?3 THEN ${BOOST_PREFIX}
    WHEN instr(lower(s.name), ?3) > 0 THEN ${BOOST_NAME_SUBSTRING} ELSE 0 END`;
  const eligible = opts.kind ? "s.kind = ?4" : "(?4 = 'path' OR s.kind != 'module')";
  const filter = opts.kind ?? (pathy ? "path" : "");
  const scope = normalizeScope(opts.in);
  const scoped = "(?5 = '' OR f.path = ?5 OR substr(f.path, 1, length(?5) + 1) = ?5 || '/')";
  let rows: Row[];
  if (terms.every((t) => [...t].length >= 3)) {
    const match = terms.map((t) => `"${t.replaceAll('"', '""')}"`).join(" ");
    rows = graph
      .stmt<Row, [string, number, string, string, string]>(
        `SELECT ${COLS}, bm25(symbols_fts, 10.0, 6.0, 1.0, 1.0) - (${boost}) AS rank
         FROM symbols_fts JOIN symbols s ON s.id = symbols_fts.rowid JOIN files f ON f.id = s.file_id
         WHERE symbols_fts MATCH ?1 AND ${eligible} AND ${scoped} ORDER BY rank, f.path, s.start_line LIMIT ?2`,
      )
      .all(match, Math.max(CANDIDATES, limit), lower, filter, scope);
  } else {
    const like = terms.map((_, i) => `(s.name || ' ' || s.qualname || ' ' || f.path) LIKE ?${i + 6} ESCAPE '\\'`).join(" AND ");
    const params = terms.map((t) => `%${t.replace(/[\\%_]/g, "\\$&")}%`);
    rows = graph
      .db.query<Row, (string | number)[]>(`SELECT ${COLS}, -(${boost}) AS rank FROM symbols s JOIN files f ON f.id = s.file_id WHERE ${like} AND ${eligible} AND ${scoped} ORDER BY rank, f.path, s.start_line LIMIT ?2`)
      .all("", Math.max(CANDIDATES, limit), lower, filter, scope, ...params);
  }

  const hits: FindHit[] = [];
  for (const r of rows) {
    const score = r.rank;
    hits.push({ handle: r.handle, kind: r.kind, name: r.name, qualname: r.qualname, signature: r.signature, path: r.path, line: r.line, exported: r.exported === 1, score });
  }
  hits.sort((a, b) => a.score - b.score || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0) || a.line - b.line);
  return hits.slice(0, limit);
}
