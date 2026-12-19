/**
 * The search index (docs/v2/agent-speed.md): `search_docs` and `search_fts`, rebuilt per file when
 * the file's hash in `files` moves. Runs at the end of every index pass, so it is as current as the
 * symbols it is built from; a pass that changed nothing costs one query.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Graph } from "../db/graph.ts";
import { splitIdentifiers } from "./terms.ts";

/** Symbol kinds that are structure of a data or markup file, not code someone looks for by behaviour. */
const SKIP_KINDS = new Set(["key", "section", "element", "selector", "property", "module"]);
/** Body lines in the keyword index per symbol; a class is indexed by its own lines, and so is each method. */
const BODY_LINES = 40;
/** Body lines in the text that is embedded, and its length: small models read about 200 tokens. */
const VECTOR_LINES = 12;
const VECTOR_CHARS = 800;
/**
 * A function longer than this also gets a row per window of its body, keyed `<handle>#<line>`, so
 * the words and meaning of line 80 count as much as line 3. Ranking folds a window into its symbol.
 */
const CHUNK_MIN = 28;
const CHUNK_LINES = 20;
const CHUNK_STEP = 16;
const CHUNK_KINDS = new Set(["function", "method"]);

export interface SearchDoc {
  key: string;
  kind: string;
  qualname: string;
  line: number;
  end: number;
  name: string;
  doc: string;
  body: string;
  vtext: string;
}

interface SymRow {
  handle: string;
  name: string;
  qualname: string;
  kind: string;
  signature: string;
  doc: string;
  start_line: number;
  end_line: number;
}

/** The comment a file opens with: `//`, `/* *\/`, `#` lines or a Python docstring, up to 30 lines. */
export function leadingComment(source: string): string {
  const out: string[] = [];
  /** The text that closes the block comment or docstring being read, or "" outside one. */
  let close = "";
  for (const raw of source.split("\n").slice(0, 60)) {
    const l = raw.trim();
    if (!out.length && !close && (l === "" || l.startsWith("#!") || /^["']use strict["'];?$/.test(l))) continue;
    if (close) {
      const end = l.indexOf(close);
      out.push((end >= 0 ? l.slice(0, end) : l).replace(/^\*+\s?/, "").trim());
      if (end >= 0) close = "";
    } else if (l.startsWith("/*") || l.startsWith('"""') || l.startsWith("'''")) {
      const open = l.startsWith("/*") ? "/*" : l.slice(0, 3);
      const end = open === "/*" ? "*/" : open;
      const rest = l.slice(open.length).replace(/^\*+/, "");
      const at = rest.indexOf(end);
      out.push((at >= 0 ? rest.slice(0, at) : rest).trim());
      if (at < 0) close = end;
    } else if (l.startsWith("//") || (l.startsWith("#") && !l.startsWith("#include"))) out.push(l.replace(/^(\/\/+|#+)/, "").trim());
    else break;
    if (out.length >= 30) break;
  }
  return out.filter(Boolean).join(" ").replace(/\s+/g, " ").trim();
}

/** Bumped when the rows built for a file change shape; every file is rebuilt once after an upgrade. */
export const SEARCH_VERSION = "3";
/** Search rows for one file: one per symbol worth finding, one for the file itself. */
export function searchDocsFor(path: string, source: string, symbols: SymRow[]): SearchDoc[] {
  const lines = source.split("\n");
  const pathWords = splitIdentifiers(path.replace(/\.[a-z0-9]+$/i, ""));
  const docs: SearchDoc[] = [];
  const header = leadingComment(source);
  docs.push({
    key: `file:${path}`,
    kind: "file",
    qualname: path.split("/").pop()!,
    line: 1,
    end: Math.max(1, lines.length),
    name: `${pathWords} ${path}`,
    doc: header,
    // Top-level comments often explain a constraint no symbol owns.
    body: splitIdentifiers(lines.filter(l => /^\s*(?:\/\/|\*|# )/.test(l)).join("\n").slice(0, 24000)),
    vtext: `file ${pathWords}\n${header}`.slice(0, VECTOR_CHARS),
  });
  if (/\.mdx?$/i.test(path) && !path.startsWith(".sgx/")) {
    let title = path;
    let start = 0;
    let fence = "";
    const flush = (end: number) => {
      const body = lines.slice(start, end).join("\n").trim();
      if (!body) return;
      docs.push({
        key: `section:${start + 1}:${path}`, kind: "section", qualname: title, line: start + 1, end,
        name: splitIdentifiers(title), doc: pathWords, body: splitIdentifiers(body),
        // Only keyword search ranks prose. Reuse the file vector.
        vtext: docs[0]!.vtext,
      });
    };
    for (const [i, line] of lines.entries()) {
      const marker = line.match(/^\s*(```|~~~)/)?.[1];
      if (marker) fence = marker === fence ? "" : fence || marker;
      const h = !fence && line.match(/^#{1,6}\s+(.+)/);
      if (h || i - start >= 36) {
        flush(i);
        start = i;
        if (h) title = h[1]!.trim();
      }
    }
    flush(lines.length);
    return docs;
  }
  for (const s of symbols) {
    if (SKIP_KINDS.has(s.kind)) continue;
    const bodyLines = lines.slice(s.start_line, Math.min(s.end_line, s.start_line + BODY_LINES)).map((l) => l.trim()).filter(Boolean);
    const doc = s.doc.replace(/\s+/g, " ").trim();
    const split = splitIdentifiers(s.qualname || s.name);
    docs.push({
      key: s.handle,
      kind: s.kind,
      qualname: s.qualname || s.name,
      line: s.start_line,
      end: s.end_line,
      name: `${s.kind} ${split} ${s.qualname} ${pathWords}`,
      doc: `${doc} ${s.signature}`.trim(),
      body: splitIdentifiers(bodyLines.join("\n")),
      vtext: `${s.kind} ${split} in ${path}\n${doc}\n${(lines[s.start_line - 1] ?? "").trim()}\n${bodyLines.slice(0, VECTOR_LINES).join("\n")}`.slice(0, VECTOR_CHARS),
    });
    if (!CHUNK_KINDS.has(s.kind) || s.end_line - s.start_line + 1 < CHUNK_MIN) continue;
    for (let from = s.start_line + VECTOR_LINES; from <= s.end_line - 4; from += CHUNK_STEP) {
      const to = Math.min(s.end_line, from + CHUNK_LINES - 1);
      const chunk = lines.slice(from - 1, to).map((l) => l.trim()).filter(Boolean);
      if (chunk.length < 3) continue;
      docs.push({
        key: `${s.handle}#${from}`,
        kind: s.kind,
        qualname: s.qualname || s.name,
        line: from,
        end: to,
        name: split,
        doc: "",
        body: splitIdentifiers(chunk.join("\n")),
        vtext: `${s.kind} ${split} in ${path}, lines ${from}-${to}\n${chunk.join("\n")}`.slice(0, VECTOR_CHARS),
      });
    }
  }
  return docs;
}

/** Rebuild the search rows of every file whose content changed since they were built; drop rows of files that are gone. */
export function refreshSearch(graph: Graph): { files: number; docs: number } {
  if (graph.getMeta("search_version") !== SEARCH_VERSION) {
    graph.stmt("DELETE FROM search_files").run();
    graph.setMeta("search_version", SEARCH_VERSION);
  }
  const stale = graph
    .stmt<{ id: number; path: string; hash: string }, []>(
      `SELECT f.id, f.path, f.hash FROM files f LEFT JOIN search_files s ON s.path = f.path
       WHERE f.source_id IS NULL AND (s.hash IS NULL OR s.hash != f.hash)`,
    )
    .all();
  const gone = graph
    .stmt<{ path: string }, []>("SELECT s.path FROM search_files s WHERE NOT EXISTS (SELECT 1 FROM files f WHERE f.path = s.path AND f.source_id IS NULL)")
    .all();
  // Rows an sgx from before migration 22 rewrote: it leaves rev at 0 and doesn't bump search_rev.
  const older = graph.stmt<{ n: number }, []>("SELECT count(*) AS n FROM search_files WHERE rev = 0").get()!.n;
  if (!stale.length && !gone.length && !older) return { files: 0, docs: 0 };
  const symbolsOf = graph.stmt<SymRow, [number]>("SELECT handle, name, qualname, kind, signature, doc, start_line, end_line FROM symbols WHERE file_id = ? ORDER BY start_line");
  const built = stale.map((f) => {
    let source = "";
    try {
      source = readFileSync(join(graph.root, f.path), "utf8");
    } catch {
      // Gone between the index pass and now: recorded with its hash, so it isn't retried until it changes.
    }
    return { ...f, docs: source ? searchDocsFor(f.path, source, symbolsOf.all(f.id)) : [] };
  });
  let n = 0;
  graph.tx(() => {
    // Bumped with every change to the rows; each rebuilt file records it (docs/v2/responsive-find.md).
    const rev = Number(graph.getMeta("search_rev") ?? "0") + 1;
    graph.setMeta("search_rev", String(rev));
    if (older) {
      // Stamped, so in-memory views patch them; and remembered, so the user hears to restart it.
      graph.stmt("UPDATE search_files SET rev = ? WHERE rev = 0").run(rev);
      graph.setMeta("older_writer_at", String(Date.now()));
    }
    const dropFts = graph.stmt("DELETE FROM search_fts WHERE rowid IN (SELECT id FROM search_docs WHERE path = ?)");
    const dropDocs = graph.stmt("DELETE FROM search_docs WHERE path = ?");
    const insDoc = graph.stmt("INSERT INTO search_docs (path, key, kind, qualname, line, end_line, vtext, vtext_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
    const insFts = graph.stmt("INSERT INTO search_fts (rowid, name, doc, body) VALUES (?, ?, ?, ?)");
    const mark = graph.stmt("INSERT OR REPLACE INTO search_files (path, hash, rev) VALUES (?, ?, ?)");
    for (const { path } of gone) {
      dropFts.run(path);
      dropDocs.run(path);
      graph.stmt("DELETE FROM search_files WHERE path = ?").run(path);
    }
    for (const f of built) {
      dropFts.run(f.path);
      dropDocs.run(f.path);
      for (const d of f.docs) {
        const r = insDoc.run(f.path, d.key, d.kind, d.qualname, d.line, d.end, d.vtext, Bun.hash(d.vtext).toString(36));
        insFts.run(Number(r.lastInsertRowid), d.name, d.doc, d.body);
        n++;
      }
      mark.run(f.path, f.hash, rev);
    }
  });
  return { files: built.length + gone.length, docs: n };
}

/** Rows holding any of these phrases (`86 400 000`), most recent index order. */
export function phraseSearch(graph: Graph, phrases: string[], limit = 50): number[] {
  if (!phrases.length) return [];
  const match = phrases.map((p) => `"${p.replaceAll('"', '""')}"`).join(" OR ");
  try {
    return graph
      .stmt<{ id: number }, [string, number]>("SELECT rowid AS id FROM search_fts WHERE search_fts MATCH ? ORDER BY bm25(search_fts, 4.0, 2.0, 1.0) LIMIT ?")
      .all(match, limit)
      .map((r) => r.id);
  } catch {
    return [];
  }
}

/**
 * Keyword search: the terms ORed through FTS5 (porter), ranked by bm25 with the name weighted over the
 * doc and the doc over the body. Returns search_docs ids, best first.
 */
export function lexicalSearch(graph: Graph, terms: string[], limit = 100): number[] {
  if (!terms.length) return [];
  const match = terms.map((t) => `"${t.replaceAll('"', '""')}"`).join(" OR ");
  try {
    return graph
      .stmt<{ id: number }, [string, number]>("SELECT rowid AS id FROM search_fts WHERE search_fts MATCH ? ORDER BY bm25(search_fts, 4.0, 2.0, 1.0) LIMIT ?")
      .all(match, limit)
      .map((r) => r.id);
  } catch {
    return [];
  }
}
