/**
 * Search recall (docs/recall.md): FTS5 over turns, commits and branches, re-ranked by recency,
 * by the working set, and down when every symbol a hit touched has changed since.
 */
import type { Graph } from "../db/graph.ts";

export type RecallKind = "turn" | "commit" | "branch";

export interface RecallLink {
  path: string;
  handle: string;
  stale: boolean;
}

export interface RecallHit {
  id: number;
  kind: RecallKind;
  ref: string;
  agent: string;
  session: string;
  ts: number;
  excerpt: string;
  score: number;
  /** Trigram overlap of the query with the whole document: near 1 means the text was pasted from it. */
  similarity: number;
  links: RecallLink[];
}

export interface RecallOptions {
  limit?: number;
  kind?: RecallKind;
  since?: number;
  /** A session whose turns the caller already holds (its own). */
  excludeSession?: string;
  /** Paths in the working set or diff: hits touching them rank higher. */
  focus?: Set<string>;
  now?: number;
}

export const RECALL_LIMIT = 5;
/** Characters of prose before a query is treated as possibly pasted. */
export const PASTE_MIN = 120;
const DAY = 86_400_000;
const HALF_LIFE: Record<RecallKind, number> = { turn: 14 * DAY, commit: 60 * DAY, branch: 30 * DAY };
const KIND_BIAS: Record<RecallKind, number> = { commit: 1.1, branch: 1.05, turn: 1 };
const STOP = new Set(
  "the and for are but not you your with this that from have has was were will would should could can into onto than then them they what when where which while who why how our out all any its it's about just also only very some such each other more most over under again once here there these those been being does did doing done let lets me my we us i a an of to in on at by or is be as if so do no yes".split(" "),
);

/** The words worth matching, quoted for FTS5 and OR-ed: a pasted paragraph must not need every word. */
export function ftsQuery(text: string): string {
  const words = [...new Set((text.toLowerCase().match(/[\p{L}\p{N}_]{3,}/gu) ?? []).filter((w) => !STOP.has(w)))].slice(0, 64);
  return words.map((w) => `"${w}"`).join(" OR ");
}

const trigrams = (s: string): Set<string> => {
  const t = s.toLowerCase().replace(/\s+/g, " ").trim();
  const out = new Set<string>();
  for (let i = 0; i + 3 <= t.length; i++) out.add(t.slice(i, i + 3));
  return out;
};

/** Share of the query's trigrams found in the document: 1 when the query is a verbatim excerpt. */
export function containment(query: string, doc: string): number {
  const q = trigrams(query);
  if (q.size === 0) return 0;
  const d = trigrams(doc);
  let hit = 0;
  for (const g of q) if (d.has(g)) hit++;
  return hit / q.size;
}

export function recall(graph: Graph, text: string, opts: RecallOptions = {}): RecallHit[] {
  const q = ftsQuery(text);
  if (!q) return [];
  const limit = opts.limit ?? RECALL_LIMIT;
  const now = opts.now ?? Date.now();
  let rows: { id: number; kind: RecallKind; ref: string; agent: string; session: string; ts: number; excerpt: string; body: string; rank: number }[];
  try {
    rows = graph
      .stmt<(typeof rows)[number], [string, string, string, number, string, string, number]>(
        `SELECT d.id, d.kind, d.ref, d.agent, d.session, d.ts, d.excerpt, f.body, bm25(recall_fts) AS rank
         FROM recall_fts f JOIN recall_docs d ON d.id = f.rowid
         WHERE recall_fts MATCH ? AND (? = '' OR d.kind = ?) AND d.ts >= ? AND (? = '' OR d.session != ?)
         ORDER BY rank LIMIT ?`,
      )
      .all(q, opts.kind ?? "", opts.kind ?? "", opts.since ?? 0, opts.excludeSession ?? "", opts.excludeSession ?? "", Math.max(limit * 8, 40));
  } catch {
    return [];
  }
  const links = graph.stmt<{ path: string; handle: string; body_hash: string; now_hash: string | null }, [number]>(
    `SELECT l.path, l.handle, l.body_hash,
            (SELECT s.body_hash FROM symbols s WHERE s.handle = l.handle OR s.handle = substr(l.handle, 2)) AS now_hash
     FROM recall_links l WHERE l.doc = ?`,
  );
  const hits: RecallHit[] = rows.map((r) => {
    const ls = links.all(r.id).map((l) => ({ path: l.path, handle: l.handle, stale: l.handle !== "" && l.now_hash !== l.body_hash }));
    const withHandle = ls.filter((l) => l.handle);
    let score = -r.rank * KIND_BIAS[r.kind];
    score *= 0.5 ** (Math.max(0, now - r.ts) / HALF_LIFE[r.kind]);
    if (opts.focus && ls.some((l) => opts.focus!.has(l.path))) score *= 1.5;
    if (withHandle.length > 0 && withHandle.every((l) => l.stale)) score *= 0.5;
    // Only a paragraph can be a paste; a short query shares trigrams with everything.
    const similarity = text.length >= PASTE_MIN ? containment(text, r.body) : 0;
    // A near-verbatim paste is the answer however old it is.
    if (similarity >= 0.6) score += 100 * similarity;
    return { id: r.id, kind: r.kind, ref: r.ref, agent: r.agent, session: r.session, ts: r.ts, excerpt: r.excerpt, score, similarity, links: ls };
  });
  return hits.sort((a, b) => b.score - a.score).slice(0, limit);
}

/** The session most recently written to, when it was written in the last `windowMs`: likely the caller's own. */
export function liveSession(graph: Graph, now = Date.now(), windowMs = 10 * 60_000): string | undefined {
  const r = graph.stmt<{ session: string; ts: number }, []>("SELECT session, ts FROM recall_docs WHERE kind = 'turn' ORDER BY ts DESC LIMIT 1").get();
  return r && now - r.ts <= windowMs ? r.session : undefined;
}

const day = (ts: number): string => (ts ? new Date(ts).toISOString().slice(0, 10) : "undated");

function touched(links: RecallLink[], max = 8): string {
  const handles = links.filter((l) => l.handle);
  const fresh = handles.filter((l) => !l.stale).map((l) => l.handle);
  const stale = handles.filter((l) => l.stale).map((l) => l.handle);
  const covered = new Set(handles.map((l) => l.path));
  const paths = [...new Set(links.filter((l) => !l.handle && !covered.has(l.path)).map((l) => l.path))];
  const parts = [...fresh, ...paths].slice(0, max);
  const more = fresh.length + paths.length - parts.length;
  let s = parts.join(" ");
  if (more > 0) s += ` +${more}`;
  if (stale.length) s += `${s ? " " : ""}(changed since: ${stale.slice(0, 4).join(" ")}${stale.length > 4 ? " …" : ""})`;
  return s;
}

export function headOf(h: RecallHit): string {
  if (h.kind === "turn") return `turn · ${h.agent} · ${day(h.ts)} · session ${h.session.slice(0, 8)}`;
  if (h.kind === "commit") return `commit · ${h.ref.slice(0, 7)} · ${day(h.ts)}`;
  return `branch · ${h.ref} · ${day(h.ts)}`;
}

export function renderRecall(query: string, hits: RecallHit[]): string {
  // A pasted paragraph spans lines; the header must stay one line.
  const flat = query.replace(/\s+/g, " ").trim();
  const q = flat.length > 60 ? `${flat.slice(0, 59)}…` : flat;
  if (hits.length === 0) return `recall "${q}" · nothing said or committed matches`;
  const lines = [`recall "${q}" · ${hits.length} hit${hits.length === 1 ? "" : "s"}`];
  for (const h of hits) {
    lines.push("", `${headOf(h)}${h.similarity >= 0.6 ? " · near-verbatim match" : ""}`);
    if (h.kind !== "commit" || !h.excerpt.startsWith(h.ref.slice(0, 7))) lines.push(`  ${h.excerpt}`);
    else lines.push(`  ${h.excerpt.slice(8)}`);
    const t = touched(h.links);
    if (t) lines.push(`  touched: ${t}`);
  }
  return lines.join("\n");
}

/** What a whole session touched most, for a hit whose own turn made no tool calls. */
export function sessionLinks(graph: Graph, session: string, limit = 10): RecallLink[] {
  return graph
    .stmt<{ path: string; handle: string; stale: number }, [string, number]>(
      `SELECT l.path, l.handle,
              max(CASE WHEN l.handle = '' THEN 0 WHEN coalesce((SELECT s.body_hash FROM symbols s WHERE s.handle = l.handle OR s.handle = substr(l.handle, 2)), '') != l.body_hash THEN 1 ELSE 0 END) AS stale
       FROM recall_links l JOIN recall_docs d ON d.id = l.doc
       WHERE d.session = ? GROUP BY l.path, l.handle ORDER BY count(*) DESC, max(d.ts) DESC LIMIT ?`,
    )
    .all(session, limit)
    .map((l) => ({ path: l.path, handle: l.handle, stale: l.stale === 1 }));
}

/** One line for a hook: where a pasted block came from and what it touched. Ids and handles only, never transcript text. */
export function pasteLine(hit: RecallHit): string {
  const t = touched(hit.links, 10);
  const from = hit.kind === "turn" ? `${hit.agent} session ${hit.session} on ${day(hit.ts)}` : headOf(hit);
  return `sgx recall: the pasted text matches ${from}${t ? `; it touched ${t}` : ""}. \`recall\` with a phrase from it gives more.`;
}
