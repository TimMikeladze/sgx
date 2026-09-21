import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Graph } from "../db/graph.ts";
import { languageMeta, type OutlineStyle } from "../parse/language-meta.ts";
import { kindLabel, l1Signature } from "./find.ts";
import { estimateTokens, fmtTokens, plural } from "./tokens.ts";

/** Fidelity ladder (docs/spec.md "What is new here" 1): name+location, signature, outline, full source. */
export type Level = 0 | 1 | 2 | 3;

export interface Note {
  text: string;
  /** The symbol's body changed after the note was written. */
  stale: boolean;
}

export interface Sym {
  id: number;
  handle: string;
  name: string;
  qualname: string;
  kind: string;
  path: string;
  lang: string;
  fileId: number;
  isTest: boolean;
  startLine: number;
  endLine: number;
  startByte: number;
  endByte: number;
  signature: string;
  doc: string;
  exported: boolean;
  parentId: number | null;
  bodyHash: string;
  notes: Note[];
}

interface SymRow {
  id: number;
  handle: string;
  name: string;
  qualname: string;
  kind: string;
  path: string;
  lang: string;
  file_id: number;
  is_test: number;
  start_line: number;
  end_line: number;
  start_byte: number;
  end_byte: number;
  signature: string;
  doc: string;
  exported: number;
  parent_id: number | null;
  body_hash: string;
}

const SYM_COLS = `s.id, s.handle, s.name, s.qualname, s.kind, f.path, f.lang, s.file_id, f.is_test, s.start_line, s.end_line,
  s.start_byte, s.end_byte, s.signature, s.doc, s.exported, s.parent_id, s.body_hash`;

function toSym(r: SymRow): Sym {
  return {
    id: r.id,
    handle: r.handle,
    name: r.name,
    qualname: r.qualname,
    kind: r.kind,
    path: r.path,
    lang: r.lang,
    fileId: r.file_id,
    isTest: r.is_test === 1,
    startLine: r.start_line,
    endLine: r.end_line,
    startByte: r.start_byte,
    endByte: r.end_byte,
    signature: r.signature,
    doc: r.doc,
    exported: r.exported === 1,
    parentId: r.parent_id,
    bodyHash: r.body_hash,
    notes: [],
  };
}

function attachNotes(graph: Graph, syms: Sym[]): void {
  if (syms.length === 0) return;
  const rows = graph
    .stmt<{ handle: string; text: string; body_hash_at: string }, [string]>(
      "SELECT handle, text, body_hash_at FROM notes WHERE handle IN (SELECT value FROM json_each(?)) ORDER BY id",
    )
    .all(JSON.stringify(syms.map((s) => s.handle)));
  if (rows.length === 0) return;
  const byHandle = new Map<string, Sym>(syms.map((s) => [s.handle, s]));
  for (const r of rows) {
    const s = byHandle.get(r.handle);
    if (s) s.notes.push({ text: r.text, stale: r.body_hash_at !== "" && r.body_hash_at !== s.bodyHash });
  }
}

/** Symbols of one file in source order, module symbol included, notes attached. */
export function loadFileSyms(graph: Graph, fileId: number): Sym[] {
  const syms = graph
    .stmt<SymRow, [number]>(`SELECT ${SYM_COLS} FROM symbols s JOIN files f ON f.id = s.file_id WHERE s.file_id = ? ORDER BY s.start_byte, s.id`)
    .all(fileId)
    .map(toSym);
  attachNotes(graph, syms);
  return syms;
}

/** Symbols by row id (one query), returned in the order of `ids`; unknown ids are skipped. */
export function loadSymsById(graph: Graph, ids: number[]): Sym[] {
  if (ids.length === 0) return [];
  const rows = graph
    .stmt<SymRow, [string]>(`SELECT ${SYM_COLS} FROM symbols s JOIN files f ON f.id = s.file_id WHERE s.id IN (SELECT value FROM json_each(?))`)
    .all(JSON.stringify(ids));
  const byId = new Map(rows.map((r) => [r.id, toSym(r)]));
  const syms = ids.flatMap((id) => byId.get(id) ?? []);
  attachNotes(graph, syms);
  return syms;
}

/** File contents read once per render, addressed by repo-relative path. */
export class Sources {
  private cache = new Map<string, { text: string; buf: Buffer; lines: string[] } | null>();
  constructor(private root: string) {}

  get(path: string) {
    let s = this.cache.get(path);
    if (s === undefined) {
      try {
        const buf = readFileSync(join(this.root, path));
        const text = buf.toString("utf8");
        s = { text, buf, lines: text.split("\n") };
      } catch {
        s = null;
      }
      this.cache.set(path, s);
    }
    return s;
  }
}

const CONTAINERS = new Set(["class", "struct", "interface", "enum", "namespace", "section", "key", "element", "selector", "table"]);
const CALLABLES = new Set(["function", "method"]);
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();

/**
 * The declaration as written up to its body: modifiers from the source (`export async function `)
 * followed by the stored signature. Arrow functions bound to consts print as `export const f = (x) =>`.
 */
export function declHeader(s: Sym, sources: Sources): string {
  const sig = oneLine(s.signature || s.name);
  const style = languageMeta(s.lang)?.outlineStyle;
  if (style === "sections" || style === "data") return sig;
  const src = sources.get(s.path);
  if (!src) return sig;
  const text = src.buf.subarray(s.startByte, Math.min(s.endByte, s.startByte + 600)).toString("utf8");
  const first = sig.match(/^[\w$]+/)?.[0] ?? s.name;
  const m = new RegExp(`(?<![\\w$])${escapeRe(first)}(?![\\w$])`).exec(text);
  if (!m) return sig;
  const modifiers = oneLine(text.slice(0, m.index).replace(/@[\w.]+(\([^)]*\))?/g, ""));
  const pre = modifiers ? `${modifiers} ` : "";
  if (s.kind === "function" && /\b(const|let|var) $/.test(pre)) {
    const isAsync = /^\s*=\s*async\b/.test(text.slice(m.index + first.length));
    return `${pre}${first} = ${isAsync ? "async " : ""}${sig.slice(first.length).trim()} =>`;
  }
  return `${pre}${sig}`;
}

const elision = (s: Sym, style: OutlineStyle): string => {
  const n = s.endLine - s.startLine + 1;
  return style === "indent" ? `: … ${plural(n, "line")}` : ` { … ${plural(n, "line")} }`;
};

/** First paragraph of a doc comment on one line, capped. */
export function docLine(doc: string): string {
  const para = doc.trim().split(/\n\s*\n/)[0] ?? "";
  const one = oneLine(para);
  return one.length > 160 ? `${one.slice(0, 159)}…` : one;
}

export const noteLines = (s: Sym, pad: string): string[] => s.notes.map((n) => `${pad}note${n.stale ? " ~stale" : ""}: ${oneLine(n.text)}`);

export interface EntryOptions {
  /** Add a `doc:` line under each entry (L2 of a single symbol); file outlines omit docs. */
  docs: boolean;
}

/**
 * One outline entry (spec §4): `@handle declaration { … N lines }`, containers open with their
 * members indented below and close with `}` (Python classes just indent).
 */
export function outlineEntry(s: Sym, kids: Map<number, Sym[]>, sources: Sources, indent: number, opts: EntryOptions, out: string[]): void {
  const pad = "  ".repeat(indent);
  const style = languageMeta(s.lang)?.outlineStyle ?? "braces";
  const head = `${pad}${s.handle} ${declHeader(s, sources)}`;
  const members = CONTAINERS.has(s.kind) ? kids.get(s.id) ?? [] : [];
  const extra = (): string[] => [...(opts.docs && s.doc ? [`${pad}  doc: ${docLine(s.doc)}`] : []), ...noteLines(s, `${pad}  `)];
  if (style === "sections" || style === "data") {
    out.push(head, ...extra());
    for (const m of members) outlineEntry(m, kids, sources, indent + 1, opts, out);
  } else if (members.length > 0) {
    out.push(style === "indent" ? `${head}:` : `${head} {`, ...extra());
    for (const m of members) outlineEntry(m, kids, sources, indent + 1, opts, out);
    if (style !== "indent") out.push(`${pad}}`);
  } else {
    out.push(CALLABLES.has(s.kind) || CONTAINERS.has(s.kind) ? `${head}${elision(s, style)}` : head, ...extra());
  }
}

/** Children by parent id, in source order (the input order). */
export function childrenOf(syms: Sym[]): Map<number, Sym[]> {
  const kids = new Map<number, Sym[]>();
  for (const s of syms) {
    if (s.parentId === null) continue;
    const list = kids.get(s.parentId);
    if (list) list.push(s);
    else kids.set(s.parentId, [s]);
  }
  return kids;
}

/** Top-level declarations of a file's symbols: everything whose parent is the module symbol (or none). */
export function topLevel(syms: Sym[]): Sym[] {
  const module = new Set(syms.filter((s) => s.kind === "module").map((s) => s.id));
  return syms.filter((s) => s.kind !== "module" && (s.parentId === null || module.has(s.parentId)));
}

export type Location = "path" | "file";

export interface RenderOptions {
  /** `path`: `src/a.ts:12` (standalone); `file`: `:12` under a file heading. */
  location: Location;
  /** Prefix L3 source lines with their line numbers. */
  lines?: boolean;
}

const at = (s: Sym, opts: RenderOptions, range = false): string => {
  const line = range && s.endLine > s.startLine ? `${s.startLine}-${s.endLine}` : String(s.startLine);
  return opts.location === "path" ? `${s.path}:${line}` : `:${line}`;
};

const KEYWORD_SIGNATURE = /^(class|interface|type|enum|const|let|var|struct|namespace)\b/;

/**
 * `kind signature` of an L1 line. Signatures that already start with their keyword (`class A`,
 * `type T = …`) are not prefixed with the kind a second time.
 */
export function l1Text(kind: string, qualname: string, signature: string, name: string): string {
  const sig = l1Signature(kind, qualname, signature, name);
  return KEYWORD_SIGNATURE.test(sig) ? sig : `${kindLabel(kind)} ${sig}`;
}

/** L0 `@h kind qualname  loc` and L1 `@h kind signature  loc`, notes below. */
function renderShort(s: Sym, level: 0 | 1, opts: RenderOptions): string {
  const text = level === 0 ? `${kindLabel(s.kind)} ${s.qualname || s.name}` : l1Text(s.kind, s.qualname, s.signature, s.name);
  const lines = [`${s.handle} ${text}  ${at(s, opts)}`];
  if (level === 1) lines.push(...noteLines(s, "  "));
  return lines.join("\n");
}

/** Start line of the doc comment directly above a symbol, or its own start when it has none. */
export function docStart(s: Sym, lines: string[]): number {
  if (!s.doc || s.lang === "python") return s.startLine;
  let n = s.startLine;
  while (n > 1) {
    const t = (lines[n - 2] ?? "").trim();
    if (t.startsWith("//") || t.startsWith("/*") || t.startsWith("*") || t.startsWith("#")) n--;
    else break;
  }
  return n;
}

function renderSource(s: Sym, sources: Sources, opts: RenderOptions): string {
  const src = sources.get(s.path);
  const head = (a: number, b: number) => `${s.handle} ${kindLabel(s.kind)} ${s.qualname || s.name}  ${opts.location === "path" ? s.path : ""}:${a === b ? a : `${a}-${b}`}`;
  if (!src) return `${head(s.startLine, s.endLine)}\n(source unavailable)`;
  const from = docStart(s, src.lines);
  const body = src.lines.slice(from - 1, s.endLine);
  const width = String(s.endLine).length;
  const shown = opts.lines ? body.map((l, i) => `${String(from + i).padStart(width)}| ${l}`) : body;
  return [head(from, s.endLine), ...shown, ...noteLines(s, "")].join("\n");
}

/**
 * One symbol at one fidelity level. L0/L1 are single lines, L2 the outline entry (signature, doc, member
 * outline with bodies elided), L3 the source as written (with its doc comment). Notes ride along from L1 up.
 */
export function renderSymbol(s: Sym, level: Level, sources: Sources, kids: Map<number, Sym[]>, opts: RenderOptions): string {
  if (level < 2) return renderShort(s, level as 0 | 1, opts);
  if (level === 3) return renderSource(s, sources, opts);
  const out: string[] = [];
  outlineEntry(s, kids, sources, 0, { docs: true }, out);
  return (opts.location === "path" ? [`${s.handle} ${kindLabel(s.kind)} ${s.qualname || s.name}  ${at(s, opts, true)}`, ...out.map((l) => `  ${l}`)] : out).join("\n");
}

/** Outline text of one file: header line, then the entries (spec §4). */
export interface FileOutline {
  path: string;
  lines: number;
  outlineTokens: number;
  fullTokens: number;
  text: string;
}

export function renderFileOutline(graph: Graph, file: { id: number; path: string; loc: number; size: number }, sources: Sources): FileOutline {
  const syms = loadFileSyms(graph, file.id);
  const kids = childrenOf(syms);
  const body: string[] = [];
  for (const s of topLevel(syms)) outlineEntry(s, kids, sources, 0, { docs: false }, body);
  const bodyText = body.join("\n");
  const outlineTokens = estimateTokens(bodyText);
  const full = sources.get(file.path);
  const fullTokens = full ? estimateTokens(full.text) : Math.ceil(file.size / 4);
  const header = `${file.path} · ${plural(file.loc, "line")} · outline ~${fmtTokens(outlineTokens)} tok (full ~${fmtTokens(fullTokens)})`;
  return { path: file.path, lines: file.loc, outlineTokens, fullTokens, text: body.length ? `${header}\n${bodyText}` : header };
}
