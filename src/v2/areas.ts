/**
 * Areas and the atlas (docs/v2/design.md): the project drawn the way a person would draw it on a
 * whiteboard. An area is a directory of code; an arrow is "this area imports that one", with the
 * count and the names imported. Purposes come from concept notes, then from the header comment of
 * the area's most imported file, so the atlas explains something before anyone has written a note.
 */
import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { Graph } from "../db/graph.ts";
import { freshness, anchorStates, type Note, type NoteKind } from "./notes.ts";
import type { SessionView } from "./sessions.ts";
import { areaOf } from "./area-key.ts";

export { areaOf };

const CODE_LANGS = new Set(["typescript", "tsx", "javascript", "python", "go", "rust", "java", "csharp", "php", "ruby", "lua", "racket", "c", "cpp"]);
const SKIP = /(^|\/)(node_modules|vendor|dist|build|fixtures|__fixtures__|\.sgx|\.git)(\/|$)/;
const DAY = 86_400_000;

export interface TourStop {
  path: string;
  summary: string;
  importers: number;
}

export interface EntryPoint {
  qualname: string;
  path: string;
  line: number;
  callers: number;
}

export interface Area {
  key: string;
  files: number;
  lines: number;
  purpose: string;
  purposeFrom: "note" | "header" | "none";
  conceptNote?: string;
  tour: TourStop[];
  owners: { name: string; email: string; commits: number }[];
  commits90: number;
  lastCommit: number;
  sessions14: number;
  working: string[];
  notes: Partial<Record<NoteKind, number>>;
  notesChanged: number;
  entry: EntryPoint[];
}

export interface AreaEdge {
  from: string;
  to: string;
  /** Import statements from files in `from` that resolve to files in `to`. */
  count: number;
  names: string[];
  /** Kept out of the default drawing; shown when either end is selected. */
  weak: boolean;
}

export interface Atlas {
  project: { name: string; summary: string };
  areas: Area[];
  edges: AreaEdge[];
}

interface FileRow {
  id: number;
  path: string;
  lang: string;
  loc: number;
}

/** First sentence of a file's header comment: the author's own description of what it is for. */
export function headerSummary(text: string): string {
  const s = text.replace(/^#![^\n]*\n/, "").trimStart();
  let body = "";
  const block = /^\/\*\*?([\s\S]*?)\*\//.exec(s);
  if (block) body = block[1]!.split("\n").map((l) => l.replace(/^\s*\*\s?/, "")).join(" ");
  else if (s.startsWith("//")) {
    const lines: string[] = [];
    for (const l of s.split("\n")) {
      if (!l.trimStart().startsWith("//")) break;
      lines.push(l.replace(/^\s*\/\/\s?/, ""));
    }
    body = lines.join(" ");
  } else {
    const doc = /^(?:"""|''')([\s\S]*?)(?:"""|''')/.exec(s);
    if (doc) body = doc[1]!;
  }
  body = body.replace(/\s+/g, " ").replace(/\{@link ([^}]+)\}/g, "$1").trim();
  if (!body || /^(eslint|@ts-|biome|prettier)/.test(body) || /^(?:see )?<?https?:\/\/\S+>?$/i.test(body)) return "";
  const end = body.search(/(?<=[.!?])\s+(?=[A-Z`(])/);
  const first = end > 0 ? body.slice(0, end) : body;
  return first.length > 260 ? `${first.slice(0, 257).replace(/\s+\S*$/, "")}…` : first;
}

function readmeSummary(root: string): string {
  for (const name of ["README.md", "readme.md", "README"]) {
    const p = join(root, name);
    if (!existsSync(p)) continue;
    const text = readFileSync(p, "utf8");
    const para = text
      .split(/\n\s*\n/)
      .map((b) => b.trim())
      .find((b) => b && !b.startsWith("#") && !b.startsWith("<") && !b.startsWith("[!") && !b.startsWith("!["));
    if (para) return para.replace(/\s+/g, " ").replace(/\[([^\]]+)\]\([^)]+\)/g, "$1").slice(0, 600);
  }
  return "";
}

function projectName(root: string): string {
  try {
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    if (typeof pkg.name === "string") return pkg.name;
  } catch {
    // no manifest
  }
  return basename(root);
}

const toMs = (ts: number): number => (ts > 0 && ts < 1e12 ? ts * 1000 : ts);

export function buildAtlas(graph: Graph, notes: Note[], sessions: SessionView[], now = Date.now()): Atlas {
  const root = graph.root;
  const files = graph
    .stmt<FileRow, []>("SELECT id, path, lang, loc FROM files WHERE is_test = 0 OR is_test IS NULL")
    .all()
    .filter((f) => CODE_LANGS.has(f.lang) && !SKIP.test(f.path));
  const testFiles = graph.stmt<FileRow, []>("SELECT id, path, lang, loc FROM files WHERE is_test = 1").all().filter((f) => CODE_LANGS.has(f.lang) && !SKIP.test(f.path));
  const all = [...files, ...testFiles];
  const areaById = new Map<number, string>();
  const byArea = new Map<string, FileRow[]>();
  for (const f of all) {
    const a = areaOf(f.path);
    areaById.set(f.id, a);
    if (!byArea.has(a)) byArea.set(a, []);
    byArea.get(a)!.push(f);
  }

  // Imports between areas, and how often each file is imported from outside its own area.
  const importRows = graph
    .stmt<{ src: number; dst: number; imported: string; test: number }, []>(
      "SELECT i.file_id AS src, i.target_file_id AS dst, i.imported, f.is_test AS test FROM imports i JOIN files f ON f.id = i.file_id WHERE i.target_file_id IS NOT NULL",
    )
    .all();
  const edgeMap = new Map<string, { count: number; names: Map<string, number> }>();
  const importers = new Map<number, Set<number>>();
  for (const r of importRows) {
    const a = areaById.get(r.src);
    const b = areaById.get(r.dst);
    if (!a || !b) continue;
    // A test importing the test helpers says nothing about how the code is built.
    if (a !== b && !r.test) {
      const k = `${a}\0${b}`;
      const e = edgeMap.get(k) ?? { count: 0, names: new Map() };
      e.count++;
      for (const n of r.imported.split(/[,\s]+/).filter(Boolean)) e.names.set(n, (e.names.get(n) ?? 0) + 1);
      edgeMap.set(k, e);
    }
    if (!importers.has(r.dst)) importers.set(r.dst, new Set());
    importers.get(r.dst)!.add(r.src);
  }

  // Calls into an area's exported symbols from other areas: its entry points.
  const callRows = graph
    .stmt<{ dst: number; qualname: string; dfile: number; line: number; sfile: number }, []>(
      `SELECT e.dst, d.qualname, d.file_id AS dfile, d.start_line AS line, s.file_id AS sfile
       FROM edges e JOIN symbols d ON d.id = e.dst JOIN symbols s ON s.id = e.src
       WHERE e.kind = 'calls' AND e.confidence >= 0.5 AND d.exported = 1 AND d.kind IN ('function','class','method','const')`,
    )
    .all();
  const entryCount = new Map<number, { qualname: string; file: number; line: number; n: number }>();
  for (const r of callRows) {
    const a = areaById.get(r.dfile);
    if (!a || a === areaById.get(r.sfile)) continue;
    const e = entryCount.get(r.dst) ?? { qualname: r.qualname, file: r.dfile, line: r.line, n: 0 };
    e.n++;
    entryCount.set(r.dst, e);
  }
  const pathById = new Map(all.map((f) => [f.id, f.path]));
  // A concept anchored to a directory (`scripts`, `src/app`) names that area; only file anchors fall back to their area.
  const filePaths = new Set(all.map((f) => f.path));
  /** The area a file or directory anchor sits in: `scripts` is the scripts area, not a file at the root. */
  const anchorArea = (path: string): string => {
    const p = path.replace(/\/+$/, "");
    const file = filePaths.has(p) || (!byArea.has(p) && /\.\w+$/.test(p));
    return areaOf(file ? p : `${p}/_`);
  };

  // A main file without a header comment usually documents its main export instead.
  const docRows = graph
    .stmt<{ file_id: number; doc: string; n: number }, []>(
      `SELECT s.file_id, s.doc, (SELECT COUNT(*) FROM edges e WHERE e.dst = s.id AND e.kind = 'calls') AS n
       FROM symbols s WHERE s.exported = 1 AND s.doc != '' AND s.kind IN ('function','class','const','interface')`,
    )
    .all();
  const bestDoc = new Map<number, { doc: string; n: number }>();
  for (const r of docRows) if (!bestDoc.has(r.file_id) || r.n > bestDoc.get(r.file_id)!.n) bestDoc.set(r.file_id, r);
  const symbolDoc = (fileId: number): string => {
    const d = bestDoc.get(fileId);
    return d ? headerSummary(`/** ${d.doc} */`) : "";
  };

  const ownerRows = graph.stmt<{ path: string; email: string; commits: number }, []>("SELECT path, email, commits FROM file_owners").all();
  const names = new Map(graph.stmt<{ email: string; name: string }, []>("SELECT email, name FROM authors").all().map((r) => [r.email, r.name]));
  const since = now - 90 * DAY;
  const commitRows = graph
    .stmt<{ sha: string; path: string; ts: number }, []>("SELECT cf.sha, cf.path, c.author_ts AS ts FROM commit_files cf JOIN commits c ON c.sha = cf.sha")
    .all();

  const areas: Area[] = [];
  for (const [key, list] of byArea) {
    const inArea = (p: string): boolean => areaOf(p) === key;
    const ranked = list
      .filter((f) => !testFiles.includes(f))
      .map((f) => ({ f, main: mainRank(key, f.path), n: [...(importers.get(f.id) ?? [])].filter((s) => areaById.get(s) !== key).length, all: importers.get(f.id)?.size ?? 0 }))
      .sort((a, b) => a.main - b.main || b.n - a.n || b.all - a.all || a.f.path.localeCompare(b.f.path));
    const tour: TourStop[] = [];
    for (const { f, all: n } of ranked) {
      if (tour.length >= 6) break;
      let text = "";
      try {
        text = readFileSync(join(root, f.path), "utf8").slice(0, 4000);
      } catch {
        continue;
      }
      const summary = headerSummary(text) || symbolDoc(f.id);
      if (summary.length >= 20) tour.push({ path: f.path, summary, importers: n });
    }
    const headerOf = (path: string): string => {
      try {
        const summary = headerSummary(readFileSync(join(root, path), "utf8").slice(0, 4000));
        return summary.length >= 20 ? summary : "";
      } catch {
        return "";
      }
    };
    const concepts = notes.filter((n) => n.kind === "concept" && n.status !== "retired");
    // The area's directory first; a top-level area like `src` can't be anchored by directory without
    // covering everything under it, so a concept anchored to one of its own files counts too.
    const concept =
      concepts.find((n) => n.anchors.some((a) => !a.qualname && a.path.replace(/\/+$/, "") === key)) ??
      concepts.find((n) => n.anchors.some((a) => !a.qualname && filePaths.has(a.path) && areaOf(a.path) === key));
    // Without a concept note, only the area's own entry file (its header, else its main export's doc)
    // speaks for the area. The most imported file's comment describes that file ("One pool per function instance…" for all of `server`).
    const main = ranked.find((r) => r.main < NOT_MAIN);
    const purpose = concept ? firstParagraph(concept.body) || concept.title : main ? headerOf(main.f.path) || symbolDoc(main.f.id) : "";
    const owners = new Map<string, number>();
    for (const o of ownerRows) if (inArea(o.path)) owners.set(o.email, (owners.get(o.email) ?? 0) + o.commits);
    const shas = new Set<string>();
    let last = 0;
    for (const c of commitRows) {
      if (!inArea(c.path)) continue;
      const ts = toMs(c.ts);
      if (ts >= since) shas.add(c.sha);
      if (ts > last) last = ts;
    }
    const touched = sessions.filter((s) => s.ended >= now - 14 * DAY && s.edited.some((e) => inArea(e.path)));
    const anchored = notes.filter((n) => n.status !== "retired" && n.source === "note" && n.anchors.some((a) => anchorArea(a.path) === key));
    const counts: Partial<Record<NoteKind, number>> = {};
    let changed = 0;
    for (const n of anchored) {
      counts[n.kind] = (counts[n.kind] ?? 0) + 1;
      if (freshness(anchorStates(graph, n)) !== "current") changed++;
    }
    const entry = [...entryCount.values()]
      .filter((e) => areaById.get(e.file) === key)
      .sort((a, b) => b.n - a.n)
      .slice(0, 6)
      .map((e) => ({ qualname: e.qualname, path: pathById.get(e.file) ?? "", line: e.line, callers: e.n }));
    areas.push({
      key,
      files: list.length,
      lines: list.reduce((s, f) => s + f.loc, 0),
      purpose,
      purposeFrom: concept ? "note" : purpose ? "header" : "none",
      ...(concept ? { conceptNote: concept.slug } : {}),
      tour,
      owners: [...owners]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 3)
        .map(([email, commits]) => ({ email, name: names.get(email) || email.split("@")[0]!, commits })),
      commits90: shas.size,
      lastCommit: last,
      sessions14: touched.length,
      working: [...new Set(touched.filter((s) => s.state === "working").map((s) => s.agent))],
      notes: counts,
      notesChanged: changed,
      entry,
    });
  }

  const edges: AreaEdge[] = [...edgeMap].map(([k, v]) => {
    const [from, to] = k.split("\0") as [string, string];
    return {
      from,
      to,
      count: v.count,
      names: [...v.names].sort((a, b) => b[1] - a[1]).slice(0, 12).map(([n]) => n),
      weak: false,
    };
  });
  // Each area keeps its four strongest outgoing arrows in the default drawing; the rest appear on selection.
  const bySource = new Map<string, AreaEdge[]>();
  for (const e of edges) bySource.set(e.from, [...(bySource.get(e.from) ?? []), e]);
  for (const list of bySource.values()) {
    list.sort((a, b) => b.count - a.count);
    list.forEach((e, i) => (e.weak = i >= 4 && e.count < 10));
  }
  areas.sort((a, b) => b.lines - a.lines);
  return { project: { name: projectName(root), summary: readmeSummary(root) }, areas, edges };
}

/** The file a person would open first: named after the area, then the conventional entry names. */
/** Above every entry name's rank: `app` is 9th in the list, and used to tie with "not an entry file". */
const NOT_MAIN = 99;
function mainRank(key: string, path: string): number {
  const rest = key === "(root)" ? path : path.slice(key.length + 1);
  if (rest.includes("/")) return NOT_MAIN;
  const stem = rest.replace(/\.[^.]+$/, "");
  const area = basename(key);
  if (stem === area || stem === `${area.replace(/s$/, "")}er` || stem === area.replace(/s$/, "")) return 0;
  const order = ["index", "main", "mod", "__init__", "lib", "core", "server", "cli", "app"];
  const i = order.indexOf(stem);
  return i < 0 ? NOT_MAIN : 1 + i;
}

function firstParagraph(text: string): string {
  return (text.split(/\n\s*\n/)[0] ?? "").replace(/\s+/g, " ").trim();
}
