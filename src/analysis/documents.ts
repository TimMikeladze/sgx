import type { Graph } from "../db/graph.ts";

/**
 * Documents: which prose governs which code, and when it fell behind (docs/documents.md).
 *
 * A `documents` edge runs from a document's module symbol to what it covers. Three sources, three
 * confidences: a front-matter `covers:` glob is 1.0 because the document said so, a resolved link
 * is 0.9, a fenced block's info string 0.7. A path or name merely mentioned in prose is never a
 * source — the finding this feeds is only worth having if people trust it.
 */

export const DOC_CONFIDENCE = { covers: 1.0, link: 0.9, fence: 0.7 } as const;
/** A document that says this is documenting something on its way out; it never goes stale. */
const DEPRECATED = new Set(["deprecated", "obsolete", "archived", "superseded"]);

export interface DocMetaRow {
  file_id: number;
  title: string;
  description: string;
  owner: string;
  status: string;
  covers: string;
}

export interface DocLinkRow {
  file_id: number;
  path: string;
  symbol: string | null;
  confidence: number;
  line: number;
}

const coversOf = (row: { covers: string }): string[] => row.covers.split("\n").map((s) => s.trim()).filter(Boolean);

/** Normalise `docs/../src/a.ts` and `./a.ts` against the directory holding the document. */
export function resolveDocPath(fromPath: string, target: string): string {
  const raw = target.trim().replace(/^\.\//, "");
  if (raw === "") return "";
  const base = raw.startsWith("/") ? [] : fromPath.split("/").slice(0, -1);
  const parts = raw.replace(/^\//, "").split("/");
  const out = [...base];
  for (const part of parts) {
    if (part === "" || part === ".") continue;
    if (part === "..") out.pop();
    else out.push(part);
  }
  return out.join("/");
}

/** A `covers:` entry matches a path as a glob, as an exact path, or as a directory prefix. */
export function coversMatcher(pattern: string): (path: string) => boolean {
  const value = pattern.replace(/^\.\//, "").replace(/\/+$/, "");
  if (value === "") return () => false;
  if (/[*?[\]{}]/.test(value)) {
    const glob = new Bun.Glob(value);
    return (path) => glob.match(path);
  }
  const prefix = `${value}/`;
  return (path) => path === value || path.startsWith(prefix);
}

interface FileRow {
  id: number;
  path: string;
}

/**
 * Rebuild `documents` edges. `scope` null does every document; otherwise the documents whose own
 * file changed, plus — when the file set changed — every document, because a `covers:` glob can
 * match a file that has only just appeared.
 */
export function refreshDocumentEdges(graph: Graph, scope: { files: Set<number>; fileSetChanged: boolean } | null): void {
  const docs = graph.stmt<DocMetaRow & { path: string }, []>(
    "SELECT d.file_id, d.title, d.description, d.owner, d.status, d.covers, f.path FROM doc_meta d JOIN files f ON f.id = d.file_id",
  ).all();
  const linked = graph.stmt<{ file_id: number; path: string }, []>(
    "SELECT DISTINCT l.file_id, f.path FROM doc_links l JOIN files f ON f.id = l.file_id",
  ).all();
  const byId = new Map<number, string>();
  for (const d of docs) byId.set(d.file_id, d.path);
  for (const l of linked) byId.set(l.file_id, l.path);
  if (byId.size === 0 && scope !== null && !scope.fileSetChanged) return;

  let dirty: number[];
  if (scope === null || scope.fileSetChanged) dirty = [...byId.keys()];
  else dirty = [...byId.keys()].filter((id) => scope.files.has(id));
  // A document removed from the graph takes its edges with it through the cascade.
  if (dirty.length === 0) return;

  const files = graph.stmt<FileRow, []>("SELECT id, path FROM files").all();
  const fileByPath = new Map(files.map((f) => [f.path, f.id]));
  const metaById = new Map(docs.map((d) => [d.file_id, d]));
  const linksOf = graph.stmt<DocLinkRow, [number]>("SELECT file_id, path, symbol, confidence, line FROM doc_links WHERE file_id = ? ORDER BY rowid");
  const moduleOf = graph.stmt<{ id: number }, [number]>("SELECT id FROM symbols WHERE file_id = ? AND kind = 'module'");
  const symbolIn = graph.stmt<{ id: number }, [number, string, string]>(
    "SELECT id FROM symbols WHERE file_id = ? AND (qualname = ?2 OR name = ?3) AND kind != 'module' ORDER BY start_line LIMIT 1",
  );
  const del = graph.stmt("DELETE FROM edges WHERE src = ? AND kind = 'documents'");
  const ins = graph.stmt("INSERT INTO edges (src, dst, kind, confidence, line) VALUES (?, ?, 'documents', ?, ?)");
  const moduleCache = new Map<number, number | undefined>();
  const moduleId = (fileId: number): number | undefined => {
    if (!moduleCache.has(fileId)) moduleCache.set(fileId, moduleOf.get(fileId)?.id);
    return moduleCache.get(fileId);
  };

  for (const docFileId of dirty.sort((a, b) => a - b)) {
    const src = moduleId(docFileId);
    if (src === undefined) continue;
    del.run(src);
    const docPath = byId.get(docFileId)!;
    const best = new Map<number, { confidence: number; line: number }>();
    const offer = (dst: number, confidence: number, line: number) => {
      if (dst === src) return;
      const have = best.get(dst);
      if (!have || confidence > have.confidence) best.set(dst, { confidence, line });
    };

    const meta = metaById.get(docFileId);
    if (meta) {
      for (const pattern of coversOf(meta)) {
        const match = coversMatcher(pattern);
        for (const f of files) {
          if (f.id === docFileId || !match(f.path)) continue;
          const dst = moduleId(f.id);
          if (dst !== undefined) offer(dst, DOC_CONFIDENCE.covers, 0);
        }
      }
    }
    for (const link of linksOf.all(docFileId)) {
      // A link is relative to the document; a fenced block's info string is conventionally written
      // from the repository root. Try the first, fall back to the second.
      const relative = resolveDocPath(docPath, link.path);
      const targetId = fileByPath.get(relative) ?? fileByPath.get(resolveDocPath("", link.path));
      if (targetId === undefined || targetId === docFileId) continue;
      const named = link.symbol === null ? undefined : symbolIn.get(targetId, link.symbol, link.symbol)?.id;
      const dst = named ?? moduleId(targetId);
      if (dst !== undefined) offer(dst, link.confidence, link.line);
    }
    for (const [dst, edge] of [...best].sort((a, b) => a[0] - b[0])) ins.run(src, dst, edge.confidence, edge.line);
  }
}

export interface DocumentOf {
  /** The document. */
  path: string;
  title: string;
  owner: string;
  status: string;
  confidence: number;
  /** The covered path, and the symbol when the edge names one. */
  covered: string;
  symbol: string | null;
  line: number;
}

/** Documents covering any of these repository paths, strongest claim first. */
export function documentsCovering(graph: Graph, paths: readonly string[]): DocumentOf[] {
  if (paths.length === 0) return [];
  const rows = graph.stmt<DocumentOf & { covered: string }, [string]>(
    `SELECT df.path AS path, COALESCE(m.title, '') AS title, COALESCE(m.owner, '') AS owner, COALESCE(m.status, '') AS status,
            e.confidence AS confidence, cf.path AS covered,
            CASE WHEN d.kind = 'module' THEN NULL ELSE d.qualname END AS symbol, e.line AS line
       FROM edges e
       JOIN symbols s ON s.id = e.src
       JOIN files df ON df.id = s.file_id
       JOIN symbols d ON d.id = e.dst
       JOIN files cf ON cf.id = d.file_id
       LEFT JOIN doc_meta m ON m.file_id = df.id
      WHERE e.kind = 'documents' AND cf.path IN (SELECT value FROM json_each(?))
      ORDER BY e.confidence DESC, df.path, cf.path`,
  ).all(JSON.stringify([...paths]));
  return rows;
}

/** What one document covers. */
export function documentCovers(graph: Graph, docPath: string): DocumentOf[] {
  return graph.stmt<DocumentOf, [string]>(
    `SELECT df.path AS path, COALESCE(m.title, '') AS title, COALESCE(m.owner, '') AS owner, COALESCE(m.status, '') AS status,
            e.confidence AS confidence, cf.path AS covered,
            CASE WHEN d.kind = 'module' THEN NULL ELSE d.qualname END AS symbol, e.line AS line
       FROM edges e
       JOIN symbols s ON s.id = e.src
       JOIN files df ON df.id = s.file_id
       JOIN symbols d ON d.id = e.dst
       JOIN files cf ON cf.id = d.file_id
       LEFT JOIN doc_meta m ON m.file_id = df.id
      WHERE e.kind = 'documents' AND df.path = ?
      ORDER BY e.confidence DESC, cf.path`,
  ).all(docPath);
}

export interface DocumentSummary {
  path: string;
  title: string;
  owner: string;
  status: string;
  /** Number of files this document covers. */
  covers: number;
  /** Commits that have touched a covered file since this document last moved; -1 without history. */
  behind: number;
  lastTs: number;
}

interface Timing {
  docTs: number;
  behind: number;
  /** The covered path that is furthest ahead. */
  ahead: string;
}

const hasHistory = (graph: Graph): boolean => (graph.stmt<{ n: number }, []>("SELECT count(*) AS n FROM commits").get()?.n ?? 0) > 0;

/**
 * How far a document has fallen behind what it covers: the number of commits that touched a
 * covered file after the document itself last moved. Zero when it is level, -1 without history.
 */
function timing(graph: Graph, docPath: string, covered: readonly string[], history: boolean): Timing {
  if (!history) return { docTs: 0, behind: -1, ahead: "" };
  const lastOf = graph.stmt<{ ts: number }, [string]>("SELECT COALESCE(max(c.author_ts), 0) AS ts FROM commit_files cf JOIN commits c ON c.sha = cf.sha WHERE cf.path = ?");
  const since = graph.stmt<{ n: number }, [string, number]>("SELECT count(*) AS n FROM commit_files cf JOIN commits c ON c.sha = cf.sha WHERE cf.path = ? AND c.author_ts > ?");
  // A mirrored source's fetch stands in for its last commit; it has none.
  const docTs = sourceChangedTs(graph, docPath) || (lastOf.get(docPath)?.ts ?? 0);
  let behind = 0;
  let ahead = "";
  for (const path of covered) {
    const n = since.get(path, docTs)?.n ?? 0;
    if (n > behind) {
      behind = n;
      ahead = path;
    }
  }
  return { docTs, behind, ahead };
}

/** Every document in the graph, with what it covers and how far behind it is. */
export function listDocuments(graph: Graph): DocumentSummary[] {
  const history = hasHistory(graph);
  const docs = graph.stmt<{ path: string; title: string; owner: string; status: string }, []>(
    `SELECT DISTINCT f.path AS path, COALESCE(m.title, '') AS title, COALESCE(m.owner, '') AS owner, COALESCE(m.status, '') AS status
       FROM files f
       JOIN symbols s ON s.file_id = f.id AND s.kind = 'module'
       JOIN edges e ON e.src = s.id AND e.kind = 'documents'
       LEFT JOIN doc_meta m ON m.file_id = f.id
      ORDER BY f.path`,
  ).all();
  return docs.map((d) => {
    const covered = [...new Set(documentCovers(graph, d.path).map((c) => c.covered))];
    const t = timing(graph, d.path, covered, history);
    return { ...d, covers: covered.length, behind: t.behind, lastTs: t.docTs };
  });
}

export interface Stale {
  doc: string;
  title: string;
  owner: string;
  /** The covered path that moved furthest ahead of it. */
  ahead: string;
  behind: number;
}

/** Documents whose covered code has moved on without them. */
export function staleDocuments(graph: Graph): Stale[] {
  const history = hasHistory(graph);
  if (!history) return [];
  const out: Stale[] = [];
  for (const d of listDocuments(graph)) {
    if (DEPRECATED.has(d.status)) continue;
    const covered = [...new Set(documentCovers(graph, d.path).map((c) => c.covered))];
    const t = timing(graph, d.path, covered, history);
    if (t.behind > 0) out.push({ doc: d.path, title: d.title, owner: d.owner, ahead: t.ahead, behind: t.behind });
  }
  return out.sort((a, b) => b.behind - a.behind || (a.doc < b.doc ? -1 : 1));
}

/** True when a document says it is on its way out, and so should never raise a finding. */
export function isDeprecated(status: string): boolean {
  return DEPRECATED.has(status.toLowerCase());
}

/** Commits that touched `path` after `since`; 0 without history. */
export function commitsSince(graph: Graph, path: string, since: number): number {
  return graph.stmt<{ n: number }, [string, number]>(
    "SELECT count(*) AS n FROM commit_files cf JOIN commits c ON c.sha = cf.sha WHERE cf.path = ? AND c.author_ts > ?",
  ).get(path, since)?.n ?? 0;
}

/** When `path` last moved in history; 0 when it never has. */
/**
 * When a mirrored source last changed, in the same seconds-since-epoch unit commits use. A remote
 * document has no commits, so its fetch is what "the document last moved" means for it.
 */
export function sourceChangedTs(graph: Graph, path: string): number {
  const row = graph
    .stmt<{ ts: number }, [string]>("SELECT COALESCE(MAX(s.changed_ts, s.fetched_ts), 0) AS ts FROM files f JOIN sources s ON s.id = f.source_id WHERE f.path = ?")
    .get(path);
  return !row || row.ts === 0 ? 0 : Math.floor(row.ts / 1000);
}

export function lastCommitTs(graph: Graph, path: string): number {
  return (
    sourceChangedTs(graph, path) ||
    (graph.stmt<{ ts: number }, [string]>(
      "SELECT COALESCE(max(c.author_ts), 0) AS ts FROM commit_files cf JOIN commits c ON c.sha = cf.sha WHERE cf.path = ?",
    ).get(path)?.ts ?? 0)
  );
}

// -- rendering ---------------------------------------------------------------------------------

const conf = (c: number): string => (c < 1 ? ` ~${c.toFixed(2)}` : "");

/** `sgx docs` with no target: every document, what it covers and how far behind it is. */
export function renderDocuments(rows: DocumentSummary[]): string {
  if (rows.length === 0) return "no documents cover anything yet — add `covers:` front matter or link a file";
  const width = Math.max(...rows.map((r) => r.path.length));
  const lines = rows.map((r) => {
    const behind = r.behind < 0 ? "no history" : r.behind === 0 ? "up to date" : `${r.behind} commit${r.behind === 1 ? "" : "s"} behind`;
    const tail = [r.status, r.owner].filter(Boolean).join(" · ");
    return `${r.path.padEnd(width)}  covers ${String(r.covers).padStart(3)}  ${behind}${tail ? `  ${tail}` : ""}`;
  });
  const stale = rows.filter((r) => r.behind > 0).length;
  lines.push(`${rows.length} document${rows.length === 1 ? "" : "s"} · ${stale} behind`);
  return lines.join("\n");
}

/** `sgx docs <target>`: what documents a path, or what one document covers. */
export function renderDocumentsOf(target: string, covering: DocumentOf[], covers: DocumentOf[]): string {
  const lines: string[] = [];
  if (covers.length > 0) {
    lines.push(`${target} covers ${covers.length} file${covers.length === 1 ? "" : "s"}`);
    for (const c of covers) lines.push(`  ${c.covered}${c.symbol ? `#${c.symbol}` : ""}${conf(c.confidence)}`);
  }
  if (covering.length > 0) {
    if (lines.length > 0) lines.push("");
    lines.push(`${target} is documented by:`);
    // One line per document: its strongest claim, and the symbols it names inside the file.
    const grouped = new Map<string, { best: DocumentOf; symbols: string[] }>();
    for (const d of covering) {
      const have = grouped.get(d.path);
      if (!have) grouped.set(d.path, { best: d, symbols: d.symbol ? [d.symbol] : [] });
      else {
        if (d.confidence > have.best.confidence) have.best = d;
        if (d.symbol && !have.symbols.includes(d.symbol)) have.symbols.push(d.symbol);
      }
    }
    for (const { best, symbols } of grouped.values()) {
      const named = symbols.length > 0 ? ` → ${symbols.join(", ")}` : "";
      lines.push(`  ${best.path}${named}${conf(best.confidence)}${best.title ? `  ${best.title}` : ""}`);
    }
  }
  return lines.length === 0 ? `nothing documents ${target}, and it documents nothing` : lines.join("\n");
}

/** `sgx docs --stale`. */
export function renderStale(rows: Stale[]): string {
  if (rows.length === 0) return "no document is behind the code it covers";
  const lines = rows.map((r) => `${r.doc}  ${r.behind} commit${r.behind === 1 ? "" : "s"} behind ${r.ahead}${r.owner ? `  owner ${r.owner}` : ""}`);
  lines.push(`${rows.length} stale document${rows.length === 1 ? "" : "s"}`);
  return lines.join("\n");
}
