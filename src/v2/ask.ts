/**
 * `sgx ask` (docs/v2/design.md): "how does X work" and "where is X", answered from what the team
 * wrote down first, then the atlas, then the code index, then past sessions. Every part of the
 * answer says which of those it came from, so a reader can tell knowledge from a name match.
 */
import type { Graph } from "../db/graph.ts";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { stem } from "../terms.ts";
import { STOP, words } from "./text.ts";
import { GraphView, type GNode } from "./graph.ts";
import type { SavedReview } from "./reviews.ts";

export { words };
import type { Area, Atlas } from "./areas.ts";
import { anchorStates, freshness, type Freshness, type Note } from "./notes.ts";
import type { SessionView } from "./sessions.ts";

/** Share of the question's words found in `text`, with title words weighted. */
function overlap(q: string[], title: string, body = ""): number {
  if (!q.length) return 0;
  const t = new Set(words(title));
  const b = new Set(words(body));
  let s = 0;
  for (const w of q) s += t.has(w) ? 1 : b.has(w) ? 0.4 : 0;
  return s / q.length;
}

export interface NoteHit {
  slug: string;
  kind: Note["kind"];
  title: string;
  status: Note["status"];
  source: Note["source"];
  excerpt: string;
  freshness: Freshness;
  score: number;
}

export interface AreaHit {
  key: string;
  purpose: string;
  entry: Area["entry"];
  score: number;
}

export interface SymbolHit {
  qualname: string;
  kind: string;
  path: string;
  line: number;
  signature: string;
  /** `name`: the symbol's name or doc; `text`: a line inside it; `concept`: an enrichment judgment. */
  via: "name" | "text" | "concept";
  matched: string[];
  /** The line that matched, for `text` hits. */
  excerpt?: string;
  excerptLine?: number;
}

export interface SessionHit {
  id: string;
  agent: string;
  ended: number;
  intent: string;
  edited: string[];
  score: number;
}

export interface Answer {
  question: string;
  words: string[];
  notes: NoteHit[];
  areas: AreaHit[];
  symbols: SymbolHit[];
  /** Commits, saved reviews and pull requests whose message or title matches: the "why" in history. */
  history: GNode[];
  /** "Why", "when" and "who" questions are answered by history, so it is shown before the code. */
  historyFirst: boolean;
  sessions: SessionHit[];
}

export function ask(graph: Graph, atlas: Atlas, notes: Note[], sessions: SessionView[], question: string, reviews: SavedReview[] = []): Answer {
  const q = words(question);
  const noteHits = notes
    .filter((n) => n.status !== "retired")
    .map((n) => ({ n, score: overlap(q, n.title, n.body) + (n.kind === "concept" ? 0.05 : 0) }))
    .filter((x) => x.score >= 0.34)
    .sort((a, b) => b.score - a.score)
    .slice(0, 6)
    .map(({ n, score }) => ({
      slug: n.slug,
      kind: n.kind,
      title: n.title,
      status: n.status,
      source: n.source,
      excerpt: n.body.split(/\n\s*\n/)[0]!.replace(/\s+/g, " ").slice(0, 320),
      freshness: n.source === "note" ? freshness(anchorStates(graph, n)) : ("current" as Freshness),
      score,
    }));

  const areaHits = atlas.areas
    .map((a) => ({ a, score: overlap(q, a.key.replaceAll("/", " "), `${a.purpose} ${a.tour.map((t) => t.summary).join(" ")}`) }))
    .filter((x) => x.score >= 0.34)
    .sort((a, b) => b.score - a.score)
    .slice(0, 3)
    .map(({ a, score }) => ({ key: a.key, purpose: a.purpose, entry: a.entry.slice(0, 4), score }));

  const symbols = codeHits(graph, question, q);

  const sessionHits = sessions
    .filter((s) => s.intent)
    .map((s) => ({ s, score: overlap(q, s.intent) }))
    .filter((x) => x.score >= 0.5)
    .sort((a, b) => b.score - a.score || b.s.ended - a.s.ended)
    .slice(0, 4)
    .map(({ s, score }) => ({ id: s.id, agent: s.agent, ended: s.ended, intent: s.intent.slice(0, 240), edited: s.edited.slice(0, 6).map((e) => e.path), score }));

  const history = q.length ? new GraphView({ graph, notes, reviews, sessions, atlas }).search(question, 40).filter((n) => n.kind === "commit" || n.kind === "review" || n.kind === "pr").slice(0, 5) : [];
  const historyFirst = /^\s*(why|when|who)\b/i.test(question) || /\b(changed|broke|introduced|decided|commit)\b/i.test(question);
  return { question, words: q, notes: noteHits, areas: areaHits, symbols, history, historyFirst, sessions: sessionHits };
}

const NOISE_KINDS = /^(key|section|element|selector|property|module)$/;
const CODE_FILE = /\.(ts|tsx|js|jsx|mjs|py|go|rs|java|cs|php|rb|lua)$/;
const SKIP_PATH = /(^|\/)(node_modules|vendor|dist|fixtures|\.sgx)(\/|$)/;

/** The raw word and its stem, either of which may appear in code: `moved` → `moved`, `mov`. */
const variants = (question: string): Map<string, string[]> => {
  const m = new Map<string, string[]>();
  for (const raw of question.toLowerCase().split(/[^a-z0-9_]+/)) {
    if (raw.length < 3 || STOP.has(raw)) continue;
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
function codeHits(graph: Graph, question: string, q: string[]): SymbolHit[] {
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
    const files = graph.stmt<{ id: number; path: string }, []>("SELECT id, path FROM files WHERE source_id IS NULL").all().filter((f) => CODE_FILE.test(f.path) && !SKIP_PATH.test(f.path));
    const enclosing = graph.stmt<{ qualname: string; kind: string; line: number; signature: string }, [number, number]>(
      `SELECT qualname, kind, start_line AS line, signature FROM symbols
       WHERE file_id = ?1 AND start_line <= ?2 AND end_line >= ?2 AND kind NOT IN ('module','key','section','element','selector','property')
       ORDER BY (end_line - start_line) LIMIT 1`,
    );
    for (const f of files) {
      let source: string;
      try {
        source = readFileSync(join(graph.root, f.path), "utf8");
      } catch {
        continue;
      }
      const text = source.toLowerCase();
      if (q.filter((w) => has(text, w)).length < 2) continue;
      const lines = text.split("\n");
      const pathBonus = q.filter((w) => inPath(f.path.toLowerCase(), w)).length * 0.4;
      let best: { line: number; matched: string[] } | null = null;
      // Tests and scripts mention everything; for "how does X work" the implementation should come first.
      const penalty = /(^|\/)(test|tests|scripts)\/|\.(test|spec)\.[a-z]+$/.test(f.path) ? 0.7 : 0;
      for (let i = 0; i < lines.length; i++) {
        if (/^\s*(import\s|export\s+(\*|\{)[^;]*from\s|from\s+\S+\s+import\s|#include)/.test(lines[i]!)) continue;
        const window = lines.slice(Math.max(0, i - 1), i + 2).join(" ");
        if (!q.some((w) => has(lines[i]!, w))) continue;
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

/** A code line in terminal output: long generated or minified lines would bury the rest. */
const clipLine = (t: string, n = 160): string => (t.length > n ? `${t.slice(0, n - 1)}…` : t);

export function renderAnswer(a: Answer): string {
  const lines: string[] = [];
  if (a.notes.length) {
    lines.push("Notes");
    for (const n of a.notes) {
      const flag = n.freshness === "current" ? "" : ` (${n.freshness} since written)`;
      lines.push(`  ${n.kind} · ${n.title}${n.status === "proposed" ? " [proposed]" : ""}${flag}  ${n.source === "doc" ? n.slug : `.sgx/notes/${n.slug}.md`}`);
      if (n.excerpt) lines.push(`    ${n.excerpt}`);
    }
  }
  if (a.areas.length) {
    lines.push("Areas");
    for (const ar of a.areas) {
      lines.push(`  ${ar.key}: ${ar.purpose || "no description yet"}`);
      if (ar.entry.length) lines.push(`    entry points: ${ar.entry.map((e) => `${e.qualname} ${e.path}:${e.line}`).join(", ")}`);
    }
  }
  const code = (): void => {
    if (!a.symbols.length) return;
    lines.push("Code");
    for (const s of a.symbols) {
      lines.push(`  ${s.kind} ${s.qualname}  ${s.path}:${s.line}${s.via === "concept" ? `  (concept ${s.matched[0]})` : ""}`);
      if (s.excerpt) lines.push(`    ${s.excerptLine}: ${clipLine(s.excerpt)}`);
    }
  };
  const history = (): void => {
    if (!a.history.length) return;
    lines.push("History");
    for (const h of a.history) lines.push(`  ${h.kind} ${h.label}  ${h.sub}`);
  };
  if (a.historyFirst) (history(), code());
  else (code(), history());
  if (a.sessions.length) {
    lines.push("Earlier sessions");
    for (const s of a.sessions) lines.push(`  ${s.agent} ${new Date(s.ended).toISOString().slice(0, 10)}: ${s.intent.replace(/\s+/g, " ").slice(0, 120)}${s.edited.length ? `  edited ${s.edited.slice(0, 3).join(", ")}` : ""}`);
  }
  if (!lines.length) return `nothing matches "${a.question}"${a.words.length ? ` (looked for ${a.words.join(", ")})` : ""}`;
  return lines.join("\n");
}

export interface Explained {
  text: string;
  sources: { n: number; kind: string; label: string; ref: string }[];
  model: string;
}

/** A model writes the answer from what `ask` found, citing each source as [n]; nothing else goes in. */
export async function explain(answer: Answer, model: { model: string; complete(system: string, prompt: string): Promise<string> }): Promise<Explained> {
  const sources: Explained["sources"] = [];
  const add = (kind: string, label: string, ref: string, body: string): string => {
    const n = sources.length + 1;
    sources.push({ n, kind, label, ref });
    return `[${n}] ${kind} ${label} (${ref})\n${body.replace(/\s+/g, " ").slice(0, 700)}`;
  };
  const blocks = [
    ...answer.notes.map((x) => add(x.kind, x.title, x.source === "doc" ? x.slug : `.sgx/notes/${x.slug}.md`, `${x.excerpt}${x.freshness === "current" ? "" : " (its code changed since it was written)"}`)),
    ...answer.areas.map((x) => add("area", x.key, x.key, `${x.purpose} Entry points: ${x.entry.map((e) => `${e.qualname} ${e.path}:${e.line}`).join(", ")}`)),
    ...answer.symbols.slice(0, 8).map((x) => add(x.kind, x.qualname, `${x.path}:${x.excerptLine ?? x.line}`, `${x.signature}${x.excerpt ? ` | ${x.excerpt}` : ""}`)),
    ...answer.history.map((x) => add(x.kind, x.label, x.id.replace(/^commit:/, "").slice(0, 12), x.sub)),
    ...answer.sessions.slice(0, 3).map((x) => add("agent session", x.intent.slice(0, 80), x.id.slice(0, 8), `edited ${x.edited.join(", ")}`)),
  ];
  if (!blocks.length) return { text: "Nothing in this repository's notes, code, history or sessions matches the question.", sources, model: model.model };
  const system = "You answer a developer's question about their repository using only the numbered sources given. Under 140 words. Cite every claim with its source number in square brackets, like [2]. Prefer notes over code when they disagree, and say so. If the sources don't answer it, say what is missing. Plain sentences, no headings.";
  const text = (await model.complete(system, `QUESTION: ${answer.question}\n\nSOURCES:\n${blocks.join("\n\n")}`)).trim();
  // Keep the numbering the model saw; list only the sources it cited.
  const cited = new Set([...text.matchAll(/\[(\d+)\]/g)].map((m) => Number(m[1])));
  return { text, sources: sources.filter((x) => cited.has(x.n)), model: model.model };
}
