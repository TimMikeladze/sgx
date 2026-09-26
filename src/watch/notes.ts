import type { Graph } from "../db/graph.ts";
import { lookupSymbol, type SymbolRow } from "../index/handles.ts";

/** An anchored note (docs/spec.md §1 `notes`, "Anchored notes"). */
export interface NoteRecord {
  id: number;
  handle: string;
  text: string;
  author: string;
  createdTs: number;
  /** The anchor's body changed after the note was written, or the anchor no longer exists. */
  stale: boolean;
  /** The handle no longer resolves to a symbol. */
  orphaned: boolean;
  /** Where the anchor is now; empty when orphaned. */
  qualname: string;
  path: string;
  line: number | null;
}

interface Row {
  id: number;
  handle: string;
  text: string;
  author: string;
  created_ts: number;
  body_hash_at: string;
  body_hash: string | null;
  qualname: string | null;
  path: string | null;
  start_line: number | null;
}

const SELECT = `SELECT n.id, n.handle, n.text, n.author, n.created_ts, n.body_hash_at, s.body_hash, s.qualname, f.path, s.start_line
  FROM notes n LEFT JOIN symbols s ON s.handle = n.handle LEFT JOIN files f ON f.id = s.file_id`;

function toNote(r: Row): NoteRecord {
  const orphaned = r.body_hash === null;
  return {
    id: r.id,
    handle: r.handle,
    text: r.text,
    author: r.author,
    createdTs: r.created_ts,
    stale: orphaned || (r.body_hash_at !== "" && r.body_hash_at !== r.body_hash),
    orphaned,
    qualname: r.qualname ?? "",
    path: r.path ?? "",
    line: r.start_line,
  };
}

export type AddNoteResult = { note: NoteRecord } | { none: true } | { candidates: SymbolRow[] } | { empty: true };

/**
 * Attach a note to the symbol `ref` names (handle, `path#qualname` or a unique bare name). The note records the
 * body hash it was written against, so it turns stale when that body changes.
 */
export function addNote(graph: Graph, ref: string, text: string, author = ""): AddNoteResult {
  const body = text.trim();
  if (!body) return { empty: true };
  const found = lookupSymbol(graph, ref);
  if ("none" in found) return { none: true };
  if ("candidates" in found) return { candidates: found.candidates };
  const s = found.symbol;
  const id = Number(graph.stmt("INSERT INTO notes (handle, text, author, created_ts, body_hash_at) VALUES (?, ?, ?, ?, ?)").run(s.handle, body, author, Date.now(), s.body_hash).lastInsertRowid);
  return { note: toNote(graph.stmt<Row, [number]>(`${SELECT} WHERE n.id = ?`).get(id)!) };
}

/** Notes in creation order; for one symbol when `handle` is given. */
export function listNotes(graph: Graph, handle?: string): NoteRecord[] {
  const rows = handle === undefined ? graph.stmt<Row, []>(`${SELECT} ORDER BY n.id`).all() : graph.stmt<Row, [string]>(`${SELECT} WHERE n.handle = ? ORDER BY n.id`).all(handle);
  return rows.map(toNote);
}

export type EditNoteResult = { note: NoteRecord } | { none: true } | { empty: true };

/**
 * Rewrite note `id`'s text and re-anchor it to its symbol's current body, so a stale note that has been
 * reviewed stops reading as stale. An orphaned note keeps its text change but stays orphaned.
 */
export function editNote(graph: Graph, id: number, text: string): EditNoteResult {
  const body = text.trim();
  if (!body) return { empty: true };
  const row = graph.stmt<Row, [number]>(`${SELECT} WHERE n.id = ?`).get(id);
  if (!row) return { none: true };
  graph.stmt("UPDATE notes SET text = ?, body_hash_at = ? WHERE id = ?").run(body, row.body_hash ?? row.body_hash_at, id);
  return { note: toNote(graph.stmt<Row, [number]>(`${SELECT} WHERE n.id = ?`).get(id)!) };
}

export function removeNote(graph: Graph, id: number): boolean {
  return graph.stmt("DELETE FROM notes WHERE id = ?").run(id).changes > 0;
}

const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();

/** `#3 @k3f9a login  src/auth/login.ts:12 ~stale: retries twice on 503`. */
export function renderNote(n: NoteRecord): string {
  const where = n.orphaned ? "(symbol gone)" : `${n.qualname}  ${n.path}:${n.line}`;
  return `#${n.id} ${n.handle} ${where}${n.stale ? " ~stale" : ""}: ${oneLine(n.text)}`;
}
