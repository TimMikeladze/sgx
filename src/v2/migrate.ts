/**
 * `sgx v2 import-v1`: bring v1's knowledge forward once (docs/v2/design.md, "What happens to v1").
 * v1 `notes` rows become gotchas, map decisions become decisions (or questions when nothing was
 * chosen) and map risks become gotchas, each anchored to the symbols and files v1 anchored it to.
 * The v1 database is read, never changed; a title that already exists is skipped, so running it
 * twice imports nothing the second time.
 */
import type { Graph } from "../db/graph.ts";
import { readNotes, writeNote, type Note, type NoteKind, type NoteStatus } from "./notes.ts";

export interface ImportResult {
  written: Note[];
  skipped: string[];
}

const title = (text: string): string => {
  const first = text.replace(/\s+/g, " ").trim().split(/(?<=[.!?])\s/)[0] ?? "";
  return first.length > 120 ? `${first.slice(0, 117).replace(/\s+\S*$/, "")}…` : first;
};

export function importV1(graph: Graph, opts: { dryRun?: boolean } = {}): ImportResult {
  const root = graph.root;
  const existing = new Set(readNotes(root).map((n) => n.title.toLowerCase()));
  const written: Note[] = [];
  const skipped: string[] = [];
  const handleTo = (handle: string): string | null => {
    const row = graph.stmt<{ path: string; qualname: string }, [string]>("SELECT f.path, s.qualname FROM symbols s JOIN files f ON f.id = s.file_id WHERE s.handle = ?").get(handle);
    return row ? `${row.path}#${row.qualname}` : null;
  };
  const add = (kind: NoteKind, t: string, body: string, anchors: string[], by: string, status: NoteStatus, from: string) => {
    if (!t) return skipped.push(`${from}: empty`);
    if (existing.has(t.toLowerCase())) return skipped.push(`${from}: "${t}" already exists`);
    existing.add(t.toLowerCase());
    if (opts.dryRun) {
      written.push({ slug: "", file: "", kind, title: t, status, anchors: anchors.map((a) => ({ path: a })), by, created: "", body, source: "note" });
      return;
    }
    written.push(writeNote(root, graph, { kind, title: t, body, anchors, by, status }).note);
  };

  const notes = graph.stmt<{ id: number; handle: string; text: string; author: string; created_ts: number }, []>("SELECT id, handle, text, author, created_ts FROM notes ORDER BY id").all();
  for (const n of notes) {
    const anchor = handleTo(n.handle);
    if (!anchor) skipped.push(`note #${n.id}: symbol ${n.handle} is gone; imported unanchored`);
    const day = n.created_ts ? new Date(n.created_ts).toISOString().slice(0, 10) : "";
    // A v1 note an agent wrote was never reviewed; one a person wrote was their own statement.
    add("gotcha", title(n.text), n.text, anchor ? [anchor] : [], `${n.author || "v1 note"}${day ? ` ${day}` : ""}`, n.author === "agent" || !n.author ? "proposed" : "accepted", `note #${n.id}`);
  }

  let nodes: { id: string; label: string; kind: string; note: string; options_json: string; chosen: string; created_by: string; created_ts: number }[] = [];
  try {
    nodes = graph.stmt<(typeof nodes)[number], []>("SELECT id, label, kind, note, options_json, chosen, created_by, created_ts FROM map_nodes WHERE scope = '' AND kind IN ('decision','risk') ORDER BY created_ts, length(id), id").all();
  } catch {
    // a v1 database from before the map has no map tables
  }
  for (const m of nodes) {
    const anchors = graph
      .stmt<{ kind: string; target: string }, [string]>("SELECT kind, target FROM map_anchors WHERE scope = '' AND node = ?")
      .all(m.id)
      .map((a) => (a.kind === "symbol" ? handleTo(a.target) : a.kind === "file" || a.kind === "document" ? a.target : null))
      .filter((a): a is string => !!a);
    let options: string[] = [];
    try {
      options = JSON.parse(m.options_json);
    } catch {
      options = [];
    }
    const by = `${m.created_by || "v1 map"} ${new Date(m.created_ts || Date.now()).toISOString().slice(0, 10)}`;
    if (m.kind === "decision") {
      const body = [m.note, options.length ? `Options: ${options.join("; ")}.` : "", m.chosen ? `Decision: ${m.chosen}.` : ""].filter(Boolean).join("\n\n");
      add(m.chosen ? "decision" : "question", m.label, body, anchors, by, m.chosen ? "accepted" : "proposed", `map ${m.id}`);
    } else add("gotcha", m.label, m.note, anchors, by, "proposed", `map ${m.id}`);
  }
  return { written, skipped };
}
