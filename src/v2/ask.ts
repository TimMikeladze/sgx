/**
 * `sgx ask` (docs/v2/design.md): "how does X work" and "where is X", answered from what the team
 * wrote down first, then the atlas, then the code index, then past sessions. Every part of the
 * answer says which of those it came from, so a reader can tell knowledge from a name match.
 */
import type { Graph } from "../db/graph.ts";
import { safeExcerpt } from "./learn.ts";
import { words } from "./text.ts";
import { expandQuery } from "../search/expand.ts";
import { find } from "./find.ts";
import { hasVectors, loadEmbedder, vectorsEnabled } from "../search/vectors.ts";
import { GraphView, type GNode } from "./graph.ts";
import type { SavedReview } from "./reviews.ts";

export { words };
import type { Area, Atlas } from "./areas.ts";
import { anchorStates, freshness, type Freshness, type Note } from "./notes.ts";
import type { SessionView } from "./sessions.ts";

/**
 * Share of the question's words found in `text`, with title words weighted. `related` are code words
 * for what the question describes (`expandQuery`): each one found stands in, at a third of the weight,
 * for a question word that wasn't, so "sign in again" reaches a note that says "recent sign-in".
 */
export function overlap(q: string[], title: string, body = "", related: string[] = []): number {
  if (!q.length) return 0;
  const t = new Set(words(title));
  const b = new Set(words(body));
  let s = 0;
  let missing = 0;
  for (const w of q) {
    const hit = t.has(w) ? 1 : b.has(w) ? 0.4 : 0;
    s += hit;
    if (!hit) missing++;
  }
  const bridged = related.filter((w) => !q.includes(w) && (t.has(w) || b.has(w))).length;
  return (s + Math.min(missing, bridged) / 3) / q.length;
}

/** The code words a question's phrasing stands for, as `words` spells them. */
export function relatedWords(question: string, q: string[]): string[] {
  return words(expandQuery(question, q).join(" "));
}

export interface NoteHit {
  file: string;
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
  excerpt?: string;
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

/** Search the bounded transcript events too. Commands and tool output stay out of context. */
export function sessionMatches(sessions: SessionView[], q: string[], current?: string): SessionHit[] {
  if (!q.length) return [];
  const hits: SessionHit[] = [];
  for (const s of sessions) {
    if (s.id === current) continue;
    const intent = safeExcerpt(s.intent);
    let score = overlap(q, intent);
    let excerpt = "";
    const recent = [s.outcome, ...s.events.filter(e => e.kind === "message" || e.kind === "prompt").map(e => e.text).reverse()];
    for (const raw of recent) {
      if (!raw || raw === s.intent) continue;
      const text = safeExcerpt(raw);
      const match = overlap(q, text);
      if (match >= 0.5 && match >= score && (!excerpt || match > score)) {
        score = match;
        excerpt = text.replace(/\s+/g, " ").slice(0, 240);
      }
      if (score === 1 && excerpt) break;
    }
    if (score >= 0.5) hits.push({ id: s.id, agent: s.agent, ended: s.ended, intent: intent.slice(0, 240), ...(excerpt ? { excerpt } : {}), edited: s.edited.slice(0, 6).map(e => e.path), score });
  }
  return hits.sort((a, b) => b.score - a.score || b.ended - a.ended).slice(0, 4);
}

export async function ask(graph: Graph, atlas: Atlas, notes: Note[], sessions: SessionView[], question: string, reviews: SavedReview[] = []): Promise<Answer> {
  const q = words(question);
  const related = relatedWords(question, q);
  const noteHits = notes
    .filter((n) => n.status !== "retired")
    .map((n) => ({ n, score: overlap(q, n.title, n.body, related) + (n.kind === "concept" ? 0.05 : 0) }))
    .filter((x) => x.score >= 0.34)
    .sort((a, b) => b.score - a.score)
    .slice(0, 6)
    .map(({ n, score }) => ({
      file: n.file,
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

  const embedder = vectorsEnabled(graph.root) && hasVectors(graph) ? await loadEmbedder().catch(() => null) : null;
  const result = await find(graph, question, { notes, embedder, limit: 10 });
  const symbols = result.hits.map((h): SymbolHit => {
    const best = h.match ?? h.excerpt.find(e => h.focus && e.line >= h.focus.line) ?? h.excerpt[0];
    return {
      kind: h.kind, qualname: h.qualname, path: h.path, line: h.line, signature: h.signature,
      via: h.via.includes("name") ? "name" : h.via.includes("concept") ? "concept" : "text", matched: h.match?.terms ?? result.terms,
      ...(best ? { excerpt: best.text.trim(), excerptLine: best.line } : {}),
    };
  });

  const sessionHits = sessionMatches(sessions, q);

  const history = q.length ? new GraphView({ graph, notes, reviews, sessions, atlas }).search(question, 40).filter((n) => n.kind === "commit" || n.kind === "review" || n.kind === "pr").slice(0, 5) : [];
  const historyFirst = /^\s*(why|when|who)\b/i.test(question) || /\b(changed|broke|introduced|decided|commit)\b/i.test(question);
  return { question, words: q, notes: noteHits, areas: areaHits, symbols, history, historyFirst, sessions: sessionHits };
}

/** A code line in terminal output: long generated or minified lines would bury the rest. */
const clipLine = (t: string, n = 160): string => (t.length > n ? `${t.slice(0, n - 1)}…` : t);

export function renderAnswer(a: Answer): string {
  const lines: string[] = [];
  if (a.notes.length) {
    lines.push("Notes");
    for (const n of a.notes) {
      const flag = n.freshness === "current" ? "" : ` (${n.freshness} since written)`;
      lines.push(`  ${n.kind} · ${n.title}${n.status === "proposed" ? " [proposed]" : ""}${flag}  ${n.file}`);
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
    for (const s of a.sessions) lines.push(`  ${s.agent} ${new Date(s.ended).toISOString().slice(0, 10)}: ${(s.excerpt || s.intent).replace(/\s+/g, " ").slice(0, 240)}${s.edited.length ? `  edited ${s.edited.slice(0, 3).join(", ")}` : ""}`);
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
    ...answer.notes.map((x) => add(x.kind, x.title, x.file, `${x.excerpt}${x.freshness === "current" ? "" : " (its code changed since it was written)"}`)),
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
