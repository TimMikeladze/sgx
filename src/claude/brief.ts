/**
 * Push, not pull (docs/superpowers/plans/2026-09-21-agent-harness.md §4). The graph knows who calls
 * a symbol, which tests cover it and what changes with it, and an agent never asks: 5,700 real calls
 * held twelve `impact`s. So the hook hands that over, unasked, at the two moments it matters —
 * right before an edit (the pre-edit brief) and right after a read (the prefetch: what the graph
 * predicts is read next). Both are short, both are given once per session per subject, and both
 * are logged so `improve` can measure whether they were used.
 */
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import type { Graph } from "../db/graph.ts";
import { impact } from "../analysis/impact.ts";
import type { SymLite } from "../analysis/diff.ts";
import { loadFileSyms, type Sym } from "../render/symbols.ts";
import { loadState, saveState, type AutoState } from "./adaptive.ts";
import { renderSignatureReport, signatureReport } from "./signature.ts";

/** Callers named in a brief; the rest are counted. */
const CALLERS = 5;
const PARTNERS = 3;
/** Files a prefetch names, and symbols listed for each. */
const PREFETCH_FILES = 2;
const PREFETCH_SYMBOLS = 8;

export interface BriefState extends AutoState {
  /** `handle:bodyHash` of every symbol briefed this session. */
  briefed?: string[];
  /** Files the prefetch named, and how many were later read: the health metric of §4.2. */
  prefetched?: string[];
  prefetchHits?: number;
  /** Files this session has read, for the prefetch to skip. */
  read?: string[];
}

const lite = (s: Sym): SymLite => ({ id: s.id, handle: s.handle, name: s.name, qualname: s.qualname, kind: s.kind, path: s.path, fileId: s.fileId, startLine: s.startLine, endLine: s.endLine, parentId: s.parentId, isTest: s.isTest, signature: s.signature, sigHash: "", exported: s.exported });

/** A path from a hook, relative to the root, or null when it is outside the repository. */
export function relPath(root: string, raw: unknown): string | null {
  if (typeof raw !== "string" || raw === "") return null;
  // `/var/…` and `/private/var/…` are the same file on macOS; compare real paths so a symlinked root is not "outside".
  const real = (p: string): string => {
    try {
      return realpathSync(p);
    } catch {
      return p;
    }
  };
  const rel = relative(real(root), real(isAbsolute(raw) ? raw : resolve(root, raw))).replaceAll("\\", "/");
  return rel === "" || rel === ".." || rel.startsWith("../") ? null : rel;
}

function fileSyms(graph: Graph, rel: string): { fileId: number; syms: Sym[]; top: Sym[]; all: Sym[] } | null {
  const file = graph.stmt<{ id: number; is_test: number }, [string]>("SELECT id, is_test FROM files WHERE path = ?").get(rel);
  if (!file) return null;
  const all = loadFileSyms(graph, file.id);
  const syms = all.filter((s) => s.kind !== "module");
  // Top level: no parent, or a parent that is the file's module node rather than one of these.
  const ids = new Set(syms.map((s) => s.id));
  return { fileId: file.id, syms, top: syms.filter((s) => s.parentId === null || !ids.has(s.parentId)), all };
}

/** Files that import from this one, most edges first: what a move or a rename of its exports must visit. */
function importers(graph: Graph, all: Sym[], fileId: number, limit = 6): { path: string; n: number }[] {
  return graph
    .stmt<{ path: string; n: number }, [string, number, number]>(
      `SELECT f.path, count(*) AS n FROM edges e JOIN symbols s ON s.id = e.src JOIN files f ON f.id = s.file_id
       WHERE e.kind = 'imports' AND e.dst IN (SELECT value FROM json_each(?)) AND f.id != ? GROUP BY f.id ORDER BY n DESC, f.path LIMIT ?`,
    )
    .all(JSON.stringify(all.map((s) => s.id)), fileId, limit);
}

/** The innermost symbol whose body contains `needle` in the file's current text; the file's own top-level symbols when nothing does. */
function targetsOf(root: string, rel: string, syms: Sym[], needle: string | undefined): Sym[] {
  if (needle) {
    const abs = resolve(root, rel);
    if (existsSync(abs)) {
      const text = readFileSync(abs);
      const at = text.indexOf(needle);
      if (at >= 0) {
        const inside = syms.filter((s) => s.startByte <= at && at < s.endByte).sort((a, b) => b.startByte - a.startByte || a.endByte - b.endByte);
        if (inside.length > 0) return [inside[0]!];
      }
    }
  }
  const ids = new Set(syms.map((s) => s.id));
  return syms.filter((s) => s.parentId === null || !ids.has(s.parentId)).slice(0, 3);
}

/**
 * What an agent about to edit a symbol should know and did not ask: callers with confidence, the
 * tests that cover it, the files that change with it. One line each, empty when nothing is known,
 * and never twice for the same body in one session.
 */
export function preEditBrief(root: string, graph: Graph, input: { session?: string; path: unknown; oldString?: unknown; newString?: unknown; edits?: unknown }): string {
  const rel = relPath(root, input.path);
  if (!rel) return "";
  const found = fileSyms(graph, rel);
  if (!found || found.syms.length === 0) return "";
  const needle = typeof input.oldString === "string" ? input.oldString : Array.isArray(input.edits) && typeof (input.edits[0] as { old_string?: unknown })?.old_string === "string" ? ((input.edits[0] as { old_string: string }).old_string) : undefined;
  const targets = targetsOf(root, rel, found.syms, needle);
  if (targets.length === 0) return "";

  // A change to what callers must pass is checked on every edit, briefed or not: the callers that
  // no longer fit are the one thing the agent cannot see from the file in front of it.
  const signature = signatureLines(root, graph, rel, targets, needle, input);

  const state = input.session ? (loadState(root, input.session) as BriefState) : null;
  const keys = targets.map((t) => `${t.handle}:${t.bodyHash}`);
  if (state?.briefed && keys.every((k) => state.briefed!.includes(k))) return signature.join("\n");

  const r = impact(graph, targets.map(lite), 1);
  const direct = r.callers.filter((c) => c.kind !== "module" && c.depth === 1);
  const lines: string[] = [];
  const named = targets.map((t) => `${t.qualname || t.name} (${t.path}:${t.startLine})`).join(", ");
  lines.push(`sgx: before editing ${named}`);
  if (direct.length > 0) {
    const shown = direct.slice(0, CALLERS).map((c) => `${c.qualname} ${c.path}:${c.line}${c.confidence < 1 ? ` ~${c.confidence.toFixed(2)}` : ""}`);
    lines.push(`callers (${direct.length}): ${shown.join(" · ")}${direct.length > CALLERS ? " · …" : ""}`);
  } else lines.push("callers: none in the graph");
  if (r.tests.length > 0) lines.push(`tests: ${r.tests.slice(0, 5).join(" ")}`);
  else lines.push("tests: none reach this");
  if (r.cochange.length > 0) lines.push(`changes with: ${r.cochange.slice(0, PARTNERS).map((c) => `${c.path} (${c.support})`).join(" · ")}`);
  // Callers are the symbol's; a move or a rename of what the file exports needs the file's importers,
  // which the shop-mcp refactor task showed the agent grepping for four times with the callers in hand.
  const exported = targets.some((t) => t.exported);
  const imp = exported ? importers(graph, found.all, found.fileId) : [];
  if (imp.length > 0) lines.push(`imported by: ${imp.map((i) => i.path).join(" ")}`);

  if (state && input.session) {
    state.briefed = [...(state.briefed ?? []), ...keys].slice(-200);
    saveState(root, input.session, state);
  }
  return [...lines, ...signature].join("\n");
}

/**
 * The verified-edit lines: apply the edit to the symbol's source in memory and compare what the
 * declaration requires before and after. Only an Edit (old and new text) can be checked; a Write
 * replaces the whole file and is the type-checker's job.
 */
function signatureLines(root: string, graph: Graph, rel: string, targets: Sym[], needle: string | undefined, input: { newString?: unknown; edits?: unknown }): string[] {
  const replacement = typeof input.newString === "string" ? input.newString : Array.isArray(input.edits) && typeof (input.edits[0] as { new_string?: unknown })?.new_string === "string" ? ((input.edits[0] as { new_string: string }).new_string) : undefined;
  if (needle === undefined || replacement === undefined || targets.length !== 1) return [];
  const abs = resolve(root, rel);
  if (!existsSync(abs)) return [];
  const text = readFileSync(abs, "utf8");
  const sym = targets[0]!;
  const before = text.slice(sym.startByte, sym.endByte);
  if (!before.includes(needle)) return [];
  const after = before.replace(needle, replacement);
  const report = signatureReport(root, graph, sym, before, after);
  return report ? renderSignatureReport(report) : [];
}

/**
 * After a read: the files the graph says come next — where this file's symbols are called from,
 * and the tests that cover them — each with its symbol names, so the next read is often not
 * needed. Named files are recorded; a later read of one is a hit.
 */
export function readPrefetch(root: string, graph: Graph, input: { session?: string; path: unknown }): string {
  const rel = relPath(root, input.path);
  if (!rel) return "";
  const state = input.session ? (loadState(root, input.session) as BriefState) : null;
  if (state && input.session) {
    if (state.prefetched?.includes(rel)) state.prefetchHits = (state.prefetchHits ?? 0) + 1;
    state.read = [...new Set([...(state.read ?? []), rel])].slice(-500);
  }
  const found = fileSyms(graph, rel);
  if (!found || found.syms.length === 0) {
    if (state && input.session) saveState(root, input.session, state);
    return "";
  }
  const ids = found.syms.map((s) => s.id);
  // Files that call into this one, by how many edges reach it, strongest first.
  const callers = graph
    .stmt<{ path: string; id: number; n: number }, [string, number]>(
      `SELECT f.path, f.id, count(*) AS n FROM edges e JOIN symbols s ON s.id = e.src JOIN files f ON f.id = s.file_id
       WHERE e.dst IN (SELECT value FROM json_each(?)) AND e.kind IN ('calls', 'imports') AND f.id != ? AND f.is_test = 0
       GROUP BY f.id ORDER BY n DESC, f.path LIMIT 6`,
    )
    .all(JSON.stringify(ids), found.fileId);
  // Covering tests, the closest first: `tests` edges are three-hop reachability, so a distant
  // suite reaches almost everything; the file's own test reaches it most often and shares its name.
  const stem = rel.replace(/^.*\//, "").replace(/\.[^.]+$/, "");
  const tests = graph
    .stmt<{ path: string; n: number }, [string]>(
      `SELECT f.path, count(*) AS n FROM edges e JOIN symbols s ON s.id = e.src JOIN files f ON f.id = s.file_id
       WHERE e.kind = 'tests' AND e.dst IN (SELECT value FROM json_each(?)) GROUP BY f.id`,
    )
    .all(JSON.stringify(ids))
    .sort((a, b) => Number(b.path.includes(stem)) - Number(a.path.includes(stem)) || b.n - a.n || (a.path < b.path ? -1 : 1))
    .map((t) => t.path);
  const seen = new Set(state?.read ?? []);
  // The closest covering test, then the strongest caller: one of each beats two of one kind.
  const fresh = (paths: string[]) => paths.filter((p, i, all) => p !== rel && !seen.has(p) && all.indexOf(p) === i);
  const t = fresh(tests);
  const c = fresh(callers.map((x) => x.path)).filter((p) => !t.includes(p));
  const pick = [...(t[0] ? [t[0]] : []), ...(c[0] ? [c[0]] : []), ...t.slice(1), ...c.slice(1)].slice(0, PREFETCH_FILES);
  if (pick.length === 0) {
    if (state && input.session) saveState(root, input.session, state);
    return "";
  }
  const lines = [`sgx: ${rel} is used from`];
  for (const path of pick) {
    const other = fileSyms(graph, path);
    const names = (other?.top ?? []).slice(0, PREFETCH_SYMBOLS).map((s) => `${s.qualname || s.name}${s.kind === "function" || s.kind === "method" ? "()" : ""}`);
    const why = tests.includes(path) ? "covers it" : `${callers.find((c) => c.path === path)?.n ?? 0} refs`;
    lines.push(`  ${path} (${why}): ${names.join(", ")}${(other?.top.length ?? 0) > PREFETCH_SYMBOLS ? ", …" : ""}`);
  }
  if (state && input.session) {
    state.prefetched = [...new Set([...(state.prefetched ?? []), ...pick])].slice(-500);
    saveState(root, input.session, state);
  }
  return lines.join("\n");
}
