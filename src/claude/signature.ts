/**
 * Verified edits (docs/superpowers/plans/2026-09-21-agent-harness.md §6): an edit that changes what
 * a function requires is compared against every call site the graph knows before it lands, and the
 * sites that no longer fit are named. The edit is never refused — rule 1 of docs/routing.md is no
 * dead ends — the agent just finds out in the same turn instead of three turns later from a failed
 * test run.
 *
 * The comparison is textual and deliberately narrow: required positional parameters, and required
 * properties of a destructured options object. Anything typed more subtly is a type-checker's job
 * (`sgx verify-edit`), and a site this cannot read is reported as unchecked rather than as fine.
 */
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Graph } from "../db/graph.ts";
import type { Sym } from "../render/symbols.ts";

/** What a function requires of a caller: positional arguments, and keys of a first options object. */
export interface Requires {
  /** Parameters without `?`, default or rest. */
  positional: number;
  /** Total parameters, so a call with more than this is also wrong. */
  total: number;
  /** Required keys of a destructured object parameter, by parameter position. */
  keys: Map<number, Set<string>>;
  /** Whether the symbol is still exported. */
  exported: boolean;
}

/** Split on commas at depth zero of (), [], {} and <>. Strings and comments are not handled; signatures rarely have them. */
export function splitTop(text: string, sep = ","): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = "";
  for (const ch of text) {
    if ("([{<".includes(ch)) depth++;
    else if (")]}>".includes(ch)) depth--;
    if (ch === sep && depth === 0) {
      out.push(cur);
      cur = "";
    } else cur += ch;
  }
  if (cur.trim()) out.push(cur);
  return out.map((s) => s.trim()).filter(Boolean);
}

/** The text between a bracket at `open` and its match, exclusive; null when unbalanced. */
function balanced(text: string, open: number, pair: [string, string]): string | null {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === pair[0]) depth++;
    else if (text[i] === pair[1]) {
      depth--;
      if (depth === 0) return text.slice(open + 1, i);
    }
  }
  return null;
}

/** The parameter list of the first function-shaped declaration named `name` in `source`, or null. */
function paramList(source: string, name: string): string | null {
  const patterns = [
    new RegExp(`function\\s+${name}\\s*(<[^>]*>)?\\s*\\(`),
    new RegExp(`\\b${name}\\s*(?::[^=]*)?=\\s*(?:async\\s*)?(<[^>]*>)?\\s*\\(`),
    new RegExp(`\\b${name}\\s*(<[^>]*>)?\\s*\\(`),
  ];
  for (const p of patterns) {
    const m = p.exec(source);
    if (!m) continue;
    const open = m.index + m[0].length - 1;
    const inner = balanced(source, open, ["(", ")"]);
    if (inner !== null) return inner;
  }
  return null;
}

/** Required keys of a destructured object parameter: from its type block when there is one, else from the pattern. */
function requiredKeys(param: string): Set<string> | null {
  if (!param.trimStart().startsWith("{")) return null;
  const pattern = balanced(param, param.indexOf("{"), ["{", "}"]);
  if (pattern === null) return null;
  const afterPattern = param.slice(param.indexOf("}") + 1);
  const colon = afterPattern.indexOf(":");
  const typeOpen = afterPattern.indexOf("{");
  const keys = new Set<string>();
  if (colon >= 0 && typeOpen > colon) {
    const typeBlock = balanced(afterPattern, typeOpen, ["{", "}"]);
    if (typeBlock !== null) {
      for (const member of splitTop(typeBlock.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, ""), ";").flatMap((s) => s.split("\n"))) {
        const m = /^\s*(?:readonly\s+)?([A-Za-z_$][\w$]*)\s*(\??)\s*:/.exec(member);
        if (m && m[2] !== "?") keys.add(m[1]!);
      }
      return keys;
    }
  }
  // No type block: a key without a default is required.
  for (const part of splitTop(pattern)) {
    const m = /^([A-Za-z_$][\w$]*)\s*(=|:)?/.exec(part);
    if (m && m[2] !== "=" && !part.startsWith("...")) keys.add(m[1]!);
  }
  return keys;
}

/** What the declaration of `name` in `source` requires, or null when no such declaration is found. */
export function requiresOf(source: string, name: string): Requires | null {
  const params = paramList(source, name);
  if (params === null) return null;
  const parts = splitTop(params);
  let positional = 0;
  const keys = new Map<number, Set<string>>();
  parts.forEach((p, i) => {
    const optional = /^[^=:{]*\?\s*:/.test(p) || /=/.test(p.replace(/=>/g, "")) || p.startsWith("...");
    const k = requiredKeys(p);
    if (k) keys.set(i, k);
    if (!optional && !k) positional = i + 1;
    if (!optional && k && k.size > 0) positional = i + 1;
  });
  const exported = new RegExp(`export\\s+(?:default\\s+)?(?:async\\s+)?(?:function|const|let|class)\\s+${name}\\b`).test(source) || new RegExp(`export\\s*\\{[^}]*\\b${name}\\b`).test(source);
  return { positional, total: parts.length, keys, exported };
}

export interface SiteVerdict {
  path: string;
  line: number;
  confidence: number;
  /** `fits`, `missing <keys>`, `<n> arguments, <m> required`, or `unchecked: <why>`. */
  verdict: string;
  fits: boolean;
}

/** Read a call of `name` starting at `line` (1-based) and say whether it satisfies `req`. */
export function checkSite(root: string, path: string, line: number, name: string, req: Requires, confidence: number): SiteVerdict {
  const abs = resolve(root, path);
  const base = { path, line, confidence };
  if (!existsSync(abs)) return { ...base, verdict: "unchecked: file missing", fits: true };
  const lines = readFileSync(abs, "utf8").split("\n");
  const window = lines.slice(Math.max(0, line - 1), line + 40).join("\n");
  const at = new RegExp(`\\b${name}\\s*(?:<[^>]*>)?\\s*\\(`).exec(window);
  if (!at) return { ...base, verdict: "unchecked: no call on that line", fits: true };
  const args = balanced(window, at.index + at[0].length - 1, ["(", ")"]);
  if (args === null) return { ...base, verdict: "unchecked: call spans too far", fits: true };
  const parts = splitTop(args);
  if (parts.length < req.positional) return { ...base, verdict: `${parts.length} argument${parts.length === 1 ? "" : "s"}, ${req.positional} required`, fits: false };
  if (parts.length > req.total && !parts.some((p) => p.startsWith("..."))) return { ...base, verdict: `${parts.length} arguments, ${req.total} accepted`, fits: false };
  for (const [i, keys] of req.keys) {
    const arg = parts[i];
    if (arg === undefined) continue;
    if (!arg.trimStart().startsWith("{")) continue; // a variable: the type-checker's job
    const body = balanced(arg, arg.indexOf("{"), ["{", "}"]);
    if (body === null) continue;
    if (/^\s*\.\.\./m.test(body) || /\.\.\./.test(body)) continue; // a spread may carry anything
    const present = new Set(splitTop(body).map((p) => /^([A-Za-z_$][\w$]*)/.exec(p)?.[1] ?? "").filter(Boolean));
    const missing = [...keys].filter((k) => !present.has(k));
    if (missing.length > 0) return { ...base, verdict: `missing ${missing.join(", ")}`, fits: false };
  }
  return { ...base, verdict: "fits", fits: true };
}

export interface SignatureReport {
  name: string;
  before: string;
  after: string;
  /** True when the declaration was removed or un-exported: every site is then broken. */
  removed: boolean;
  sites: SiteVerdict[];
}

/**
 * Compare a symbol's declaration before and after an edit and check every call site the graph
 * knows. Null when the edit does not change what callers must pass.
 */
export function signatureReport(root: string, graph: Graph, sym: Sym, before: string, after: string): SignatureReport | null {
  const name = sym.name;
  const was = requiresOf(before, name);
  if (!was) return null;
  const now = requiresOf(after, name);
  const removed = now === null || (was.exported && !now.exported);
  const stricter =
    !removed &&
    now !== null &&
    (now.positional > was.positional || now.total < was.total || [...now.keys].some(([i, keys]) => [...keys].some((k) => !(was.keys.get(i)?.has(k) ?? false))));
  if (!removed && !stricter) return null;
  const rows = graph
    .stmt<{ path: string; line: number; confidence: number }, [number]>(
      `SELECT f.path, e.line, e.confidence FROM edges e JOIN symbols c ON c.id = e.src JOIN files f ON f.id = c.file_id
       WHERE e.dst = ? AND e.kind = 'calls' ORDER BY e.confidence DESC, f.path, e.line`,
    )
    .all(sym.id);
  const sites = removed
    ? rows.map((r) => ({ path: r.path, line: r.line, confidence: r.confidence, verdict: "calls a declaration the edit removes", fits: false }))
    : rows.map((r) => checkSite(root, r.path, r.line, name, now!, r.confidence));
  const sig = (s: string) => (paramList(s, name) ?? "").replace(/\s+/g, " ").trim();
  return { name, before: `${name}(${sig(before)})`, after: removed ? `${name} removed` : `${name}(${sig(after)})`, removed, sites };
}

/** At most `max` lines for the brief; the count is exact, the list is not. */
export function renderSignatureReport(r: SignatureReport, max = 8): string[] {
  const broken = r.sites.filter((s) => !s.fits);
  const unchecked = r.sites.filter((s) => s.fits && s.verdict.startsWith("unchecked"));
  const head = `signature: ${r.before} → ${r.after}`;
  if (broken.length === 0) return [head, `call sites (${r.sites.length}): all fit${unchecked.length ? `, ${unchecked.length} unchecked` : ""}`];
  const lines = [head, `call sites that no longer fit (${broken.length} of ${r.sites.length}):`];
  for (const s of broken.slice(0, max)) lines.push(`  ${s.path}:${s.line} ${s.verdict}${s.confidence < 1 ? ` ~${s.confidence.toFixed(2)}` : ""}`);
  if (broken.length > max) lines.push(`  … ${broken.length - max} more`);
  if (unchecked.length) lines.push(`  ${unchecked.length} unchecked (a variable or spread argument): the type-check decides`);
  return lines;
}
