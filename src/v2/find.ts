/**
 * `find` (docs/v2/agent-speed.md): a question or a name in, the few symbols that answer it out, each
 * with its location, signature, the body lines around the words that matched, how many places call
 * it and the notes on it. Sized so an agent can answer from it without opening the file.
 */
import { boosts } from "./feedback.ts";
import { codeHits } from "./passages.ts";
import { words } from "./text.ts";
import { repoPath } from "./paths.ts";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Graph } from "../db/graph.ts";
import { lexicalSearch, phraseSearch } from "../search/index.ts";
import { durationPhrases, expandQuery } from "../search/expand.ts";
import { fuse, ordered } from "../search/rank.ts";
import { identifiers, lineStems, queryTerms } from "../search/terms.ts";
import { vectorSearch, type Embedder } from "../search/vectors.ts";
import { notesFor, type Note } from "./notes.ts";

export interface FindHit {
  /** The symbol's handle, or `file:<path>` for a file. */
  key: string;
  kind: string;
  qualname: string;
  path: string;
  line: number;
  end: number;
  signature: string;
  doc: string;
  /** Lines of the body around the best match, the first line always among them. */
  excerpt: { line: number; text: string }[];
  /** Module constants the excerpt names, with their values: `MAX_TOUCH = 3`. */
  consts: string[];
  callers: number;
  match?: { line: number; text: string; terms: string[] };
  notes: { file: string; slug: string; kind: string; title: string }[];
  /** `name`: the query names it; `words`: keyword match; `meaning`: vector match. */
  via: ("name" | "words" | "meaning" | "feedback" | "concept")[];
  /** The window of a long body that matched, when it ranked above the symbol's opening lines. */
  focus?: { line: number; end: number };
}

export interface FindResult {
  query: string;
  terms: string[];
  hits: FindHit[];
  /** Vectors took part in the ranking. */
  vectors: boolean;
}

export interface FindOptions {
  limit?: number;
  /** Excerpt lines per hit, besides the first line. */
  lines?: number;
  notes?: Note[];
  /** Embeds the query; null or absent means keywords only (the grep hook passes none). */
  embedder?: Embedder | null;
}

/** How much a vector match counts against a keyword match (measured in scripts/find-eval.ts). */
export const VECTOR_WEIGHT = 0.3;
/** How much the expanded words count against the request's own (scripts/context-eval.ts). */
const EXPANSION_WEIGHT = 0.5;
const TEST_PATH = /(^|\/)(tests?|__tests__|spec|fixtures?|e2e|playground)\/|\.(test|spec)\.[a-z]+$/;
const DOC_PATH = /\.(md|mdx|txt|rst)$/;
const PROSE_PATH = /\.(md|mdx|txt|rst|json|jsonc|ya?ml|toml|lock)$/;

interface DocRow {
  id: number;
  path: string;
  key: string;
  kind: string;
  qualname: string;
  line: number;
  end_line: number;
}

/** At most this many words go to the keyword search: the rarest in the index, so a long request isn't searched by its filler. */
const MAX_TERMS = 12;

/** Ranked search_docs rows for a query: exact names first, then keyword and vector lists fused. */
export async function rankDocs(
  graph: Graph,
  query: string,
  opts: { embedder?: Embedder | null; limit?: number; vectorWeight?: number } = {},
): Promise<{ rows: DocRow[]; terms: string[]; vectors: boolean; via: Map<number, Set<FindHit["via"][number]>>; focus: Map<number, { line: number; end: number }> }> {
  const df = graph.stmt<{ n: number }, [string]>("SELECT count(*) AS n FROM search_fts WHERE search_fts MATCH ?");
  const count = (t: string): number => {
    try {
      return df.get(`"${t}"`)?.n ?? 0;
    } catch {
      return 0;
    }
  };
  let terms = queryTerms(query, 40);
  if (terms.length > MAX_TERMS) {
    const n = new Map(terms.map((t) => [t, count(t)]));
    const keep = new Set(terms.filter((t) => n.get(t)! > 0).sort((a, b) => n.get(a)! - n.get(b)!).slice(0, MAX_TERMS));
    terms = terms.filter((t) => keep.has(t));
  }
  const via = new Map<number, Set<FindHit["via"][number]>>();
  const mark = (id: number, how: FindHit["via"][number]) => (via.get(id) ?? via.set(id, new Set()).get(id)!).add(how);
  const byKey = graph.stmt<{ id: number }, [string]>("SELECT id FROM search_docs WHERE key = ?");
  const get = graph.stmt<DocRow, [number]>("SELECT id, path, key, kind, qualname, line, end_line FROM search_docs WHERE id = ?");
  const rows = new Map<number, DocRow>();
  const row = (id: number): DocRow | undefined => {
    if (!rows.has(id)) {
      const r = get.get(id);
      if (r) rows.set(id, r);
    }
    return rows.get(id);
  };
  // A window of a long body (`<handle>#<line>`) stands for its symbol, at the rank of the better of the two.
  const focus = new Map<number, { line: number; end: number }>();
  const canon = (ids: number[]): number[] => {
    const out: number[] = [];
    for (const id of ids) {
      const r = row(id);
      if (!r) continue;
      const hash = r.key.indexOf("#");
      let main = id;
      if (hash >= 0) {
        const m = byKey.get(r.key.slice(0, hash))?.id;
        if (m === undefined || !row(m)) continue;
        main = m;
        if (!out.includes(main) && !focus.has(main)) focus.set(main, { line: r.line, end: r.end_line });
      }
      if (!out.includes(main)) out.push(main);
    }
    return out;
  };
  const exact: number[] = [];
  for (const name of identifiers(query)) {
    for (const s of graph.stmt<{ handle: string }, [string, string]>("SELECT handle FROM symbols WHERE name = ? OR qualname = ? LIMIT 20").all(name, name)) {
      const id = byKey.get(s.handle)?.id;
      if (id !== undefined && !exact.includes(id)) exact.push(id), mark(id, "name");
    }
  }
  const lexical = canon(lexicalSearch(graph, terms, 150)).slice(0, 100);
  for (const id of lexical) mark(id, "words");
  // What the request describes in code's words, and the durations it names as code writes them.
  const related = canon([...phraseSearch(graph, durationPhrases(query), 50), ...lexicalSearch(graph, expandQuery(query, terms), 150)]).slice(0, 100);
  let dense: number[] = [];
  if (opts.embedder && query.trim()) {
    const [q] = await opts.embedder.embed([query], "query");
    // Prose and config sit near any question in meaning; vectors only pick among code and code files.
    dense = q ? canon(vectorSearch(graph, q, 200).filter((id) => !PROSE_PATH.test(row(id)?.path ?? ""))).slice(0, 100) : [];
    for (const id of dense.slice(0, 20)) mark(id, "meaning");
  }
  const score = fuse([
    { ids: lexical, weight: 1 },
    { ids: related, weight: EXPANSION_WEIGHT },
    { ids: dense, weight: opts.vectorWeight ?? VECTOR_WEIGHT },
  ]);
  for (const id of exact) row(id);
  // Tests, fixtures and prose mention everything; for "where is X" the implementation comes first.
  for (const [id, s] of score) {
    const r = rows.get(id);
    if (!r) continue;
    const example = /^(scripts|site|public)\//.test(r.path) && !terms.includes(r.path.split("/")[0]!);
    const factor = TEST_PATH.test(r.path) ? 0.5 : example ? 0.65 : DOC_PATH.test(r.path) ? 0.65 : r.kind === "file" ? 0.8 : 1;
    score.set(id, s * factor);
  }
  const order = [...exact, ...ordered(score).filter((id) => !exact.includes(id))];
  return { rows: order.slice(0, opts.limit ?? 50).map((id) => rows.get(id)!).filter(Boolean), terms, vectors: dense.length > 0, via, focus };
}

const sourceCache = new Map<string, { stamp: string; lines: string[] }>();
export function sourceLines(root: string, path: string): string[] {
  const key = `${root}\0${path}`;
  try {
    if (repoPath(root, path) === null) return [];
    const file = join(root, path);
    const st = statSync(file);
    const stamp = [st.size, st.mtimeMs, st.ctimeMs].join(":");
    const cached = sourceCache.get(key);
    if (cached?.stamp === stamp) return cached.lines;
    const lines = readFileSync(file, "utf8").split("\n");
    if (sourceCache.size > 200) sourceCache.clear();
    sourceCache.set(key, { stamp, lines });
    return lines;
  } catch {
    return [];
  }
}

const clip = (t: string, n = 160): string => (t.length > n ? `${t.slice(0, n - 1)}…` : t);

/** The first line, then a window around the line that holds the most query words. */
export function pickExcerpt(lines: string[], start: number, end: number, terms: string[], want: number, focus?: { line: number; end: number }): { line: number; text: string }[] {
  const stems = lineStems(terms);
  const first = { line: start, text: clip((lines[start - 1] ?? "").trimEnd()) };
  if (want <= 0 || end <= start) return [first];
  let best = -1;
  let bestScore = 0;
  // The window of the body that matched, when one did; else the whole body.
  const [from0, to0] = focus ? [Math.max(start + 1, focus.line), Math.min(end, focus.end)] : [start + 1, end];
  for (let n = from0; n <= Math.min(to0, lines.length); n++) {
    const l = (lines[n - 1] ?? "").toLowerCase();
    const s = stems.filter((t) => l.includes(t)).length;
    if (s > bestScore) (best = n), (bestScore = s);
  }
  if (best < 0 && focus) best = from0 + 1;
  // Nothing matched inside: the opening lines say the most.
  const from = best < 0 ? start + 1 : Math.max(start + 1, best - Math.floor((want - 1) / 2));
  const out = [first];
  // Blank lines and lone brackets carry nothing; the window takes the next line instead.
  for (let n = from; n <= Math.min(end, lines.length) && out.length <= want; n++) {
    const text = (lines[n - 1] ?? "").trimEnd();
    if (!/^[\s{}()[\];,]*$/.test(text)) out.push({ line: n, text: clip(text) });
  }
  return out;
}

/** `MAX_TOUCH = 3` for each upper-case module constant the excerpt names that the file defines at the top level. */
function constValues(lines: string[], excerpt: { text: string }[]): string[] {
  const names = new Set(excerpt.flatMap((e) => e.text.match(/\b[A-Z][A-Z0-9]*_[A-Z0-9_]+\b|\b[A-Z]{3,}\b/g) ?? []));
  const out: string[] = [];
  for (const name of names) {
    const at = lines.findIndex((l) => new RegExp(`^(?:export\\s+)?(?:const|let|var)?\\s*${name}\\s*(?::[^=]+)?=\\s*(.+?);?\\s*$`).test(l));
    if (at < 0) continue;
    const value = lines[at]!.replace(/^[^=]*=\s*/, "").replace(/;\s*$/, "");
    if (value.length <= 80) out.push(`${name} = ${value} (line ${at + 1})`);
    if (out.length >= 3) break;
  }
  return out;
}

/** The symbols that answer `query`, best first. */
export async function find(graph: Graph, query: string, opts: FindOptions = {}): Promise<FindResult> {
  const limit = opts.limit ?? 5;
  const ranked = await rankDocs(graph, query, { embedder: opts.embedder, limit: Math.max(limit * 3, 150) });
  const sym = graph.stmt<{ id: number; signature: string; doc: string }, [string]>("SELECT id, signature, doc FROM symbols WHERE handle = ?");
  const callers = graph.stmt<{ n: number }, [number]>("SELECT count(DISTINCT src) AS n FROM edges WHERE dst = ? AND kind IN ('calls', 'references') AND confidence >= 0.5");
  const fileSyms = graph.stmt<{ qualname: string }, [string]>(
    `SELECT s.qualname FROM symbols s JOIN files f ON f.id = s.file_id LEFT JOIN symbols p ON p.id = s.parent_id
     WHERE f.path = ? AND s.kind NOT IN ('module','key','section','element','selector','property') AND (p.id IS NULL OR p.kind = 'module')
     ORDER BY s.start_line LIMIT 8`,
  );
  // Interleave nearby line matches with whole-symbol results. A module-level
  // explanation can be the only place two terms meet. Preserve exact names.
  const q = words(query).slice(0, 16);
  const extra = q.length < 2 ? [] : codeHits(graph, query, q, ranked.rows.map(r => r.path));
  const matches = new Map<string, NonNullable<FindHit["match"]>>();
  const byPlace = graph.stmt<DocRow, [string, string, number]>(
    "SELECT id, path, key, kind, qualname, line, end_line FROM search_docs WHERE path = ? AND kind = ? AND line = ? LIMIT 1",
  );
  const preferred: DocRow[] = [];
  for (const h of extra) {
    if (h.via === "concept") {
      const r = byPlace.get(h.path, h.kind, h.line);
      if (r) {
        ranked.via.set(r.id, new Set([...(ranked.via.get(r.id) ?? []), "concept"]));
        preferred.push(r);
      }
      continue;
    }
    if (!h.excerpt || !h.excerptLine || h.matched.length < 2) continue;
    const place = byPlace.get(h.path, h.kind, h.kind === "file" ? 1 : h.line);
    if (!place || matches.has(place.key)) continue;
    matches.set(place.key, { line: h.excerptLine, text: h.excerpt, terms: h.matched });
    if (!TEST_PATH.test(h.path) && !/^(scripts|site|public)\//.test(h.path) && !preferred.some(r => r.path === h.path)) preferred.push(place);
  }
  const exact = ranked.rows.filter(r => ranked.via.get(r.id)?.has("name"));
  const others = ranked.rows.filter(r => !exact.includes(r));
  const doc = others.find(r => r.kind === "section" && ranked.via.get(r.id)?.has("words"));
  // Deduplicate before applying rank weights. Otherwise a hit found twice
  // would also push all later hits down two places.
  // Preserve the most confident symbol matches. A question about rationale
  // or documentation gets an earlier passage than an implementation lookup.
  const prose = doc ? [doc] : [];
  const explain = /\b(why|docs?|documentation|guide|decision)\b/i.test(query);
  const merged = [
    ...exact, ...others.slice(0, 2), ...(explain ? prose : []), ...others.slice(2, 3),
    ...preferred.slice(0, 2), ...others.slice(3, 5), ...prose, ...preferred.slice(2, 4), ...others.slice(5),
  ];
  const order = [...new Map(merged.map(r => [r.id, r])).values()];
  const learned = boosts(graph.root, query);
  if (learned.size) {
    // A previous miss can refer to a file that never made the shortlist.
    for (const [path, weight] of learned) {
      if (weight <= 0) continue;
      const i = order.findIndex(r => r.path === path);
      const file = i >= 0 ? order[i] : byPlace.get(path, "file", 1);
      if (!file) continue;
      if (i < 0 || i > exact.length + 2) {
        if (i >= 0) order.splice(i, 1);
        order.splice(exact.length + 2, 0, file);
      }
      ranked.via.set(file.id, new Set([...(ranked.via.get(file.id) ?? []), "feedback"]));
    }
    // Keep exact identifiers first. Rerank the merged result, including nearby lines.
    const rank = new Map<number, number>();
    for (const [i, r] of order.entries()) {
      rank.set(r.id, exact.includes(r) ? 10 - i / order.length : (1 + (learned.get(r.path) ?? 0)) / (10 + i));
    }
    order.sort((a, b) => rank.get(b.id)! - rank.get(a.id)!);
  }
  const hits: FindHit[] = [];
  const seen = new Set<string>();
  for (const r of order) {
    if (hits.length >= limit) break;
    // A method under a class already listed adds little; skip duplicates of the same place.
    const at = `${r.path}:${r.line}`;
    if (seen.has(at)) continue;
    seen.add(at);
    const lines = sourceLines(graph.root, r.path);
    const s = r.kind === "file" ? null : sym.get(r.key);
    const match = matches.get(r.key);
    const excerpt = r.kind === "file" ? (match ? pickExcerpt(lines, match.line, Math.min(match.line + 3, lines.length), ranked.terms, 3) : []) : pickExcerpt(lines, r.line, r.end_line, ranked.terms, opts.lines ?? 5, ranked.focus.get(r.id));
    const notes = (opts.notes ? notesFor(opts.notes, r.path) : [])
      .filter((n) => n.anchors.some((a) => (!a.qualname || a.qualname === r.qualname || r.kind === "file")))
      .slice(0, 3)
      .map((n) => ({ file: n.file, slug: n.slug, kind: n.kind, title: n.title }));
    hits.push({
      key: r.key,
      kind: r.kind,
      qualname: r.qualname,
      path: r.path,
      line: r.line,
      end: r.end_line,
      signature: s?.signature ?? "",
      doc: (s?.doc ?? (r.kind === "file" ? fileSyms.all(r.path).map((x) => x.qualname).join(", ") : "")).replace(/\s+/g, " ").trim(),
      excerpt,
      consts: excerpt.length ? constValues(lines, excerpt) : [],
      callers: s ? callers.get(s.id)!.n : 0,
      notes,
      ...(match ? { match } : {}),
      via: [...(ranked.via.get(r.id) ?? ["words" as const])],
      ...(ranked.focus.has(r.id) ? { focus: ranked.focus.get(r.id) } : {}),
    });
  }
  return { query, terms: ranked.terms, hits, vectors: ranked.vectors };
}

export function renderFind(r: FindResult, opts: { compact?: boolean } = {}): string {
  if (!r.hits.length) return `nothing in the index matches "${r.query}"${r.terms.length ? ` (looked for ${r.terms.join(", ")})` : ""}`;
  const out: string[] = [];
  for (const h of r.hits) {
    const where = h.kind === "file" ? h.path : `${h.path}:${h.line}-${h.end}`;
    out.push(`${where}  ${h.kind} ${h.qualname}${h.callers ? `  ${h.callers} caller${h.callers === 1 ? "" : "s"}` : ""}`);
    if (h.doc) out.push(`  ${clip(h.kind === "file" ? `defines ${h.doc}` : h.doc, opts.compact ? 140 : 300)}`);
    const excerpt = opts.compact ? h.excerpt.slice(0, 3) : h.excerpt;
    for (const e of excerpt) out.push(`  ${String(e.line).padStart(4)}  ${e.text.trim()}`);
    for (const c of h.consts) out.push(`  ${c}`);
    for (const n of h.notes) out.push(`  note ${n.kind}: ${n.title} [${n.file}]`);
  }
  return out.join("\n");
}
