import type { Graph } from "../db/graph.ts";
import type { SymbolHit } from "./ask.ts";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { repoPath } from "./paths.ts";
import { STOP, stem, words } from "./text.ts";

const NOISE_KINDS = /^(key|section|element|selector|property|module)$/;
const CODE_FILE = /\.(ts|tsx|js|jsx|mjs|py|go|rs|java|cs|php|rb|lua)$/;
const SKIP_PATH = /(^|\/)(node_modules|vendor|dist|fixtures|\.sgx)(\/|$)/;

/** The raw word and its stem, either of which may appear in code: `moved` → `moved`, `mov`. */
const variants = (question: string): Map<string, string[]> => {
  const m = new Map<string, string[]>();
  for (const raw of question.toLowerCase().split(/[^a-z0-9_]+/)) {
    if (raw.length < 3 || STOP.has(raw)) continue;
    if (m.size >= 16) break;
    const w = stem(raw);
    // `indexer` should meet `index`, `packer` meet `pack`: agent nouns are rarely how code names things.
    m.set(w, [...new Set([...(m.get(w) ?? []), raw, w].filter((v) => v.length >= 3))]);
  }
  return m;
};

interface Scored extends SymbolHit {
  score: number;
}

/**
 * Where the question's words meet in the code: symbol names and docs through the full-text index,
 * then lines (comments included) where two or more of the words appear within three lines of each
 * other, credited to the innermost symbol around them. The file path counts as a weak match.
 */
export function codeHits(graph: Graph, question: string, q: string[], candidates: string[]): SymbolHit[] {
  const vars = variants(question);
  if (!vars.size) return [];
  const has = (text: string, w: string): boolean => vars.get(w)!.some((v) => text.includes(v));
  // `indexer` should find src/index, `packer` src/context/pack.ts: paths name the noun's root. Only paths
  // get this looser match; in code text `index` is everywhere.
  const inPath = (path: string, w: string): boolean => has(path, w) || vars.get(w)!.some((v) => v.length > 5 && v.endsWith("er") && path.includes(v.slice(0, -2)));
  const hits = new Map<string, Scored>();
  const add = (h: Scored): void => {
    const k = `${h.path}#${h.qualname}`;
    const cur = hits.get(k);
    if (!cur || h.score > cur.score) hits.set(k, cur?.excerpt && !h.excerpt ? { ...h, excerpt: cur.excerpt, excerptLine: cur.excerptLine } : h);
  };

  const terms = [...new Set([...vars.values()].flat())].map((t) => `"${t.replaceAll('"', '""')}"`).join(" OR ");
  const rows = graph
    .stmt<{ qualname: string; name: string; kind: string; path: string; line: number; signature: string; doc: string }, [string]>(
      `SELECT s.qualname, s.name, s.kind, f.path, s.start_line AS line, s.signature, s.doc
       FROM symbols_fts JOIN symbols s ON s.id = symbols_fts.rowid JOIN files f ON f.id = s.file_id
       WHERE symbols_fts MATCH ? ORDER BY bm25(symbols_fts, 10.0, 6.0, 1.0, 1.0) LIMIT 200`,
    )
    .all(terms);
  for (const r of rows) {
    if (NOISE_KINDS.test(r.kind) || SKIP_PATH.test(r.path)) continue;
    const name = `${r.qualname} ${r.name}`.toLowerCase();
    const doc = r.doc.toLowerCase();
    const path = r.path.toLowerCase();
    const matched = q.filter((w) => has(name, w) || has(doc, w));
    if (!matched.length) continue;
    const score = q.reduce((s, w) => s + (has(name, w) ? 1.2 : has(doc, w) ? 0.8 : inPath(path, w) ? 0.3 : 0), 0);
    add({ qualname: r.qualname, kind: r.kind, path: r.path, line: r.line, signature: r.signature, via: "name", matched, score });
  }

  if (q.length >= 2) {
    const file = graph.stmt<{ id: number; path: string }, [string]>("SELECT id, path FROM files WHERE path = ? AND source_id IS NULL AND size <= 512000");
    const files = [...new Set(candidates)].filter(path => CODE_FILE.test(path) && !SKIP_PATH.test(path)).slice(0, 64);
    const enclosing = graph.stmt<{ qualname: string; kind: string; line: number; signature: string }, [number, number]>(
      `SELECT qualname, kind, start_line AS line, signature FROM symbols
       WHERE file_id = ?1 AND start_line <= ?2 AND end_line >= ?2 AND kind NOT IN ('module','key','section','element','selector','property')
       ORDER BY (end_line - start_line) LIMIT 1`,
    );
    for (const path of files) {
      const f = file.get(path);
      if (!f || repoPath(graph.root, path) === null) continue;
      let source: string;
      try {
        source = readFileSync(join(graph.root, f.path), "utf8");
      } catch {
        continue;
      }
      if (source.length > 512000) continue;
      const text = source.toLowerCase();
      if (q.filter((w) => has(text, w)).length < 2) continue;
      const lines = text.split("\n");
      const pathBonus = q.filter((w) => inPath(f.path.toLowerCase(), w)).length * 0.4;
      let best: { line: number; matched: string[] } | null = null;
      // Tests and scripts mention everything; for "how does X work" the implementation should come first.
      const penalty = /(^|\/)(test|tests|scripts|site|public)\/|\.(test|spec)\.[a-z]+$/.test(f.path) ? 0.7 : 0;
      for (let i = 0; i < lines.length; i++) {
        if (/^\s*(import\s|export\s+(\*|\{)[^;]*from\s|from\s+\S+\s+import\s|#include)/.test(lines[i]!)) continue;
        if (lines[i]!.length > 1000 || !q.some((w) => has(lines[i]!, w))) continue;
        const window = lines.slice(Math.max(0, i - 1), i + 2).join(" ");
        const matched = q.filter((w) => has(window, w));
        if (matched.length >= 2 && (!best || matched.length > best.matched.length)) best = { line: i + 1, matched };
      }
      if (!best) continue;
      const sym = enclosing.get(f.id, best.line);
      const raw = source.split("\n")[best.line - 1] ?? "";
      add({
        qualname: sym?.qualname ?? f.path.split("/").pop()!,
        kind: sym?.kind ?? "file",
        path: f.path,
        line: sym?.line ?? best.line,
        signature: sym?.signature ?? "",
        via: "text",
        matched: best.matched,
        excerpt: raw.trim().slice(0, 200),
        excerptLine: best.line,
        score: best.matched.length * 1.1 + pathBonus - penalty,
      });
    }
  }
  for (const c of conceptSymbols(graph, q)) add({ ...c, score: 1.5 });
  return [...hits.values()]
    .sort((a, b) => b.score - a.score || a.path.localeCompare(b.path))
    .slice(0, 10)
    .map(({ score: _s, ...h }) => h);
}

/** Symbols judged into a concept whose name the question uses: only present after `sgx enrich`. */
function conceptSymbols(graph: Graph, q: string[]): SymbolHit[] {
  let concepts: { name: string }[];
  try {
    concepts = graph.stmt<{ name: string }, []>("SELECT name FROM concepts WHERE symbols > 0").all();
  } catch {
    return [];
  }
  const hit = concepts.filter((c) => words(c.name.replaceAll("-", " ")).some((w) => q.includes(w)));
  if (!hit.length) return [];
  const out: SymbolHit[] = [];
  for (const c of hit.slice(0, 3)) {
    const rows = graph
      .stmt<{ qualname: string; kind: string; path: string; line: number; signature: string }, [string]>(
        `SELECT s.qualname, s.kind, f.path, s.start_line AS line, s.signature FROM symbol_concepts sc
         JOIN symbols s ON s.id = sc.symbol_id JOIN files f ON f.id = s.file_id
         WHERE sc.concept = ? AND sc.confidence >= 0.5 ORDER BY sc.confidence DESC LIMIT 5`,
      )
      .all(c.name);
    for (const r of rows) out.push({ ...r, via: "concept", matched: [c.name] });
  }
  return out;
}
