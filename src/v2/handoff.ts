/**
 * Handoffs and digests (docs/v2/next.md): the two summaries people pass around. A handoff is one
 * session written so another agent or person can pick the work up; a digest is what happened in the
 * repository over the last few days. Both are Markdown built from the session, the notes, git and
 * saved reviews; no model writes them.
 */
import type { Graph } from "../db/graph.ts";
import { symbolsOfFiles } from "../analysis/diff.ts";
import { areaOf } from "./area-key.ts";
import type { Atlas } from "./areas.ts";
import { anchorStates, freshness, notesFor, type Note } from "./notes.ts";
import type { SavedReview } from "./reviews.ts";
import type { SessionView } from "./sessions.ts";

const CODE = /\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|cs|php|rb|lua|swift)$/;
const day = (ts: number): string => (ts ? new Date(ts).toISOString().slice(0, 10) : "");
const plural = (n: number, w: string): string => `${n} ${w}${n === 1 ? "" : "s"}`;
const line = (s: string, n = 200): string => {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

/** Symbols declared at the top of a file: their parent is the file's module symbol. */
function topLevel<T extends { id: number; kind: string; parentId: number | null }>(syms: T[]): T[] {
  const modules = new Set(syms.filter((x) => x.kind === "module").map((x) => x.id));
  return syms.filter((x) => !["module", "key", "section", "element", "selector", "property"].includes(x.kind) && (x.parentId === null || modules.has(x.parentId)));
}

export interface Handoff {
  session: { id: string; agent: string; branch: string; worktree: string; state: SessionView["state"]; started: number; ended: number; intent: string };
  /** The person's prompts, deduplicated, at most six. */
  asked: string[];
  edited: { path: string; count: number; ts: number }[];
  areas: string[];
  /** Top-level symbols in the edited files, at most twenty. */
  symbols: string[];
  /** The last eight test and check commands. */
  checks: { cmd: string; kind: string; ok: boolean; ts: number; passed?: number; failed?: number; total?: number }[];
  /** Whether a test run passed after the last edit to a code file; null when no code file was edited. */
  testedAfterLastEdit: boolean | null;
  known: { slug: string; kind: string; title: string; status: string; changed: boolean }[];
  written: { slug: string; kind: string; title: string }[];
  outcome: string;
  questions: { slug: string; title: string }[];
}

export function buildHandoff(graph: Graph, s: SessionView, notes: Note[]): Handoff {
  const edited = s.edited.filter((e) => !e.path.startsWith(".sgx/"));
  const paths = edited.map((e) => e.path);
  const code = edited.filter((e) => CODE.test(e.path));
  const lastEdit = code.length ? Math.max(...code.map((e) => e.ts)) : 0;
  const known = [...new Set(paths.flatMap((p) => notesFor(notes, p)))];
  const written = notes.filter((n) => n.source === "note" && (paths.includes(n.file) || n.by.includes(s.id.slice(0, 8))));
  const questions = [...known, ...written].filter((n, i, all) => n.kind === "question" && all.indexOf(n) === i);
  return {
    session: { id: s.id, agent: s.agent, branch: s.branch, worktree: s.worktree, state: s.state, started: s.started, ended: s.ended, intent: s.intent },
    asked: [...new Set(s.events.filter((e) => e.kind === "prompt").map((e) => line(e.text, 300)))].slice(0, 6),
    edited: edited.map((e) => ({ path: e.path, count: e.count, ts: e.ts })),
    areas: [...new Set(paths.map(areaOf))],
    symbols: topLevel(symbolsOfFiles(graph, paths)).slice(0, 20).map((x) => x.qualname),
    checks: s.commands
      .filter((c) => c.kind === "test" || c.kind === "check")
      .slice(-8)
      .map((c) => ({ cmd: c.cmd, kind: c.kind, ok: c.ok, ts: c.ts, ...(c.total !== undefined ? { passed: c.passed, failed: c.failed, total: c.total } : {}) })),
    testedAfterLastEdit: code.length ? s.commands.some((c) => c.kind === "test" && c.ok && c.ts >= lastEdit) : null,
    known: known.map((n) => ({ slug: n.slug, kind: n.kind, title: n.title, status: n.status, changed: n.source === "note" && freshness(anchorStates(graph, n)) !== "current" })),
    written: written.map((n) => ({ slug: n.slug, kind: n.kind, title: n.title })),
    outcome: s.outcome,
    questions: questions.map((n) => ({ slug: n.slug, title: n.title })),
  };
}

const counts = (c: Handoff["checks"][number]): string => (c.total !== undefined ? ` (${c.passed} passed, ${c.failed} failed)` : "");

export function renderHandoff(h: Handoff): string {
  const s = h.session;
  const paths = h.edited.map((e) => e.path);
  const out = [
    `# Handoff: ${line(s.intent.split("\n")[0] ?? "", 90) || s.id}`,
    "",
    `From a ${s.agent} session (${s.id.slice(0, 8)})${s.branch ? ` on \`${s.branch}\`` : ""}${s.worktree ? ` in \`${s.worktree}\`` : ""}, ${s.state === "working" ? "still working" : `ended ${day(s.ended)}`}.`,
    "",
    "## What was asked",
    ...h.asked.map((p) => `- ${p}`),
    "",
    "## What changed",
    ...(h.edited.length ? [`${plural(h.edited.length, "file")} in ${h.areas.map((a) => `\`${a}\``).join(", ")}:`, ...h.edited.slice(0, 25).map((e) => `- \`${e.path}\` (${plural(e.count, "edit")})`)] : ["No edits through the edit tools."]),
    ...(h.symbols.length ? ["", `Symbols in those files: ${h.symbols.map((x) => `\`${x}\``).join(", ")}.`] : []),
    "",
    "## Checks",
    ...(h.checks.length ? h.checks.map((c) => `- ${c.ok ? "passed" : "FAILED"}: \`${line(c.cmd.split("\n")[0]!, 120)}\`${counts(c)}`) : ["- none run"]),
    `- ${h.testedAfterLastEdit === true ? "A test run passed after the last code edit." : h.testedAfterLastEdit === false ? "No passing test run after the last code edit." : h.edited.length ? "Only docs and config edited." : "Nothing edited."}`,
    "",
    "## What the team knows about these files",
    ...(h.known.length ? h.known.map((n) => `- ${n.kind}: ${n.title}${n.status === "proposed" ? " (proposed)" : ""}${n.changed ? " (its code changed since)" : ""}`) : ["- no notes on these files"]),
    ...(h.written.length ? ["", "Written in this session:", ...h.written.map((n) => `- ${n.kind}: ${n.title}`)] : []),
    "",
    "## Where it ended",
    h.outcome ? line(h.outcome, 1500) : "No final message.",
    "",
    "## Open questions",
    ...(h.questions.length ? h.questions.map((n) => `- ${n.title}`) : ["- none recorded"]),
    "",
    "## To continue",
    paths.length ? `Run \`sgx brief ${paths.slice(0, 5).join(" ")}\` for the notes, owners, callers and tests of these files, then \`sgx review\` before finishing.` : "Run \`sgx review\` to see the current change.",
    "",
  ];
  return out.join("\n");
}

export interface Digest {
  days: number;
  since: number;
  sessions: { agent: string; count: number; working: number; edited: number }[];
  commits: { total: number; agent: number; authors: string[] };
  areas: { key: string; commits: number; sessions: number }[];
  notesAdded: { kind: string; title: string; status: string; slug: string }[];
  questions: { title: string; slug: string }[];
  stale: { title: string; slug: string }[];
  reviews: { title: string; verdict: string; slug: string }[];
}

export function buildDigest(graph: Graph, atlas: Atlas, notes: Note[], sessions: SessionView[], reviews: SavedReview[], days = 7, now = Date.now()): Digest {
  const since = now - days * 86_400_000;
  const recent = sessions.filter((s) => s.ended >= since);
  const byAgent = new Map<string, { count: number; working: number; edited: number }>();
  for (const s of recent) {
    const a = byAgent.get(s.agent) ?? { count: 0, working: 0, edited: 0 };
    a.count++;
    if (s.state === "working") a.working++;
    a.edited += s.edited.length;
    byAgent.set(s.agent, a);
  }
  const commits = graph.stmt<{ sha: string; author_name: string; body: string }, [number]>("SELECT sha, author_name, body FROM commits WHERE author_ts >= ?").all(Math.floor(since / 1000));
  const commitFiles = graph.stmt<{ sha: string; path: string }, [number]>("SELECT cf.sha, cf.path FROM commit_files cf JOIN commits c ON c.sha = cf.sha WHERE c.author_ts >= ?").all(Math.floor(since / 1000));
  // A commit touching three files in one area is one commit there, not three.
  const areaShas = new Map<string, Set<string>>();
  for (const f of commitFiles) {
    const key = areaOf(f.path);
    if (!areaShas.has(key)) areaShas.set(key, new Set());
    areaShas.get(key)!.add(f.sha);
  }
  const areaCommits = new Map([...areaShas].map(([k, v]) => [k, v.size]));
  const areaSessions = new Map<string, number>();
  for (const s of recent) for (const a of new Set(s.edited.map((e) => areaOf(e.path)))) areaSessions.set(a, (areaSessions.get(a) ?? 0) + 1);
  const keys = new Set([...areaCommits.keys(), ...areaSessions.keys()].filter((k) => atlas.areas.some((a) => a.key === k)));
  const own = notes.filter((n) => n.source === "note");
  return {
    days,
    since,
    sessions: [...byAgent].map(([agent, v]) => ({ agent, ...v })).sort((a, b) => b.count - a.count),
    commits: { total: commits.length, agent: commits.filter((c) => /co-authored-by:[^\n]*(claude|codex|copilot)/i.test(c.body)).length, authors: [...new Set(commits.map((c) => c.author_name))] },
    areas: [...keys].map((key) => ({ key, commits: areaCommits.get(key) ?? 0, sessions: areaSessions.get(key) ?? 0 })).sort((a, b) => b.commits + 3 * b.sessions - (a.commits + 3 * a.sessions)).slice(0, 6),
    notesAdded: own.filter((n) => n.status !== "retired" && n.created && Date.parse(n.created) >= since - 86_400_000).map((n) => ({ kind: n.kind, title: n.title, status: n.status, slug: n.slug })),
    questions: own.filter((n) => n.kind === "question" && n.status !== "retired").map((n) => ({ title: n.title, slug: n.slug })),
    stale: own.filter((n) => n.status === "accepted" && freshness(anchorStates(graph, n)) !== "current").map((n) => ({ title: n.title, slug: n.slug })),
    reviews: reviews.filter((r) => Date.parse(r.created) >= since - 86_400_000).map((r) => ({ title: r.title, verdict: r.verdict, slug: r.slug })),
  };
}

export function renderDigest(d: Digest): string {
  const out = [`# The last ${plural(d.days, "day")} (since ${day(d.since)})`, ""];
  out.push("## Agent work");
  if (!d.sessions.length) out.push("No agent sessions.");
  for (const s of d.sessions) out.push(`- ${s.agent}: ${plural(s.count, "session")}${s.working ? `, ${s.working} working now` : ""}, ${plural(s.edited, "file")} edited`);
  out.push("", "## Commits", `${plural(d.commits.total, "commit")}${d.commits.total ? `, ${d.commits.agent} co-authored by an agent, by ${d.commits.authors.join(", ")}` : ""}.`);
  if (d.areas.length) out.push("", "## Busiest areas", ...d.areas.map((a) => `- \`${a.key}\`: ${plural(a.commits, "commit")}, ${plural(a.sessions, "agent session")}`));
  out.push("", "## Knowledge");
  out.push(d.notesAdded.length ? `${plural(d.notesAdded.length, "note")} added:` : "No notes added.");
  for (const n of d.notesAdded.slice(0, 15)) out.push(`- ${n.kind} (${n.status}): ${n.title}`);
  if (d.questions.length) out.push("", `Open questions for a person:`, ...d.questions.map((q) => `- ${q.title}`));
  if (d.stale.length) out.push("", "Accepted notes whose code changed (confirm or retire):", ...d.stale.map((q) => `- ${q.title}`));
  if (d.reviews.length) out.push("", "Reviews saved:", ...d.reviews.map((r) => `- ${r.verdict}: ${r.title}`));
  return `${out.join("\n")}\n`;
}

/** Busy areas with no notes: where the next note is most likely to save someone time. */
export function knowledgeGaps(atlas: Atlas, notes: Note[]): { key: string; purpose: string; commits90: number; sessions14: number }[] {
  const covered = new Set<string>();
  for (const n of notes) if (n.source === "note" && n.status !== "retired" && n.kind !== "concept") for (const a of n.anchors) covered.add(areaOf(a.path.endsWith("/") ? `${a.path}x` : a.path));
  return atlas.areas
    .filter((a) => !covered.has(a.key) && a.key !== "(root)" && a.commits90 + a.sessions14 > 0)
    .map((a) => ({ key: a.key, purpose: a.purpose, commits90: a.commits90, sessions14: a.sessions14 }))
    .sort((a, b) => b.commits90 + 5 * b.sessions14 - (a.commits90 + 5 * a.sessions14))
    .slice(0, 6);
}
