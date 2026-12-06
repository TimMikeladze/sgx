/**
 * Notes (docs/v2/design.md): one Markdown file per decision, rule, gotcha, concept or question under
 * `.sgx/notes/`, committed with the code. The index is only used to pin and check anchors; a note
 * never lives in a database, so deleting the index (`.git/sgx/graph.db`) loses nothing a person wrote.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Graph } from "../db/graph.ts";
import { coversMatcher } from "../analysis/documents.ts";

export const NOTES_DIR = ".sgx/notes";
export const KINDS = ["decision", "rule", "gotcha", "concept", "question"] as const;
export const STATUSES = ["proposed", "accepted", "retired"] as const;
export type NoteKind = (typeof KINDS)[number];
export type NoteStatus = (typeof STATUSES)[number];

/** `path#qualname@hash` pins a symbol; a bare path or glob covers a file or directory. */
export interface Anchor {
  path: string;
  qualname?: string;
  hash?: string;
}

export interface Note {
  slug: string;
  /** Repository-relative file the note was read from. */
  file: string;
  kind: NoteKind;
  title: string;
  status: NoteStatus;
  anchors: Anchor[];
  by: string;
  created: string;
  supersedes?: string;
  body: string;
  /** `doc` for Markdown elsewhere in the repo whose `covers:` front matter makes it a concept note. */
  source: "note" | "doc";
}

export type Freshness = "current" | "changed" | "missing";

export interface AnchorState {
  anchor: Anchor;
  state: Freshness;
  line?: number;
  /** A symbol anchor whose body now lives under another path: the move the index detected. */
  movedTo?: string;
}

const HASH_LEN = 8;

export function parseAnchor(raw: string): Anchor {
  const text = raw.trim();
  const hashAt = text.lastIndexOf("#");
  if (hashAt <= 0) return { path: text };
  const path = text.slice(0, hashAt);
  let qualname = text.slice(hashAt + 1);
  let hash: string | undefined;
  const at = qualname.lastIndexOf("@");
  if (at > 0 && /^[0-9a-z]{4,}$/.test(qualname.slice(at + 1))) {
    hash = qualname.slice(at + 1);
    qualname = qualname.slice(0, at);
  }
  return hash ? { path, qualname, hash } : { path, qualname };
}

export function formatAnchor(a: Anchor): string {
  if (!a.qualname) return a.path;
  return `${a.path}#${a.qualname}${a.hash ? `@${a.hash}` : ""}`;
}

/** The YAML this file format needs: scalars and lists of scalars. Nothing else is accepted. */
export function parseFrontMatter(text: string): { fields: Record<string, string | string[]>; body: string } | null {
  if (!text.startsWith("---\n")) return null;
  const end = text.indexOf("\n---", 4);
  if (end < 0) return null;
  const fields: Record<string, string | string[]> = {};
  let list: string | null = null;
  for (const line of text.slice(4, end).split("\n")) {
    if (!line.trim()) continue;
    const item = /^\s+-\s+(.*)$/.exec(line);
    if (item && list) {
      (fields[list] as string[]).push(unquote(item[1]!));
      continue;
    }
    const kv = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(line);
    if (!kv) continue;
    const [, key, value] = kv;
    if (value === "") {
      fields[key!] = [];
      list = key!;
    } else {
      fields[key!] = unquote(value!);
      list = null;
    }
  }
  return { fields, body: text.slice(end + 4).replace(/^\r?\n/, "").trim() };
}

function unquote(v: string): string {
  const s = v.trim();
  if (s.startsWith('"') && s.endsWith('"')) {
    try {
      return JSON.parse(s);
    } catch {
      return s.slice(1, -1);
    }
  }
  if (s.startsWith("'") && s.endsWith("'")) return s.slice(1, -1).replaceAll("''", "'");
  return s;
}

// A `#` only starts a YAML comment after whitespace, so `path#symbol` anchors stay unquoted.
const scalar = (v: string): string => (/^[\w./@#()+-](?:[^:#"']|(?<!\s)#)*$/.test(v) && !/\s$/.test(v) ? v : JSON.stringify(v));

export function serializeNote(n: Omit<Note, "slug" | "file" | "source">): string {
  const lines = ["---", `kind: ${n.kind}`, `title: ${scalar(n.title)}`, `status: ${n.status}`];
  if (n.anchors.length) {
    lines.push("anchors:");
    for (const a of n.anchors) lines.push(`  - ${scalar(formatAnchor(a))}`);
  }
  if (n.by) lines.push(`by: ${scalar(n.by)}`);
  if (n.created) lines.push(`created: ${n.created}`);
  if (n.supersedes) lines.push(`supersedes: ${n.supersedes}`);
  lines.push("---", "", n.body.trim(), "");
  return lines.join("\n");
}

export function parseNote(text: string, file: string): Note | null {
  const fm = parseFrontMatter(text);
  if (!fm) return null;
  const f = fm.fields;
  const kind = String(f.kind ?? "") as NoteKind;
  if (!KINDS.includes(kind)) return null;
  const status = (STATUSES.includes(String(f.status) as NoteStatus) ? String(f.status) : "proposed") as NoteStatus;
  const anchors = (Array.isArray(f.anchors) ? f.anchors : f.anchors ? [f.anchors] : []).map(parseAnchor);
  const slug = file.split("/").pop()!.replace(/\.md$/, "");
  const note: Note = {
    slug,
    file,
    kind,
    title: String(f.title ?? slug),
    status,
    anchors,
    by: String(f.by ?? ""),
    created: String(f.created ?? ""),
    body: fm.body,
    source: "note",
  };
  if (typeof f.supersedes === "string" && f.supersedes) note.supersedes = f.supersedes;
  return note;
}

/** Every note under `.sgx/notes/`, plus documents that declare `covers:`, read as concepts. */
export function readNotes(root: string, graph?: Graph): Note[] {
  const dir = join(root, NOTES_DIR);
  const out: Note[] = [];
  if (existsSync(dir)) {
    for (const name of readdirSync(dir).sort()) {
      if (!name.endsWith(".md")) continue;
      const file = `${NOTES_DIR}/${name}`;
      const note = parseNote(readFileSync(join(dir, name), "utf8"), file);
      if (note) out.push(note);
    }
  }
  if (graph) out.push(...documentNotes(graph));
  return out;
}

function documentNotes(graph: Graph): Note[] {
  const rows = graph
    .stmt<{ path: string; title: string; status: string; covers: string; description: string }, []>(
      "SELECT f.path, d.title, d.status, d.covers, d.description FROM doc_meta d JOIN files f ON f.id = d.file_id WHERE d.covers != ''",
    )
    .all();
  return rows
    .filter((r) => !r.path.startsWith(`${NOTES_DIR}/`) && !/deprecated|superseded/i.test(r.status))
    .map((r) => ({
      slug: r.path,
      file: r.path,
      kind: "concept" as const,
      title: r.title || r.path,
      status: "accepted" as const,
      anchors: r.covers.split("\n").map((c) => c.trim()).filter(Boolean).map((path) => ({ path })),
      by: "",
      created: "",
      body: r.description,
      source: "doc" as const,
    }));
}

/** File name from a title: lowercase words joined by hyphens, cut at a word boundary under 64 characters. */
export function slugify(title: string): string {
  const words = title
    .toLowerCase()
    .replace(/[`'"]/g, "")
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  let slug = "";
  for (const w of words) {
    if (slug && slug.length + 1 + w.length > 64) break;
    slug = slug ? `${slug}-${w}` : w.slice(0, 64);
  }
  return slug || "note";
}

interface SymbolHit {
  body_hash: string;
  start_line: number;
}

function symbolAt(graph: Graph, path: string, qualname: string): SymbolHit | null {
  return graph
    .stmt<SymbolHit, [string, string]>(
      "SELECT s.body_hash, s.start_line FROM symbols s JOIN files f ON f.id = s.file_id WHERE f.path = ? AND s.qualname = ? ORDER BY s.start_line LIMIT 1",
    )
    .get(path, qualname);
}

/** Fill in the body hash of every symbol anchor that names a symbol the index knows. */
export function pinAnchors(graph: Graph, anchors: Anchor[]): { anchors: Anchor[]; unknown: string[] } {
  const unknown: string[] = [];
  const pinned = anchors.map((a) => {
    if (!a.qualname) {
      if (!pathKnown(graph, a.path)) unknown.push(a.path);
      return { path: a.path };
    }
    const hit = symbolAt(graph, a.path, a.qualname);
    if (!hit) {
      unknown.push(formatAnchor(a));
      return { path: a.path, qualname: a.qualname };
    }
    return { path: a.path, qualname: a.qualname, hash: hit.body_hash.slice(0, HASH_LEN) };
  });
  return { anchors: pinned, unknown };
}

function pathKnown(graph: Graph, path: string): boolean {
  const plain = path.replace(/^\.\//, "").replace(/\/+$/, "");
  if (!/[*?[\]{}]/.test(plain)) {
    return !!graph.stmt<{ n: number }, [string]>("SELECT 1 AS n FROM files WHERE path = ?1 OR substr(path, 1, length(?1) + 1) = ?1 || '/' LIMIT 1").get(plain);
  }
  const match = coversMatcher(path);
  return graph
    .stmt<{ path: string }, []>("SELECT path FROM files")
    .all()
    .some((r) => match(r.path));
}

export function anchorStates(graph: Graph, note: Note): AnchorState[] {
  return note.anchors.map((anchor) => {
    if (!anchor.qualname) return { anchor, state: pathKnown(graph, anchor.path) ? "current" : "missing" };
    const hit = symbolAt(graph, anchor.path, anchor.qualname);
    if (!hit) {
      const moved = anchor.hash
        ? graph
            .stmt<{ path: string }, [string, string]>(
              "SELECT f.path FROM symbols s JOIN files f ON f.id = s.file_id WHERE s.qualname = ? AND s.body_hash LIKE ? LIMIT 1",
            )
            .get(anchor.qualname, `${anchor.hash}%`)
        : null;
      return moved ? { anchor, state: "missing", movedTo: moved.path } : { anchor, state: "missing" };
    }
    const state: Freshness = !anchor.hash || hit.body_hash.startsWith(anchor.hash) ? "current" : "changed";
    return { anchor, state, line: hit.start_line };
  });
}

export function freshness(states: AnchorState[]): Freshness {
  if (states.some((s) => s.state === "missing")) return "missing";
  if (states.some((s) => s.state === "changed")) return "changed";
  return "current";
}

/** Does this anchor cover `path`: the same file, a directory above it, or a matching glob. */
export function anchorCovers(a: Anchor, path: string): boolean {
  if (a.qualname) return a.path === path;
  return coversMatcher(a.path)(path);
}

export function notesFor(notes: Note[], path: string): Note[] {
  return notes.filter((n) => n.status !== "retired" && n.anchors.some((a) => anchorCovers(a, path)));
}

export interface NewNote {
  kind: NoteKind;
  title: string;
  body?: string;
  anchors?: string[];
  by?: string;
  status?: NoteStatus;
  supersedes?: string;
}

export function writeNote(root: string, graph: Graph | null, input: NewNote, now = new Date()): { note: Note; unknown: string[] } {
  if (!KINDS.includes(input.kind)) throw new Error(`kind must be one of ${KINDS.join(", ")}`);
  const title = input.title.trim();
  if (!title) throw new Error("a note needs a title");
  const parsed = (input.anchors ?? []).map(parseAnchor);
  const { anchors, unknown } = graph ? pinAnchors(graph, parsed) : { anchors: parsed, unknown: [] };
  const dir = join(root, NOTES_DIR);
  mkdirSync(dir, { recursive: true });
  allowNotesInGitignore(root);
  const base = slugify(title);
  let slug = base;
  for (let i = 2; existsSync(join(dir, `${slug}.md`)); i++) slug = `${base}-${i}`;
  const fields = {
    kind: input.kind,
    title,
    status: input.status ?? "proposed",
    anchors,
    by: input.by ?? "",
    created: now.toISOString().slice(0, 10),
    body: input.body ?? "",
    ...(input.supersedes ? { supersedes: input.supersedes } : {}),
  };
  writeFileSync(join(dir, `${slug}.md`), serializeNote(fields));
  writeNotesIndex(root);
  return { note: { ...fields, slug, file: `${NOTES_DIR}/${slug}.md`, source: "note" }, unknown };
}

export function findNote(notes: Note[], slug: string): Note | undefined {
  return notes.find((n) => n.slug === slug || n.file === slug || n.file === `${NOTES_DIR}/${slug}.md`);
}

/**
 * Change a note's status, kind or body in place. Accepting re-pins its anchors: the person
 * accepting it has read the code as it is now, so "changed since accepted" restarts from here.
 */
export function updateNote(
  root: string,
  graph: Graph | null,
  slug: string,
  change: { status?: NoteStatus; kind?: NoteKind; body?: string; title?: string; anchors?: string[] },
): Note {
  const note = findNote(readNotes(root), slug);
  if (!note) throw new Error(`no note ${slug} in ${NOTES_DIR}`);
  if (change.kind && !KINDS.includes(change.kind)) throw new Error(`kind must be one of ${KINDS.join(", ")}`);
  if (change.title !== undefined && !change.title.trim()) throw new Error("a note needs a title");
  const { anchors: rawAnchors, ...rest } = change;
  const next: Note = { ...note, ...rest };
  // New anchors, or an acceptance, pin to the code as it is now: the person has just read it.
  const anchors = rawAnchors ? rawAnchors.map(parseAnchor) : note.anchors;
  if ((rawAnchors || change.status === "accepted") && graph) next.anchors = pinAnchors(graph, anchors.map((a) => ({ path: a.path, ...(a.qualname ? { qualname: a.qualname } : {}) }))).anchors;
  else next.anchors = anchors;
  writeFileSync(join(root, note.file), serializeNote(next));
  writeNotesIndex(root);
  return next;
}

/**
 * `.sgx/` is ignored wholesale; notes and saved reviews are the directories in it that belong in git.
 * Under a `*` pattern the directory and the files in it both have to be re-included.
 */
export function allowInSgxGitignore(root: string, dir: string): void {
  const path = join(root, ".sgx", ".gitignore");
  mkdirSync(join(root, ".sgx"), { recursive: true });
  const text = existsSync(path) ? readFileSync(path, "utf8") : "*\n";
  const missing = [`!${dir}/`, `!${dir}/**`].filter((l) => !text.split("\n").includes(l));
  if (missing.length) writeFileSync(path, `${text.replace(/\n*$/, "\n")}${missing.join("\n")}\n`);
}

export const allowNotesInGitignore = (root: string): void => allowInSgxGitignore(root, "notes");

export const NOTES_INDEX = ".sgx/v2/notes-index.md";

/**
 * What a note asks of someone changing the code, in one line: its last imperative sentence when it
 * has one ("Join any new part with '.', never '-'"), else its first. A title alone states a fact; in
 * the opencode run the agent saw the title and still did the wrong thing.
 */
export function gist(body: string): string {
  const sentences = body.replace(/\s+/g, " ").trim().split(/(?<=[.!?])\s+(?=[A-Z`])/).filter(Boolean);
  const imperative = [...sentences].reverse().find((x) => /^(Never|Don't|Do not|Always|Keep|Use|Join|Report|Make|Leave|Avoid|Run|Check|Read|Call|Add|Remove|Fail|Retry)\b/.test(x));
  const pick = imperative ?? sentences[0] ?? "";
  return pick.length > 200 ? `${pick.slice(0, 197).replace(/\s+\S*$/, "")}…` : pick;
}
const INDEX_MAX = 80;

/**
 * One line per note, for hosts with no hook to push a note when a file is opened (opencode 2 reads
 * it through `instructions`). Titles and anchors only, so the cost per turn stays a few hundred tokens;
 * the agent calls `brief` for the full note. Rewritten whenever sgx writes a note, and when the MCP
 * server starts, so a pull that brought new notes is picked up by the next session.
 */
export function renderNotesIndex(notes: Note[]): string {
  const live = notes.filter((n) => n.source === "note" && n.status !== "retired" && n.kind !== "concept");
  const order: Record<NoteKind, number> = { rule: 0, gotcha: 1, decision: 2, question: 3, concept: 4 };
  const lines = live
    .sort((a, b) => order[a.kind] - order[b.kind] || a.title.localeCompare(b.title))
    .slice(0, INDEX_MAX)
    .map((n) => `- ${n.kind}${n.status === "proposed" ? " (proposed)" : ""}: ${n.title}${n.anchors.length ? ` [${n.anchors.map((a) => formatAnchor({ path: a.path, ...(a.qualname ? { qualname: a.qualname } : {}) })).join(", ")}]` : ""}${gist(n.body) ? `. ${gist(n.body)}` : ""}`);
  const head = [
    "# What this repository knows (sgx)",
    "",
    "Rules, gotchas and decisions recorded for this code. When you work on a file named below, read the note first: call the sgx `brief` tool with the file's path, or read it in `.sgx/notes/`. Leave questions to a person.",
    "",
  ];
  return `${[...head, ...(lines.length ? lines : ["(no notes yet)"])].join("\n")}${live.length > INDEX_MAX ? `\n- …and ${live.length - INDEX_MAX} more in .sgx/notes/` : ""}\n`;
}

export const AGENTS_START = "<!-- sgx -->";
export const AGENTS_END = "<!-- /sgx -->";

/** The marked AGENTS.md block: what to call, then the notes index. Hosts with no hook read it every turn. */
export function agentsBlock(notes: Note[]): string {
  const index = renderNotesIndex(notes).split("\n").slice(4).join("\n").trim();
  return [
    AGENTS_START,
    "This repository keeps decisions, rules and gotchas the code doesn't show as notes in `.sgx/notes/`. The ones below apply to the files named; follow them when you change those files. The sgx MCP tools give the full note (`brief` with a path), answer how, where and why (`ask`), show a file's history (`graph`), check a change before you finish (`review`) and record a new note (`note`). Leave questions to a person.",
    "",
    index,
    AGENTS_END,
  ].join("\n");
}

/** Rewrite the notes index, and the AGENTS.md block when `init --opencode` put one there; unchanged files are not touched. */
export function writeNotesIndex(root: string): string {
  const notes = readNotes(root);
  const path = join(root, NOTES_INDEX);
  mkdirSync(join(root, ".sgx", "v2"), { recursive: true });
  writeFileSync(path, renderNotesIndex(notes));
  const agents = join(root, "AGENTS.md");
  if (existsSync(agents)) {
    const text = readFileSync(agents, "utf8");
    const a = text.indexOf(AGENTS_START);
    const b = text.indexOf(AGENTS_END);
    if (a >= 0 && b > a) {
      const next = `${text.slice(0, a)}${agentsBlock(notes)}${text.slice(b + AGENTS_END.length)}`;
      if (next !== text) writeFileSync(agents, next);
    }
  }
  return path;
}

export interface Reanchored {
  slug: string;
  from: string;
  to: string;
  how: "same body" | "same name";
}

/**
 * Follow symbols that moved or were renamed. A symbol anchor that no longer resolves is moved to the
 * one symbol with the same body hash, else to the one symbol with the same name in another file.
 * Two or more candidates is ambiguous: reported, never guessed.
 */
export function reanchorNotes(root: string, graph: Graph, opts: { dryRun?: boolean; slug?: string } = {}): { moved: Reanchored[]; ambiguous: string[] } {
  const moved: Reanchored[] = [];
  const ambiguous: string[] = [];
  for (const note of readNotes(root)) {
    if (opts.slug && note.slug !== opts.slug) continue;
    let changed = false;
    const anchors = note.anchors.map((a) => {
      if (!a.qualname || symbolAt(graph, a.path, a.qualname)) return a;
      const byBody = a.hash
        ? graph.stmt<{ path: string; qualname: string; body_hash: string }, [string]>("SELECT f.path, s.qualname, s.body_hash FROM symbols s JOIN files f ON f.id = s.file_id WHERE s.body_hash LIKE ? AND s.kind NOT IN ('module','section','key')").all(`${a.hash}%`)
        : [];
      const short = a.qualname.split(".").pop()!;
      const byName = graph.stmt<{ path: string; qualname: string; body_hash: string }, [string, string]>("SELECT f.path, s.qualname, s.body_hash FROM symbols s JOIN files f ON f.id = s.file_id WHERE s.qualname = ? OR s.name = ?").all(a.qualname, short);
      const pick = byBody.length === 1 ? { row: byBody[0]!, how: "same body" as const } : byBody.length === 0 && byName.length === 1 ? { row: byName[0]!, how: "same name" as const } : null;
      if (!pick) {
        if (byBody.length > 1 || byName.length > 1) ambiguous.push(`${note.slug}: ${formatAnchor(a)} matches ${byBody.length > 1 ? byBody.length : byName.length} symbols`);
        return a;
      }
      changed = true;
      const next = { path: pick.row.path, qualname: pick.row.qualname, hash: pick.row.body_hash.slice(0, HASH_LEN) };
      moved.push({ slug: note.slug, from: formatAnchor(a), to: formatAnchor(next), how: pick.how });
      return next;
    });
    if (changed && !opts.dryRun) {
      writeFileSync(join(root, note.file), serializeNote({ ...note, anchors }));
    }
  }
  if (moved.length && !opts.dryRun) writeNotesIndex(root);
  return { moved, ambiguous };
}

/** Replace a note: the new one names the old in `supersedes`, and the old one is retired, not deleted. */
export function supersedeNote(root: string, graph: Graph | null, slug: string, input: Omit<NewNote, "supersedes">): { note: Note; retired: Note } {
  const old = findNote(readNotes(root), slug);
  if (!old) throw new Error(`no note ${slug} in ${NOTES_DIR}`);
  const { note } = writeNote(root, graph, { ...input, supersedes: old.slug });
  const retired = updateNote(root, graph, old.slug, { status: "retired" });
  return { note, retired };
}
