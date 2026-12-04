/**
 * What the web UI's Explore section reads (docs/v2/ui.md): the file tree, one file's source with
 * its symbols, notes and links to definitions, an area's files and the imports among them, which
 * agent hosts are wired, and the text an agent receives from a hook or a tool.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Graph } from "../db/graph.ts";
import { areaOf } from "./area-key.ts";
import { headerSummary } from "./areas.ts";
import { ShownLedger, touchBrief } from "./brief.ts";
import { initV2 } from "./init.ts";
import { anchorCovers, anchorStates, notesFor, type Freshness, type Note, type NoteKind, type NoteStatus } from "./notes.ts";
import type { SessionView } from "./sessions.ts";

const MIN_CONFIDENCE = 0.9;
const MAX_SOURCE_BYTES = 600_000;
/** Kinds that are not code a person navigates by: markup and config entries, and the per-file module symbol. */
const NOISE = new Set(["key", "section", "element", "selector", "property", "module"]);

export interface TreeFile {
  path: string;
  lang: string;
  lines: number;
  /** Notes anchored to the file or a symbol in it; directory notes are counted on the area. */
  notes: number;
  /** Agents with a session working now that edited this file. */
  working: string[];
  test: boolean;
}

export function fileTree(graph: Graph, notes: Note[], sessions: SessionView[]): TreeFile[] {
  const rows = graph.stmt<{ path: string; lang: string; loc: number; test: number | null }, []>("SELECT path, lang, loc, is_test AS test FROM files ORDER BY path").all();
  const noteCount = new Map<string, number>();
  for (const n of notes) {
    if (n.source !== "note" || n.status === "retired") continue;
    for (const p of new Set(n.anchors.filter((a) => a.qualname || !a.path.endsWith("/")).map((a) => a.path))) noteCount.set(p, (noteCount.get(p) ?? 0) + 1);
  }
  const working = new Map<string, Set<string>>();
  for (const s of sessions) {
    if (s.state !== "working") continue;
    for (const e of s.edited) {
      if (!working.has(e.path)) working.set(e.path, new Set());
      working.get(e.path)!.add(s.agent);
    }
  }
  return rows.map((r) => ({ path: r.path, lang: r.lang, lines: r.loc, notes: noteCount.get(r.path) ?? 0, working: [...(working.get(r.path) ?? [])], test: !!r.test }));
}

export interface SourceSymbol {
  qualname: string;
  name: string;
  kind: string;
  line: number;
  end: number;
  exported: boolean;
  /** Nesting depth: 0 for top-level, 1 for a method of a class. */
  depth: number;
  signature: string;
  doc: string;
  /** Call sites in other symbols, at confidence 0.9 and up. */
  callers: number;
  tests: number;
}

export interface SourceNote {
  slug: string;
  kind: NoteKind;
  title: string;
  status: NoteStatus;
  body: string;
  freshness: Freshness;
  /** The first line of the symbol it is anchored to; 0 when it is about the whole file or its directory. */
  line: number;
  /** `path#symbol`, the file, or the directory the anchor names. */
  on: string;
}

export interface SourceLink {
  line: number;
  /** The identifier as written on that line. */
  name: string;
  /** Graph id of the definition. */
  to: string;
}

export interface Source {
  path: string;
  area: string;
  lang: string;
  lines: number;
  text: string;
  /** True when the file was larger than the cap and `text` is its first 600 KB. */
  truncated: boolean;
  summary: string;
  symbols: SourceSymbol[];
  notes: SourceNote[];
  links: SourceLink[];
  /** Import statements that resolve to a file in the index. */
  imports: { line: number; to: string }[];
  /** What the PreToolUse hook adds to an agent's context the first time it opens this file. */
  brief: string;
}

/** One indexed file as the code view needs it. Null for a path the index doesn't hold. */
export function sourceOf(graph: Graph, notes: Note[], path: string): Source | null {
  const file = graph.stmt<{ id: number; lang: string; loc: number }, [string]>("SELECT id, lang, loc FROM files WHERE path = ?").get(path);
  if (!file) return null;
  const full = join(graph.root, path);
  if (!existsSync(full) || !statSync(full).isFile()) return null;
  const raw = readFileSync(full);
  const truncated = raw.byteLength > MAX_SOURCE_BYTES;
  const text = (truncated ? raw.subarray(0, MAX_SOURCE_BYTES) : raw).toString("utf8");

  const rows = graph
    .stmt<{ id: number; parent: number | null; qualname: string; name: string; kind: string; line: number; end: number; exported: number; signature: string; doc: string }, [number]>(
      "SELECT id, parent_id AS parent, qualname, name, kind, start_line AS line, end_line AS end, exported, signature, doc FROM symbols WHERE file_id = ? ORDER BY start_line, end_line DESC",
    )
    .all(file.id)
    .filter((r) => !NOISE.has(r.kind));
  const count = (kind: string, min: number): Map<number, number> =>
    new Map(
      graph
        .stmt<{ dst: number; n: number }, [number, string, number]>("SELECT e.dst, COUNT(*) AS n FROM edges e JOIN symbols d ON d.id = e.dst WHERE d.file_id = ? AND e.kind = ? AND e.confidence >= ? AND e.src != e.dst GROUP BY e.dst")
        .all(file.id, kind, min)
        .map((r) => [r.dst, r.n]),
    );
  const callers = count("calls", MIN_CONFIDENCE);
  const tests = count("tests", MIN_CONFIDENCE);
  const depthOf = new Map<number, number>();
  const symbols: SourceSymbol[] = rows.map((r) => {
    const depth = r.parent !== null && depthOf.has(r.parent) ? depthOf.get(r.parent)! + 1 : 0;
    depthOf.set(r.id, depth);
    return { qualname: r.qualname, name: r.name, kind: r.kind, line: r.line, end: r.end, exported: !!r.exported, depth, signature: r.signature, doc: r.doc, callers: callers.get(r.id) ?? 0, tests: tests.get(r.id) ?? 0 };
  });

  const fileNotes: SourceNote[] = [];
  for (const n of notesFor(notes, path)) {
    if (n.source !== "note") continue;
    const states = anchorStates(graph, n);
    const here = states.filter((s) => anchorCovers(s.anchor, path));
    const fresh: Freshness = here.some((s) => s.state === "missing") ? "missing" : here.some((s) => s.state === "changed") ? "changed" : "current";
    // One block per note, at its first symbol in this file; a file or directory anchor sits above line 1.
    const first = here.filter((s) => s.anchor.qualname && s.line).sort((a, b) => a.line! - b.line!)[0] ?? here[0]!;
    fileNotes.push({ slug: n.slug, kind: n.kind, title: n.title, status: n.status, body: n.body, freshness: fresh, line: first.anchor.qualname ? (first.line ?? 0) : 0, on: first.anchor.qualname ? `${first.anchor.path}#${first.anchor.qualname}` : first.anchor.path });
  }
  fileNotes.sort((a, b) => a.line - b.line);

  const links = graph
    .stmt<{ line: number; name: string; qualname: string; path: string }, [number, number]>(
      `SELECT DISTINCT e.line, d.name, d.qualname, f.path FROM edges e JOIN symbols s ON s.id = e.src JOIN symbols d ON d.id = e.dst JOIN files f ON f.id = d.file_id
       WHERE s.file_id = ? AND e.kind IN ('calls','references','extends','implements') AND e.confidence >= ? AND e.line > 0 AND e.src != e.dst ORDER BY e.line`,
    )
    .all(file.id, MIN_CONFIDENCE)
    .map((r) => ({ line: r.line, name: r.name, to: `sym:${r.path}#${r.qualname}` }));
  const imports = graph
    .stmt<{ line: number; path: string }, [number]>("SELECT DISTINCT i.line, f.path FROM imports i JOIN files f ON f.id = i.target_file_id WHERE i.file_id = ? AND i.line > 0 ORDER BY i.line")
    .all(file.id)
    .map((r) => ({ line: r.line, to: r.path }));

  return {
    path,
    area: areaOf(path),
    lang: file.lang,
    lines: file.loc,
    text,
    truncated,
    summary: headerSummary(text.slice(0, 4000)),
    symbols,
    notes: fileNotes,
    links,
    imports,
    brief: touchBrief(graph, notes, path, () => true).text,
  };
}

export interface AreaFile {
  path: string;
  lines: number;
  summary: string;
  symbols: number;
  notes: number;
  /** Files anywhere in the repository that import it. */
  importers: number;
  test: boolean;
}

/** An area's files and the imports among them: the same drawing as the atlas, one level down. */
export function areaFiles(graph: Graph, notes: Note[], key: string): { files: AreaFile[]; edges: { from: string; to: string; count: number }[] } {
  const rows = graph
    .stmt<{ id: number; path: string; loc: number; test: number | null }, []>("SELECT id, path, loc, is_test AS test FROM files")
    .all()
    .filter((r) => areaOf(r.path) === key);
  const ids = new Map(rows.map((r) => [r.id, r.path]));
  const importers = new Map<number, Set<number>>();
  const edges = new Map<string, number>();
  for (const r of graph.stmt<{ src: number; dst: number }, []>("SELECT file_id AS src, target_file_id AS dst FROM imports WHERE target_file_id IS NOT NULL").all()) {
    if (!ids.has(r.dst) || r.src === r.dst) continue;
    if (!importers.has(r.dst)) importers.set(r.dst, new Set());
    importers.get(r.dst)!.add(r.src);
    if (ids.has(r.src)) {
      const k = `${ids.get(r.src)}\0${ids.get(r.dst)}`;
      edges.set(k, (edges.get(k) ?? 0) + 1);
    }
  }
  const symbols = new Map(graph.stmt<{ file_id: number; n: number }, []>("SELECT file_id, COUNT(*) AS n FROM symbols WHERE parent_id IS NULL GROUP BY file_id").all().map((r) => [r.file_id, r.n]));
  const files = rows
    .map((r) => {
      let summary = "";
      try {
        summary = headerSummary(readFileSync(join(graph.root, r.path), "utf8").slice(0, 4000));
      } catch {}
      return { path: r.path, lines: r.loc, summary, symbols: symbols.get(r.id) ?? 0, notes: notes.filter((n) => n.source === "note" && n.status !== "retired" && n.anchors.some((a) => a.path === r.path)).length, importers: importers.get(r.id)?.size ?? 0, test: !!r.test };
    })
    .sort((a, b) => Number(a.test) - Number(b.test) || b.importers - a.importers || b.lines - a.lines);
  return { files, edges: [...edges].map(([k, count]) => ({ from: k.split("\0")[0]!, to: k.split("\0")[1]!, count })) };
}

export interface HostWiring {
  host: "Claude Code" | "Codex" | "opencode";
  /** The flag for `sgx init`. */
  flag: string;
  wired: boolean;
  files: { file: string; missing: string[] }[];
}

/** Which agent hosts this repository is wired for: the files `sgx init` would still change. */
export async function wiring(root: string): Promise<HostWiring[]> {
  const out: HostWiring[] = [];
  const hosts = [
    { host: "Claude Code", flag: "--claude", opts: { claude: true } },
    { host: "Codex", flag: "--codex", opts: { claude: false, codex: true } },
    // The version only picks which plugin text to compare against; asking the binary costs a process start.
    { host: "opencode", flag: "--opencode", opts: { claude: false, opencode: true, opencodeMajor: 2 } },
  ] as const;
  for (const h of hosts) {
    try {
      const results = await initV2(root, { ...h.opts, dryRun: true });
      // The opencode plugin differs by major version; a plugin file that exists counts as wired.
      const files = results.map((r) => ({ file: r.file, missing: h.host === "opencode" && r.file.endsWith(".js") && existsSync(join(root, r.file)) ? [] : r.changes }));
      out.push({ host: h.host, flag: h.flag, wired: files.every((f) => !f.missing.length), files });
    } catch (e) {
      out.push({ host: h.host, flag: h.flag, wired: false, files: [{ file: "", missing: [(e as Error).message] }] });
    }
  }
  return out;
}

/** Notes sgx put in a session's context, from the shown ledger (kept for two days). */
export function shownTo(root: string, notes: Note[], session: string): { slug: string; kind: NoteKind; title: string; ts: number }[] {
  const seen = new ShownLedger(root).entries(session);
  return Object.entries(seen)
    .map(([slug, ts]) => ({ slug, ts, note: notes.find((n) => n.slug === slug) }))
    .filter((x) => x.note)
    .map((x) => ({ slug: x.slug, kind: x.note!.kind, title: x.note!.title, ts: x.ts }))
    .sort((a, b) => a.ts - b.ts);
}

/** Where the memory stands, for the project page: what is written down, where, and whether it reached agents. */
export interface MemoryState {
  /** Notes in .sgx/notes that are not retired. */
  notes: number;
  byKind: Partial<Record<NoteKind, number>>;
  accepted: number;
  proposed: number;
  areas: number;
  areasWithNotes: number;
  /** From the shown ledger, which keeps two days. */
  shown: { sessions: number; notes: number };
}

export function memoryState(root: string, notes: Note[], areas: { notes: Partial<Record<NoteKind, number>> }[]): MemoryState {
  const own = notes.filter((n) => n.source === "note" && n.status !== "retired");
  const byKind: Partial<Record<NoteKind, number>> = {};
  for (const n of own) byKind[n.kind] = (byKind[n.kind] ?? 0) + 1;
  return {
    notes: own.length,
    byKind,
    accepted: own.filter((n) => n.status === "accepted").length,
    proposed: own.filter((n) => n.status === "proposed").length,
    areas: areas.length,
    areasWithNotes: areas.filter((a) => Object.values(a.notes).some((v) => (v ?? 0) > 0)).length,
    shown: new ShownLedger(root).totals(),
  };
}

/** How many sessions were shown this note, from the same ledger. */
export const shownCount = (root: string, slug: string): number => new ShownLedger(root).sessionsShown(slug);
