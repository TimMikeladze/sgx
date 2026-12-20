/**
 * Briefs (docs/v2/design.md): what an agent or a person should know before working on some paths
 * or a task. The hook briefs are deliberately small and empty by default; the benchmarks showed
 * that context an agent didn't need costs more than it saves, so only notes and other agents'
 * work, which the agent cannot read off the code, are ever pushed.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Graph } from "../db/graph.ts";
import { impact } from "../analysis/impact.ts";
import { confidentTests } from "./review.ts";
import { symbolsOfFiles } from "../analysis/diff.ts";
import { areaOf } from "./areas.ts";
import { words, overlap, relatedWords, sessionMatches } from "./ask.ts";
import { anchorStates, freshness, notesFor, type Freshness, type Note } from "./notes.ts";
import type { SessionView } from "./sessions.ts";

export interface NoteRef {
  file: string;
  slug: string;
  kind: Note["kind"];
  title: string;
  status: Note["status"];
  body: string;
  freshness: Freshness;
}

export interface FileBrief {
  path: string;
  area: string;
  notes: NoteRef[];
  owners: { name: string; commits: number }[];
  callers: { count: number; files: number; top: string[] };
  tests: string[];
  sessions: { agent: string; ended: number; intent: string }[];
}

export function noteRef(graph: Graph, n: Note): NoteRef {
  return { file: n.file, slug: n.slug, kind: n.kind, title: n.title, status: n.status, body: n.body, freshness: n.source === "note" ? freshness(anchorStates(graph, n)) : "current" };
}

const KIND_ORDER: Record<Note["kind"], number> = { rule: 0, gotcha: 1, decision: 2, question: 3, concept: 4 };
const byWeight = (a: NoteRef, b: NoteRef): number => (a.status === "accepted" ? 0 : 1) - (b.status === "accepted" ? 0 : 1) || KIND_ORDER[a.kind] - KIND_ORDER[b.kind];

export function briefPaths(graph: Graph, notes: Note[], sessions: SessionView[], paths: string[]): FileBrief[] {
  const names = new Map(graph.stmt<{ email: string; name: string }, []>("SELECT email, name FROM authors").all().map((r) => [r.email, r.name]));
  return paths.map((path) => {
    const syms = symbolsOfFiles(graph, [path]).filter((s) => s.kind !== "module");
    const imp = syms.length ? impact(graph, syms, 1) : null;
    // Same bar as the review packet: import-bound or same-scope edges only, not bare name matches.
    const outside = imp ? imp.callers.filter((c) => c.path !== path && c.confidence >= 0.9 && c.kind !== "module") : [];
    const owners = graph
      .stmt<{ email: string; commits: number }, [string]>("SELECT email, commits FROM file_owners WHERE path = ? ORDER BY commits DESC LIMIT 2")
      .all(path)
      .map((o) => ({ name: names.get(o.email) || o.email.split("@")[0]!, commits: o.commits }));
    return {
      path,
      area: areaOf(path),
      notes: notesFor(notes, path).map((n) => noteRef(graph, n)).sort(byWeight),
      owners,
      callers: { count: outside.length, files: new Set(outside.map((c) => c.path)).size, top: [...new Set(outside.map((c) => `${c.qualname} ${c.path}:${c.line}`))].slice(0, 5) },
      tests: syms.length ? confidentTests(graph, [...syms.map((s) => s.handle), ...outside.map((c) => c.handle)]).slice(0, 6) : [],
      sessions: sessions
        .filter((s) => s.edited.some((e) => e.path === path))
        .slice(0, 3)
        .map((s) => ({ agent: s.agent, ended: s.ended, intent: s.intent.slice(0, 160) })),
    };
  });
}

const ago = (ts: number, now = Date.now()): string => {
  const m = Math.round((now - ts) / 60_000);
  if (m < 60) return `${Math.max(1, m)}m ago`;
  if (m < 48 * 60) return `${Math.round(m / 60)}h ago`;
  return `${Math.round(m / 1440)}d ago`;
};

/** A note as one entry of the text an agent receives. */
export function noteLine(n: NoteRef, withBody: boolean): string {
  const tags = [n.file.startsWith(".sgx/v2/learn/") ? "unverified local draft" : n.status === "proposed" ? "proposed" : "", n.freshness !== "current" ? "code changed since written, may be out of date" : ""].filter(Boolean).join("; ");
  const head = `${n.kind}: ${n.title}${tags ? ` (${tags})` : ""} [${n.file}]`;
  if (!withBody || !n.body) return `- ${head}`;
  const first = n.body.split(/\n\s*\n/)[0]!.replace(/\s+/g, " ");
  return `- ${head}\n  ${first.length > 400 ? `${first.slice(0, 397)}…` : first}`;
}

export function renderBrief(files: FileBrief[]): string {
  const out: string[] = [];
  for (const f of files) {
    out.push(`${f.path}  (${f.area})`);
    for (const n of f.notes) out.push(`  ${noteLine(n, true).replace(/\n/g, "\n  ")}`);
    if (f.owners.length) out.push(`  owners: ${f.owners.map((o) => `${o.name} (${o.commits})`).join(", ")}`);
    out.push(`  callers outside the file: ${f.callers.count} in ${f.callers.files} files${f.callers.top.length ? `: ${f.callers.top.slice(0, 3).join("; ")}` : ""}`);
    out.push(`  tests that reach it: ${f.tests.length ? f.tests.join(", ") : "none"}`);
    for (const s of f.sessions) out.push(`  edited by ${s.agent} ${ago(s.ended)}: ${s.intent.replace(/\s+/g, " ").slice(0, 100)}`);
  }
  return out.join("\n");
}

/** Which notes each session has already been shown, so a note reaches an agent once per session. */
export class ShownLedger {
  private data: Record<string, Record<string, number>> = {};
  private readonly path: string;
  constructor(root: string) {
    this.path = join(root, ".sgx", "v2", "shown.json");
    try {
      this.data = JSON.parse(readFileSync(this.path, "utf8"));
    } catch {
      this.data = {};
    }
  }
  has(session: string, slug: string): boolean {
    return !!this.data[session]?.[slug];
  }
  /** Slug to the time it was shown, for one session. */
  entries(session: string): Record<string, number> {
    return this.data[session] ?? {};
  }
  sessionsShown(slug: string): number {
    return Object.values(this.data).filter((seen) => seen[slug]).length;
  }
  /** How many sessions were shown any note, and how many distinct notes were shown, in the days the ledger keeps. */
  totals(): { sessions: number; notes: number } {
    // `relay:` and `find:` entries record other context the hooks added; only note slugs count here.
    const all = Object.values(this.data).map((seen) => Object.keys(seen).filter((k) => !k.includes(":"))).filter((keys) => keys.length);
    return { sessions: all.length, notes: new Set(all.flat()).size };
  }
  add(session: string, slugs: string[], now = Date.now()): void {
    if (!slugs.length) return;
    const s = (this.data[session] ??= {});
    for (const slug of slugs) s[slug] = now;
    for (const [id, seen] of Object.entries(this.data)) if (Math.max(...Object.values(seen)) < now - 2 * 86_400_000) delete this.data[id];
    mkdirSync(join(this.path, ".."), { recursive: true });
    writeFileSync(this.path, JSON.stringify(this.data));
  }
}

const MAX_TOUCH = 3;

/** Before a Read or an edit: notes anchored to that file the session has not seen yet. */
export function touchBrief(graph: Graph, notes: Note[], path: string, unseen: (slug: string) => boolean): { text: string; slugs: string[] } {
  const refs = notesFor(notes, path)
    // A draft covering a whole session can be unrelated to any one file. Keep it for topic searches.
    .filter(n => !n.file.startsWith(".sgx/v2/learn/") || n.anchors.length === 1 || n.title.includes(path))
    .filter((n) => unseen(n.slug))
    .map((n) => noteRef(graph, n))
    .sort(byWeight)
    .slice(0, MAX_TOUCH);
  if (!refs.length) return { text: "", slugs: [] };
  const text = [`sgx notes for ${path}:`, ...refs.map((n) => noteLine(n, true))].join("\n");
  return { text, slugs: refs.map((n) => n.slug) };
}

/** On a prompt: up to two notes the prompt is about, and an earlier session that had the same intent. */
export function promptBrief(graph: Graph, notes: Note[], sessions: SessionView[], prompt: string, current: string, unseen: (slug: string) => boolean): { text: string; slugs: string[] } {
  const q = words(prompt);
  if (q.length < 2) return { text: "", slugs: [] };
  const related = relatedWords(prompt, q);
  const hits = notes
    .filter((n) => n.status !== "retired" && unseen(n.slug))
    .map((n) => ({ n, s: overlap(q, n.title, n.body, related) }))
    .filter((x) => x.s >= 0.5)
    .sort((a, b) => b.s - a.s)
    .slice(0, 2)
    .map((x) => noteRef(graph, x.n));
  const earlier = sessionMatches(sessions, q, current).find(s => s.score >= 0.75 && unseen("session:" + s.id));
  const slugs = hits.map(n => n.slug);
  const lines: string[] = [];
  if (hits.length) lines.push("sgx notes that match this request:", ...hits.map((n) => noteLine(n, true)));
  if (earlier) {
    slugs.push("session:" + earlier.id);
    // An excerpt that is the request again says nothing; how that session ended does.
    const same = !earlier.excerpt || words(earlier.excerpt).join(" ") === q.join(" ");
    const outcome = same ? sessions.find((s) => s.id === earlier.id)?.outcome.replace(/\s+/g, " ").slice(0, 400) : "";
    lines.push(same
      ? `Past ${earlier.agent} session ${earlier.id.slice(0, 8)} (${ago(earlier.ended)}) had this request.${outcome ? ` Its last answer, unverified: ${JSON.stringify(outcome)}` : ""} sgx ask shows what it read and edited.`
      : `Past ${earlier.agent} session ${earlier.id.slice(0, 8)} (${ago(earlier.ended)}), unverified excerpt: ${JSON.stringify(earlier.excerpt)}`);
  }
  return { text: lines.join("\n"), slugs };
}

/** Session start: other agents working here now, questions answered recently, and the `sgx note` hint, notes or not. */
export function startBrief(notes: Note[], sessions: SessionView[], current: string, now = Date.now()): string {
  const lines: string[] = [];
  const others = sessions.filter((s) => s.state === "working" && s.id !== current);
  for (const s of others.slice(0, 3)) {
    const areas = [...new Set(s.edited.map((e) => areaOf(e.path)))].slice(0, 3);
    lines.push(`Also working here: ${s.agent}${s.branch ? ` on ${s.branch}` : ""}${s.worktree ? ` in ${s.worktree}` : ""}, ${ago(s.ended, now)}: "${s.intent.replace(/\s+/g, " ").slice(0, 120)}"${areas.length ? `, editing ${areas.join(", ")}` : ""}.`);
  }
  // A retired note is never shown to an agent, so it is not one the repo "keeps".
  const own = notes.filter((n) => n.status !== "retired");
  const answered = own.filter((n) => n.kind === "decision" && n.status === "accepted" && n.created && Date.parse(n.created) >= now - 7 * 86_400_000);
  for (const n of answered.slice(0, 3)) lines.push(`Decided recently: ${n.title} [${n.file}]`);
  const open = own.filter((n) => n.kind === "question" && n.status !== "retired").length;
  if (open) lines.push(`${open === 1 ? "1 open question waits" : `${open} open questions wait`} on a person; don't decide ${open === 1 ? "it" : "them"} yourself.`);
  // Every session gets the hint, the first one in a repo included: a repo with no notes has nothing
  // else to tell its agents notes exist, and per-repo AGENTS.md blocks reach only repos someone set up.
  const record = `Record a decision, rule or gotcha the next agent needs and the code, its comments and AGENTS.md don't say with \`sgx note <kind> "<title>" --on <path#symbol> --body "<why>"\`; never accept your own.`;
  lines.push(own.length ? `This repo keeps ${own.length} note${own.length === 1 ? "" : "s"}; sgx shows the ones for a file when you open it. ${record}` : record);
  return lines.join("\n");
}
