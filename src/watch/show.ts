import type { Graph } from "../db/graph.ts";
import { lookupSymbol } from "../index/handles.ts";
import { childrenOf, loadFileSyms, loadSymsById, renderSymbol, Sources, type Level } from "../render/symbols.ts";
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
}

export interface ShowOptions {
  level?: Level;
  lines?: boolean;
  /** Dedupe full sources (level 3) against this session's ledger, and record what is sent. */
  ledger?: SessionLedger;
  /** Bypass the ledger for this call. */
  fresh?: boolean;
}

export interface ShowResult {
  blocks: ShownSymbol[];
  /** One message per reference that matched nothing or several symbols. */
  errors: string[];
}

/** Symbols by handle, `path#name` or unique name at one fidelity level; the shared core of `cairn show` and the MCP `show` tool. */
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
    const kids = level === 2 ? childrenOf(loadFileSyms(graph, sym.fileId)) : new Map();
    let text = renderSymbol(sym, level, sources, kids, { location: "path", lines: opts.lines });
    let state: LedgerState["state"] | undefined;
    if (ledger) {
      const d = dedupeBody(ledger, sym, text, opts.fresh);
      text = d.text;
      state = d.state;
      if (d.state === "unchanged") {
        savedBytes += d.savedBytes;
        references++;
      } else sent.push({ handle: sym.handle, bodyHash: sym.bodyHash });
    }
    blocks.push({ handle: sym.handle, kind: sym.kind, path: sym.path, startLine: sym.startLine, endLine: sym.endLine, level, tokens: estimateTokens(text), text, ...(state ? { ledger: state } : {}) });
  }
  if (ledger) {
    ledger.record(sent, graph.epoch());
    ledger.addSavings(savedBytes, references);
  }
  return { blocks, errors };
}
