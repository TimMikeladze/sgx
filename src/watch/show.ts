import type { Graph } from "../db/graph.ts";
import { lookupSymbol } from "../index/handles.ts";
import { kindLabel } from "../render/find.ts";
import { childrenOf, docStart, loadFileSyms, loadSymsById, renderSymbol, Sources, type Level, type Sym } from "../render/symbols.ts";
import { estimateTokens } from "../render/tokens.ts";
import { dedupeBody, type LedgerState, type SessionLedger } from "./ledger.ts";

export interface ShownSymbol {
  handle: string;
  kind: string;
  path: string;
  startLine: number;
  endLine: number;
  level: number;
  /** Estimated tokens of `text`. */
  tokens: number;
  text: string;
  /** With a ledger and level 3: whether the body was new, unchanged (sent as a reference) or changed. */
  ledger?: LedgerState["state"];
  /** Only part of the body was sent: trimmed, a range, or the lines around a match. */
  partial?: boolean;
}

export interface ShowOptions {
  level?: Level;
  lines?: boolean;
  /** Dedupe full sources (level 3) against this session's ledger, and record what is sent. */
  ledger?: SessionLedger;
  /** Bypass the ledger for this call. */
  fresh?: boolean;
  /** Level 3: the whole body however long, instead of a trimmed one over {@link SHOW_MAX_LINES}. */
  full?: boolean;
  /** Level 3: only these file lines of the symbol (inclusive). */
  range?: [number, number];
  /** Level 3: only the lines near those that contain this text. */
  around?: string;
}

/**
 * A body over this many lines comes back trimmed unless `full` is asked (docs/token-budget.md P1):
 * nested symbols fold to one line each, then the middle is cut. Agents mostly want one part of a
 * long body, and a line range is cheap to ask for next.
 */
export const SHOW_MAX_LINES = 120;
/** Lines kept either side of an `around` match. */
export const AROUND_LINES = 8;
const AROUND_MAX_MATCHES = 5;

/** Parse `40-80` (or `40`) into an inclusive range; null when it is not one. */
export function parseRange(text: string): [number, number] | null {
  const m = /^\s*(\d+)\s*(?:[-:,]\s*(\d+))?\s*$/.exec(text);
  if (!m) return null;
  const a = Number(m[1]);
  const b = m[2] === undefined ? a : Number(m[2]);
  return a >= 1 && b >= a ? [a, b] : null;
}

/**
 * Part of a symbol's source, numbered, or null when the whole body should be sent. Every cut is
 * marked with what was left out and how to ask for it, so a trimmed view never dead-ends.
 */
function sliceSource(s: Sym, sources: Sources, kids: Sym[], opts: ShowOptions): string | null {
  const src = sources.get(s.path);
  if (!src) return null;
  const from = docStart(s, src.lines);
  const to = s.endLine;
  const total = to - from + 1;
  const width = String(to).length;
  const line = (n: number) => `${String(n).padStart(width)}| ${src.lines[n - 1] ?? ""}`;
  const notes: string[] = [];
  // Each entry is a line number to print, or a marker to print as is.
  let keep: (number | string)[] = [];

  if (opts.range) {
    const a = Math.max(from, opts.range[0]);
    const b = Math.min(to, opts.range[1]);
    if (a > b) return `${s.handle} ${kindLabel(s.kind)} ${s.qualname || s.name}  ${s.path}:${from}-${to}\nrange ${opts.range[0]}-${opts.range[1]} is outside this symbol (lines ${from}-${to})`;
    for (let n = a; n <= b; n++) keep.push(n);
  } else if (opts.around) {
    const needle = opts.around;
    const fold = needle === needle.toLowerCase();
    const hits: number[] = [];
    for (let n = from; n <= to && hits.length < AROUND_MAX_MATCHES; n++) {
      const text = src.lines[n - 1] ?? "";
      if ((fold ? text.toLowerCase() : text).includes(needle)) hits.push(n);
    }
    if (hits.length === 0) notes.push(`no line matches "${needle}"`);
    const set = new Set<number>();
    for (const h of hits) for (let n = Math.max(from, h - AROUND_LINES); n <= Math.min(to, h + AROUND_LINES); n++) set.add(n);
    keep = [...set].sort((x, y) => x - y);
  }

  if (keep.length === 0) {
    if (total <= SHOW_MAX_LINES && notes.length === 0) return null;
    // Fold nested symbols to one line each: a class's methods, a section's subsections.
    const folded = new Map<number, Sym>();
    for (const k of kids) if (k.endLine - k.startLine + 1 > 3) folded.set(docStart(k, src.lines), k);
    for (let n = from; n <= to; n++) {
      const k = folded.get(n);
      if (k) {
        keep.push(`${" ".repeat(width)}  ⋯ ${k.handle} ${kindLabel(k.kind)} ${k.qualname || k.name}  :${n}-${k.endLine} (${k.endLine - n + 1} lines)`);
        n = k.endLine;
      } else keep.push(n);
    }
    if (keep.length > SHOW_MAX_LINES) {
      const head = Math.floor((SHOW_MAX_LINES * 2) / 3);
      const tail = Math.floor(SHOW_MAX_LINES / 6);
      const cut = keep.slice(head, keep.length - tail);
      const nums = cut.filter((x): x is number => typeof x === "number");
      const first = nums[0] ?? from;
      const last = nums.at(-1) ?? to;
      keep = [...keep.slice(0, head), `${" ".repeat(width)}  ⋯ lines ${first}-${last} cut: range=${first}-${last}`, ...keep.slice(keep.length - tail)];
    }
  }

  const out: string[] = [];
  let prev = 0;
  for (const k of keep) {
    if (typeof k === "number") {
      if (prev && k > prev + 1) out.push(`${" ".repeat(width)}  ⋯`);
      out.push(line(k));
      prev = k;
    } else {
      out.push(k);
      prev = 0;
    }
  }
  const shown = keep.filter((k) => typeof k === "number").length;
  const head = `${s.handle} ${kindLabel(s.kind)} ${s.qualname || s.name}  ${s.path}:${from}-${to} · ${shown} of ${total} lines, full=true for all${notes.length ? ` · ${notes.join(" · ")}` : ""}`;
  return [head, ...out].join("\n");
}

export interface ShowResult {
  blocks: ShownSymbol[];
  /** One message per reference that matched nothing or several symbols. */
  errors: string[];
}

/** Symbols by handle, `path#name` or unique name at one fidelity level; the shared core of `sgx show` and the MCP `show` tool. */
export function showSymbols(graph: Graph, refs: string[], opts: ShowOptions = {}): ShowResult {
  const level = opts.level ?? 3;
  const sources = new Sources(graph.root);
  const ledger = level === 3 ? opts.ledger : undefined;
  const blocks: ShownSymbol[] = [];
  const errors: string[] = [];
  const sent: { handle: string; bodyHash: string }[] = [];
  let savedBytes = 0;
  let references = 0;
  for (const ref of refs) {
    const found = lookupSymbol(graph, ref);
    if ("none" in found) {
      errors.push(`no symbol matches '${ref}'`);
      continue;
    }
    if ("candidates" in found) {
      errors.push(`'${ref}' is ambiguous; use a handle:\n${found.candidates.map((c) => `  ${c.handle} ${c.path}:${c.start_line}`).join("\n")}`);
      continue;
    }
    const [sym] = loadSymsById(graph, [found.symbol.id]);
    if (!sym) continue;
    const fileSyms = level >= 2 ? loadFileSyms(graph, sym.fileId) : [];
    const kids = level === 2 ? childrenOf(fileSyms) : new Map();
    let text = renderSymbol(sym, level, sources, kids, { location: "path", lines: opts.lines });
    const part = level === 3 && !opts.full ? sliceSource(sym, sources, childrenOf(fileSyms).get(sym.id) ?? [], opts) : null;
    let state: LedgerState["state"] | undefined;
    if (ledger) {
      const d = dedupeBody(ledger, sym, text, opts.fresh);
      state = d.state;
      if (d.state === "unchanged") {
        text = d.text;
        savedBytes += d.savedBytes;
        references++;
      } else if (part !== null) {
        // Not recorded: the agent holds part of the body, so a later full `show` must still send it.
        text = part;
      } else {
        text = d.text;
        sent.push({ handle: sym.handle, bodyHash: sym.bodyHash });
      }
    } else if (part !== null) text = part;
    blocks.push({ handle: sym.handle, kind: sym.kind, path: sym.path, startLine: sym.startLine, endLine: sym.endLine, level, tokens: estimateTokens(text), text, ...(state ? { ledger: state } : {}), ...(part !== null && text === part ? { partial: true } : {}) });
  }
  if (ledger) {
    ledger.record(sent, graph.epoch());
    ledger.addSavings(savedBytes, references);
  }
  return { blocks, errors };
}
