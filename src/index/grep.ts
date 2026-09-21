/**
 * `search`: text search over the indexed files, answered in handles (docs/token-budget.md P2).
 *
 * `find` matches symbol names; agents also grep for strings that are not names — an error message,
 * a config key, a phrase in a doc. Denying that grep without an equivalent sends them round the
 * guard, so this is the equivalent: every hit is placed in the innermost symbol or Markdown section
 * that holds it, and the output is capped so a common word cannot flood the context.
 */
import type { Graph } from "../db/graph.ts";
import { kindLabel } from "../render/find.ts";
import { docStart, loadFileSyms, Sources, type Sym } from "../render/symbols.ts";
import { plural } from "../render/tokens.ts";
import type { Command } from "../cli.ts";
import { parseFlags, withFreshGraph } from "./cli.ts";
import { intFlag } from "../render/cli.ts";
import { searchReach } from "../workspace/reach.ts";

export const SEARCH_LIMIT = 40;
/** Lines shown per enclosing symbol before the rest are counted. */
export const PER_SYMBOL = 4;

/**
 * When every hit falls in at most this many symbols, those of at most INLINE_LINES come back whole:
 * the agent's next call would have been `show` on them, and each call re-reads the session's
 * context (docs/token-budget.md, phase 8).
 */
export const INLINE_SYMBOLS = 2;
export const INLINE_LINES = 40;
/** A matched line is cut to this many characters. */
const LINE_MAX = 160;
/** Files larger than this are not scanned: generated bundles, fixtures, lockfiles. */
const FILE_MAX = 1_000_000;

export interface SearchOptions {
  /** Repository-relative files or directories to search under; all indexed files when empty. */
  paths?: string[];
  limit?: number;
  /** `true` exact case, `false` any case; unset is smart case (a capital makes it exact). */
  caseSensitive?: boolean;
  /** Whole words only, as `grep -w`. */
  word?: boolean;
  /** Basename globs a file must match, as `grep --include` (`*.ts`); any of them. */
  include?: string[];
}

export interface SearchHit {
  path: string;
  line: number;
  text: string;
  /** The innermost symbol or section holding the line; absent at file level. */
  symbol?: { handle: string; kind: string; name: string; startLine: number; endLine: number };
}

export interface SearchResult {
  query: string;
  hits: SearchHit[];
  /** Every match, including those past the limit. */
  total: number;
  files: number;
  error?: string;
  /** Whole bodies of the hit symbols, by handle, when they are few and short (INLINE_SYMBOLS). */
  bodies?: Record<string, string[]>;
}

/**
 * The matcher for a query. `/re/flags` is a regular expression; anything else is literal text,
 * matched case-insensitively when it has no capital letter (smart case, as rg does).
 */
export function matcher(query: string, opts: Pick<SearchOptions, "caseSensitive" | "word"> = {}): ((line: string) => boolean) | string {
  const re = /^\/(.+)\/([a-z]*)$/.exec(query);
  const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // A whole-word or explicitly case-insensitive literal is a regular expression underneath.
  const source = re ? re[1]! : opts.word || opts.caseSensitive === false ? escape(query) : null;
  if (source !== null) {
    let flags = (re?.[2] ?? "").replace(/[gy]/g, "");
    if (opts.caseSensitive === false && !flags.includes("i")) flags += "i";
    if (opts.caseSensitive === true) flags = flags.replace("i", "");
    try {
      // grep -w: not preceded or followed by a word character (JavaScript's \b fails on `x =`).
      const rx = new RegExp(opts.word ? `(?<![\\w])(?:${source})(?![\\w])` : source, flags);
      return (line) => rx.test(line);
    } catch (e) {
      return `bad regular expression: ${(e as Error).message}`;
    }
  }
  if (query === "") return "search needs some text";
  if (opts.caseSensitive !== true && query === query.toLowerCase()) return (line) => line.toLowerCase().includes(query);
  return (line) => line.includes(query);
}

/**
 * Innermost symbol containing `line` — its doc comment included — skipping the module symbol that
 * spans the whole file.
 */
function enclosing(syms: Sym[], lines: string[], line: number): Sym | undefined {
  let best: Sym | undefined;
  for (const s of syms) {
    if (s.kind === "module" || line < docStart(s, lines) || line > s.endLine) continue;
    if (!best || s.endLine - s.startLine < best.endLine - best.startLine) best = s;
  }
  return best;
}

export function searchText(graph: Graph, query: string, opts: SearchOptions = {}): SearchResult {
  const match = matcher(query, opts);
  if (typeof match === "string") return { query, hits: [], total: 0, files: 0, error: match };
  const limit = opts.limit ?? SEARCH_LIMIT;
  const scopes = (opts.paths ?? []).map((p) => p.replace(/^\.\//, "").replace(/\/$/, "")).filter((p) => p && p !== ".");
  const globs = (opts.include ?? []).map((g) => new Bun.Glob(g));
  const within = (path: string) =>
    (scopes.length === 0 || scopes.some((p) => path === p || path.startsWith(`${p}/`))) &&
    (globs.length === 0 || globs.some((g) => g.match(path.slice(path.lastIndexOf("/") + 1)) || g.match(path)));
  const files = graph.stmt<{ id: number; path: string; size: number }, []>("SELECT id, path, size FROM files WHERE source_id IS NULL ORDER BY path").all();
  const sources = new Sources(graph.root);
  const hits: SearchHit[] = [];
  const hitFiles = new Set<string>();
  let total = 0;
  for (const f of files) {
    if (!within(f.path) || f.size > FILE_MAX) continue;
    const src = sources.get(f.path);
    if (!src) continue;
    let syms: Sym[] | null = null;
    src.lines.forEach((text, i) => {
      if (!match(text)) return;
      total++;
      hitFiles.add(f.path);
      if (hits.length >= limit) return;
      syms ??= loadFileSyms(graph, f.id);
      const s = enclosing(syms, src.lines, i + 1);
      const trimmed = text.trim();
      hits.push({
        path: f.path,
        line: i + 1,
        text: trimmed.length > LINE_MAX ? `${trimmed.slice(0, LINE_MAX - 1)}…` : trimmed,
        ...(s ? { symbol: { handle: s.handle, kind: s.kind, name: s.qualname || s.name, startLine: s.startLine, endLine: s.endLine } } : {}),
      });
    });
  }
  const syms = new Map(hits.map((h) => [h.symbol?.handle ?? "", h]));
  // Few symbols hit: the short ones come back whole (a long one keeps its hit lines).
  if (total === 0 || hits.length < total || syms.size > INLINE_SYMBOLS) return { query, hits, total, files: hitFiles.size };
  const bodies: Record<string, string[]> = {};
  for (const [handle, h] of syms) {
    if (!h.symbol || h.symbol.endLine - h.symbol.startLine + 1 > INLINE_LINES) continue;
    bodies[handle] = sources.get(h.path)?.lines.slice(h.symbol.startLine - 1, h.symbol.endLine) ?? [];
  }
  return { query, hits, total, files: hitFiles.size, ...(Object.keys(bodies).length ? { bodies } : {}) };
}

/** Hits grouped by file, then by enclosing symbol; a symbol's extra lines are counted, not printed. */
export function renderSearch(r: SearchResult): string {
  if (r.error) return `search: ${r.error}`;
  if (r.total === 0) return `search ${JSON.stringify(r.query)} · no matches in the indexed files`;
  const out = [`search ${JSON.stringify(r.query)} · ${plural(r.total, "hit")} in ${plural(r.files, "file")}${r.hits.length < r.total ? ` (first ${r.hits.length}; narrow with paths)` : ""}`];
  const width = String(Math.max(...r.hits.map((h) => h.line))).length;
  let file = "";
  let group = "";
  let shown = 0;
  let extra = 0;
  const flush = () => {
    if (extra > 0) out.push(`      +${extra} more here`);
    extra = 0;
  };
  for (const h of r.hits) {
    if (h.path !== file) {
      flush();
      file = h.path;
      group = "";
      shown = 0;
      out.push("", h.path);
    }
    const key = h.symbol?.handle ?? "";
    if (key !== group) {
      flush();
      group = key;
      shown = 0;
      if (h.symbol) out.push(`  ${h.symbol.handle} ${kindLabel(h.symbol.kind)} ${h.symbol.name}  :${h.symbol.startLine}-${h.symbol.endLine}`);
      const body = r.bodies?.[key];
      if (body && h.symbol) {
        // The whole symbol, hit lines marked: nothing left to `show`.
        const hitLines = new Set(r.hits.filter((x) => x.symbol?.handle === key).map((x) => x.line));
        const w = String(h.symbol.endLine).length;
        body.forEach((text, i) => {
          const n = h.symbol!.startLine + i;
          out.push(`  ${hitLines.has(n) ? ">" : " "} ${String(n).padStart(w)}  ${text}`);
        });
      }
    }
    if (r.bodies?.[key]) continue;
    if (shown >= PER_SYMBOL) {
      extra++;
      continue;
    }
    shown++;
    out.push(`    ${String(h.line).padStart(width)}  ${h.text}`);
  }
  flush();
  return out.join("\n");
}

export const searchCommand: Command = {
  summary: "text search over indexed code and docs, hits placed in their symbol or section",
  owner: "T4",
  run(ctx) {
    const flags = parseFlags(ctx.args, ["--limit", "--include"]);
    const [query, ...paths] = flags.positional;
    if (query === undefined) {
      console.error("sgx search: needs text (or /regex/), then optional paths, e.g. `sgx search 'no symbol matches' src`");
      return 2;
    }
    const limit = intFlag("search", "--limit", flags.values.get("--limit"), SEARCH_LIMIT);
    if (typeof limit === "string") {
      console.error(limit);
      return 2;
    }
    return withFreshGraph(ctx, (graph) => {
      // Paths in registered sibling repositories are searched in their own graphs.
      if (!ctx.json && paths.some((p) => p.startsWith("..") || p.startsWith("/"))) {
        const reach = searchReach(graph, query, { paths, limit }, process.cwd());
        if (reach.error) {
          console.error(`sgx search: ${reach.error}`);
          return 2;
        }
        ctx.out(reach.text);
        return reach.total === 0 ? 1 : 0;
      }
      const r = searchText(graph, query, {
        paths,
        limit,
        // grep's own switches, so a rewritten grep (docs/transparent.md) keeps its meaning.
        ...(flags.bools.has("--ignore-case") ? { caseSensitive: false } : flags.bools.has("--case-sensitive") ? { caseSensitive: true } : {}),
        ...(flags.bools.has("--word") ? { word: true } : {}),
        ...(flags.values.get("--include") ? { include: flags.values.get("--include")!.split(",") } : {}),
      });
      if (r.error) {
        console.error(`sgx search: ${r.error}`);
        return 2;
      }
      ctx.out(ctx.json ? JSON.stringify(r) : renderSearch(r));
      return r.total === 0 ? 1 : 0;
    });
  },
};
