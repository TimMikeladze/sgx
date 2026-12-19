/**
 * The knowledge graph (docs/v2/graph.md): code, notes, documents, concepts, commits, people, pull
 * requests, saved reviews and agent sessions as one typed graph. Nothing is stored for it; every node
 * and edge is read at query time from the index, git history, GitHub sync, notes, reviews and
 * transcripts, so it is never out of date with them.
 */
import type { Graph } from "../db/graph.ts";
import { findSymbols } from "../index/search.ts";
import { areaOf } from "./area-key.ts";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { headerSummary, type Atlas } from "./areas.ts";
import { confidentTests } from "./review.ts";
import { words } from "./text.ts";
import { anchorCovers, anchorStates, freshness, NOTES_DIR, type Note } from "./notes.ts";
import type { SavedReview } from "./reviews.ts";
import type { SessionView } from "./sessions.ts";

export type Kind = "area" | "file" | "symbol" | "note" | "doc" | "concept" | "commit" | "person" | "pr" | "review" | "session";
export type Band = "knowledge" | "code" | "history" | "work";

export const BAND_OF: Record<Kind, Band> = {
  note: "knowledge",
  doc: "knowledge",
  concept: "knowledge",
  area: "code",
  file: "code",
  symbol: "code",
  commit: "history",
  person: "history",
  pr: "history",
  review: "history",
  session: "work",
};

export interface GNode {
  id: string;
  kind: Kind;
  label: string;
  sub: string;
  ts?: number;
  tone?: "ok" | "warn" | "bad" | "acc";
}

export interface GEdge {
  from: string;
  to: string;
  rel: string;
  inferred?: boolean;
}

export interface Group {
  key: string;
  /** The relation as a phrase about the focus: "Commits that changed it". */
  title: string;
  band: Band;
  ids: string[];
  total: number;
  /** Per-node detail of the relation: "+12 −3", "owns 41%", "changed since written". */
  labels: Record<string, string>;
  inferred?: boolean;
}

export interface Neighbourhood {
  focus: GNode;
  detail: Record<string, unknown>;
  groups: Group[];
  nodes: Record<string, GNode>;
  /** Edges among the neighbours, so the drawing shows which commit came from which session. */
  links: GEdge[];
}

export interface GraphCtx {
  graph: Graph;
  notes: Note[];
  reviews: SavedReview[];
  sessions: SessionView[];
  atlas: Atlas;
}

const CAP = 8;
const MIN_CONFIDENCE = 0.9;
const toMs = (ts: number): number => (ts > 0 && ts < 1e12 ? ts * 1000 : ts);
const plural = (n: number, w: string): string => `${n} ${w}${n === 1 ? "" : "s"}`;
const short = (s: string, n = 90): string => {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

interface CommitRow {
  sha: string;
  subject: string;
  body: string;
  author_name: string;
  author_email: string;
  author_ts: number;
}

interface SymRow {
  id: number;
  handle: string;
  kind: string;
  qualname: string;
  path: string;
  line: number;
  end: number;
  signature: string;
  doc: string;
  exported: number;
}

const SYM_COLS = "s.id, s.handle, s.kind, s.qualname, f.path, s.start_line AS line, s.end_line AS end, s.signature, s.doc, s.exported";
const NOISE_KINDS = "('key','section','element','selector','property')";

/** Agents sign their commits with a `Co-Authored-By` trailer; that makes them people in the graph too. */
export function coAuthors(body: string): { id: string; name: string; agent: boolean }[] {
  const out: { id: string; name: string; agent: boolean }[] = [];
  for (const m of body.matchAll(/^co-authored-by:\s*(.+?)\s*<([^>]+)>/gim)) {
    const name = m[1]!.trim();
    const email = m[2]!.trim().toLowerCase();
    const agent = /noreply@anthropic\.com|openai|copilot|cursor/.test(email) || /\b(claude|codex|copilot|cursor|gemini)\b/i.test(name);
    const id = agent ? `person:agent:${(/\b(claude|codex|copilot|cursor|gemini)\b/i.exec(name)?.[1] ?? name.split(/\s+/)[0]!).toLowerCase()}` : `person:${email}`;
    if (!out.some((o) => o.id === id)) out.push({ id, name: agent ? agentLabel(id) : name, agent });
  }
  return out;
}

const agentLabel = (id: string): string => {
  const a = id.replace(/^person:agent:/, "");
  return a === "claude" ? "Claude (agent)" : a === "codex" ? "Codex (agent)" : `${a[0]!.toUpperCase()}${a.slice(1)} (agent)`;
};

class Builder {
  /** `full` lifts the per-group caps, for a reader who asked to see everything. */
  constructor(private readonly full = false) {}
  readonly nodes: Record<string, GNode> = {};
  readonly groups: Group[] = [];
  add(n: GNode): string {
    this.nodes[n.id] ??= n;
    return n.id;
  }
  group(key: string, title: string, items: { node: GNode; label?: string }[], opts: { total?: number; cap?: number; inferred?: boolean; band?: Band } = {}): void {
    if (!items.length) return;
    const seen = new Set<string>();
    const unique = items.filter((i) => !seen.has(i.node.id) && seen.add(i.node.id));
    const kept = unique.slice(0, this.full ? 200 : (opts.cap ?? CAP));
    const labels: Record<string, string> = {};
    for (const i of kept) {
      this.add(i.node);
      if (i.label) labels[i.node.id] = i.label;
    }
    this.groups.push({ key, title, band: opts.band ?? BAND_OF[kept[0]!.node.kind], ids: kept.map((i) => i.node.id), total: opts.total ?? unique.length, labels, ...(opts.inferred ? { inferred: true } : {}) });
  }
}

/** Read access to everything the graph joins, with the node constructors. One per request. */
export class GraphView {
  private readonly purposes: Map<string, string>;
  private readonly authorNames: Map<string, string>;
  private hasGithub: boolean;
  constructor(readonly c: GraphCtx) {
    this.purposes = new Map(c.atlas.areas.map((a) => [a.key, a.purpose]));
    this.authorNames = new Map(this.db<{ email: string; name: string }>("SELECT email, name FROM authors").map((r) => [r.email, r.name]));
    this.hasGithub = (this.one<{ n: number }>("SELECT COUNT(*) AS n FROM gh_pulls")?.n ?? 0) > 0;
  }

  private db<T>(sql: string, ...args: (string | number)[]): T[] {
    return this.c.graph.stmt<T, (string | number)[]>(sql).all(...args);
  }
  private one<T>(sql: string, ...args: (string | number)[]): T | undefined {
    return this.c.graph.stmt<T, (string | number)[]>(sql).get(...args) ?? undefined;
  }

  // -- nodes

  area(key: string): GNode {
    return { id: `area:${key}`, kind: "area", label: key, sub: short(this.purposes.get(key) || "no description yet") };
  }
  file(path: string): GNode {
    return { id: `file:${path}`, kind: "file", label: path, sub: areaOf(path) };
  }
  symbol(s: Pick<SymRow, "path" | "qualname" | "kind" | "line">): GNode {
    return { id: `sym:${s.path}#${s.qualname}`, kind: "symbol", label: s.qualname, sub: `${s.kind} in ${s.path.split("/").pop()}:${s.line}` };
  }
  note(n: Note): GNode {
    if (n.source === "doc") return this.doc(n.file, n.title);
    const f = freshness(anchorStates(this.c.graph, n));
    return { id: `note:${n.slug}`, kind: "note", label: n.title, sub: `${n.kind}, ${n.status}${f === "current" ? "" : `, code ${f === "changed" ? "changed since" : "gone"}`}`, ...(f !== "current" ? { tone: "warn" as const } : n.kind === "question" ? { tone: "bad" as const } : {}) };
  }
  doc(path: string, title?: string): GNode {
    return { id: `doc:${path}`, kind: "doc", label: title || path, sub: path };
  }
  commit(r: CommitRow): GNode {
    const name = r.author_name || this.authorNames.get(r.author_email) || r.author_email;
    const agents = coAuthors(r.body).filter((a) => a.agent).map((a) => a.name.replace(" (agent)", ""));
    return { id: `commit:${r.sha}`, kind: "commit", label: r.subject || r.sha.slice(0, 7), sub: `${r.sha.slice(0, 7)} by ${name}${agents.length ? ` with ${agents.join(", ")}` : ""}`, ts: toMs(r.author_ts) };
  }
  person(email: string): GNode {
    if (email.startsWith("agent:")) return { id: `person:${email}`, kind: "person", label: agentLabel(`person:${email}`), sub: "coding agent" };
    if (email.startsWith("gh:")) return { id: `person:${email}`, kind: "person", label: email.slice(3), sub: "GitHub" };
    return { id: `person:${email}`, kind: "person", label: this.authorNames.get(email) || email.split("@")[0]!, sub: email };
  }
  session(s: SessionView): GNode {
    return { id: `session:${s.id}`, kind: "session", label: short(s.intent || "no prompt recorded", 80), sub: `${s.agent}${s.branch ? ` on ${s.branch}` : ""}`, ts: s.ended, ...(s.state === "working" ? { tone: "ok" as const } : {}) };
  }
  review(r: SavedReview): GNode {
    return { id: `review:${r.slug}`, kind: "review", label: r.title, sub: `${r.verdict} by ${r.by.replace(/\s+\d{4}-\d{2}-\d{2}$/, "")}`, ts: Date.parse(r.created) || 0, ...(r.verdict === "changes" ? { tone: "warn" as const } : r.verdict === "approved" ? { tone: "ok" as const } : {}) };
  }
  pr(r: { number: number; title: string; state: string; updated_ts: number }): GNode {
    return { id: `pr:${r.number}`, kind: "pr", label: `#${r.number} ${r.title}`, sub: r.state, ts: toMs(r.updated_ts) };
  }
  concept(name: string, detail = ""): GNode {
    return { id: `concept:${name}`, kind: "concept", label: name, sub: short(detail || "concept from enrichment") };
  }

  // -- lookups

  symRow(path: string, qualname: string): SymRow | undefined {
    return this.one<SymRow>(`SELECT ${SYM_COLS} FROM symbols s JOIN files f ON f.id = s.file_id WHERE f.path = ? AND s.qualname = ? ORDER BY s.start_line LIMIT 1`, path, qualname);
  }
  commitRow(sha: string): CommitRow | undefined {
    return this.one<CommitRow>("SELECT sha, subject, body, author_name, author_email, author_ts FROM commits WHERE sha = ? OR substr(sha, 1, length(?)) = ? ORDER BY author_ts DESC LIMIT 1", sha, sha, sha);
  }
  commitsOf(path: string, prefix = false): (CommitRow & { insertions: number; deletions: number })[] {
    const where = prefix ? "cf.path = ?1 OR substr(cf.path, 1, length(?1) + 1) = ?1 || '/'" : "cf.path = ?1";
    return this.db<CommitRow & { insertions: number; deletions: number }>(
      `SELECT c.sha, c.subject, c.body, c.author_name, c.author_email, c.author_ts, SUM(cf.insertions) AS insertions, SUM(cf.deletions) AS deletions
       FROM commit_files cf JOIN commits c ON c.sha = cf.sha WHERE ${where} GROUP BY c.sha ORDER BY c.author_ts DESC LIMIT 60`,
      path,
    );
  }
  commitsOfSymbol(handle: string): CommitRow[] {
    return this.db<CommitRow>(
      `SELECT DISTINCT c.sha, c.subject, c.body, c.author_name, c.author_email, c.author_ts
       FROM recall_links l JOIN recall_docs d ON d.id = l.doc JOIN commits c ON c.sha = d.ref
       WHERE d.kind = 'commit' AND l.handle = ? ORDER BY c.author_ts DESC LIMIT 60`,
      handle,
    );
  }
  likelyCommits(s: SessionView): CommitRow[] {
    if (!s.edited.length || !s.started) return [];
    const edited = new Set(s.edited.map((e) => e.path));
    const rows = this.db<CommitRow>("SELECT sha, subject, body, author_name, author_email, author_ts FROM commits WHERE author_ts BETWEEN ? AND ?", Math.floor(s.started / 1000) - 60, Math.floor(s.ended / 1000) + 15 * 60);
    return rows.filter((r) => this.db<{ path: string }>("SELECT path FROM commit_files WHERE sha = ?", r.sha).some((f) => edited.has(f.path)));
  }
  sessionsLikelyMaking(sha: string): SessionView[] {
    const r = this.commitRow(sha);
    if (!r) return [];
    const ts = toMs(r.author_ts);
    const files = new Set(this.db<{ path: string }>("SELECT path FROM commit_files WHERE sha = ?", r.sha).map((f) => f.path));
    return this.c.sessions.filter((s) => s.started && ts >= s.started - 60_000 && ts <= s.ended + 15 * 60_000 && s.edited.some((e) => files.has(e.path)));
  }
  areaExists(key: string): boolean {
    return this.purposes.has(key);
  }
  fileExists(path: string): boolean {
    return !!this.one("SELECT 1 FROM files WHERE path = ?", path);
  }
  get github(): boolean {
    return this.hasGithub;
  }

  // -- neighbourhoods

  neighbourhood(id: string, opts: { full?: boolean } = {}): Neighbourhood | null {
    const [kind, ...rest] = id.split(":");
    const key = rest.join(":");
    const b = new Builder(opts.full);
    let focus: GNode | undefined;
    let detail: Record<string, unknown> = {};
    switch (kind) {
      case "area":
        if (!this.areaExists(key)) return null;
        focus = this.area(key);
        detail = this.areaHood(b, key);
        break;
      case "file":
        if (!this.fileExists(key)) return null;
        focus = this.file(key);
        detail = this.fileHood(b, key);
        break;
      case "sym": {
        const at = key.lastIndexOf("#");
        const row = at > 0 ? this.symRow(key.slice(0, at), key.slice(at + 1)) : undefined;
        if (!row) return null;
        focus = this.symbol(row);
        detail = this.symbolHood(b, row);
        break;
      }
      case "note": {
        const n = this.c.notes.find((x) => x.slug === key && x.source === "note");
        if (!n) return null;
        focus = this.note(n);
        detail = this.noteHood(b, n);
        break;
      }
      case "doc": {
        const d = this.c.notes.find((x) => x.source === "doc" && x.file === key);
        if (!d && !this.fileExists(key)) return null;
        focus = this.doc(key, d?.title);
        detail = this.docHood(b, key, d);
        break;
      }
      case "commit": {
        const r = this.commitRow(key);
        if (!r) return null;
        focus = this.commit(r);
        detail = this.commitHood(b, r);
        break;
      }
      case "person":
        focus = this.person(key);
        detail = this.personHood(b, key);
        break;
      case "session": {
        const s = this.c.sessions.find((x) => x.id === key);
        if (!s) return null;
        focus = this.session(s);
        detail = this.sessionHood(b, s);
        break;
      }
      case "review": {
        const r = this.c.reviews.find((x) => x.slug === key);
        if (!r) return null;
        focus = this.review(r);
        detail = this.reviewHood(b, r);
        break;
      }
      case "pr": {
        const r = this.one<{ number: number; title: string; body: string; state: string; author: string; url: string; review_decision: string; updated_ts: number; additions: number; deletions: number }>("SELECT * FROM gh_pulls WHERE number = ?", Number(key));
        if (!r) return null;
        focus = this.pr(r);
        detail = this.prHood(b, r);
        break;
      }
      case "concept": {
        const r = this.one<{ name: string; detail: string }>("SELECT name, detail FROM concepts WHERE name = ?", key);
        if (!r) return null;
        focus = this.concept(r.name, r.detail);
        detail = { name: r.name, detail: r.detail };
        b.group("judged", "Code judged into it", this.db<SymRow>(`SELECT ${SYM_COLS} FROM symbol_concepts sc JOIN symbols s ON s.id = sc.symbol_id JOIN files f ON f.id = s.file_id WHERE sc.concept = ? ORDER BY sc.confidence DESC LIMIT 40`, key).map((s) => ({ node: this.symbol(s) })));
        break;
      }
      default:
        return null;
    }
    const nodes = { ...b.nodes };
    delete nodes[focus.id];
    return { focus, detail, groups: b.groups, nodes, links: this.linksAmong(Object.keys(nodes)) };
  }

  private notesOn(match: (n: Note) => boolean): { node: GNode; label?: string }[] {
    return this.c.notes.filter((n) => n.status !== "retired" && match(n)).map((n) => ({ node: this.note(n), ...(n.source === "doc" ? { label: "document" } : {}) }));
  }

  private commitItems(rows: (CommitRow & { insertions?: number; deletions?: number })[]): { node: GNode; label?: string }[] {
    return rows.map((r) => ({ node: this.commit(r), ...(r.insertions !== undefined ? { label: `+${r.insertions} −${r.deletions ?? 0}` } : {}) }));
  }

  /** `of` names what the rows are about: a symbol with no commits of its own shows its file's, and says so. */
  private historyGroups(b: Builder, rows: (CommitRow & { insertions?: number; deletions?: number })[], ownersOf: string | null, prefix = false, of = "it"): void {
    b.group("commits", `Commits that changed ${of}`, this.commitItems(rows), { cap: 10 });
    const agents = new Map<string, number>();
    for (const r of rows) for (const a of coAuthors(r.body)) if (a.agent) agents.set(a.id, (agents.get(a.id) ?? 0) + 1);
    if (ownersOf === null) {
      const authors = new Map<string, number>();
      for (const r of rows) authors.set(r.author_email, (authors.get(r.author_email) ?? 0) + 1);
      b.group("people", `People who changed ${of}`, [
        ...[...authors].sort((x, y) => y[1] - x[1]).map(([email, n]) => ({ node: this.person(email), label: `${n} commit${n === 1 ? "" : "s"}` })),
        ...[...agents].map(([id, n]) => ({ node: this.person(id.replace(/^person:/, "")), label: `co-authored ${n}` })),
      ]);
    } else {
      const where = prefix ? "path = ?1 OR substr(path, 1, length(?1) + 1) = ?1 || '/'" : "path = ?1";
      const owners = this.db<{ email: string; commits: number }>(`SELECT email, SUM(commits) AS commits FROM file_owners WHERE ${where} GROUP BY email ORDER BY commits DESC LIMIT 6`, ownersOf);
      const total = owners.reduce((s, o) => s + o.commits, 0) || 1;
      b.group("people", "People who changed it", [
        ...owners.map((o) => ({ node: this.person(o.email), label: `${Math.round((o.commits / total) * 100)}% of commits` })),
        ...[...agents].map(([id, n]) => ({ node: this.person(id.replace(/^person:/, "")), label: `co-authored ${n}` })),
      ]);
    }
  }

  private reviewGroups(b: Builder, covers: (r: SavedReview) => boolean, prPaths: string[] | null, prefix = false): void {
    b.group("reviews", "Reviews that covered it", this.c.reviews.filter(covers).map((r) => ({ node: this.review(r), label: r.verdict })));
    if (this.hasGithub && prPaths) {
      const where = prefix ? "pf.path = ?1 OR substr(pf.path, 1, length(?1) + 1) = ?1 || '/'" : "pf.path = ?1";
      const prs = prPaths.flatMap((p) => this.db<{ number: number; title: string; state: string; updated_ts: number; additions: number; deletions: number }>(`SELECT DISTINCT p.number, p.title, p.state, p.updated_ts, pf.additions, pf.deletions FROM gh_pull_files pf JOIN gh_pulls p ON p.number = pf.number WHERE ${where} ORDER BY p.updated_ts DESC LIMIT 20`, p));
      b.group("prs", "Pull requests that changed it", prs.map((p) => ({ node: this.pr(p), label: `${p.state}, +${p.additions} −${p.deletions}` })));
    }
  }

  private areaHood(b: Builder, key: string): Record<string, unknown> {
    const a = this.c.atlas.areas.find((x) => x.key === key)!;
    const inArea = (p: string) => areaOf(p) === key;
    const files = this.db<{ path: string; loc: number; n: number }>(
      `SELECT f.path, f.loc, (SELECT COUNT(*) FROM imports i WHERE i.target_file_id = f.id) AS n FROM files f
       WHERE f.path = ?1 OR substr(f.path, 1, length(?1) + 1) = ?1 || '/' ORDER BY n DESC, f.loc DESC`,
      key === "(root)" ? "" : key,
    ).filter((f) => inArea(f.path));
    b.group("files", "Files in it", files.map((f) => ({ node: this.file(f.path), label: f.n ? `imported ${f.n}×` : `${f.loc} lines` })), { cap: 10 });
    const out = this.c.atlas.edges.filter((e) => e.from === key).sort((x, y) => y.count - x.count);
    const inc = this.c.atlas.edges.filter((e) => e.to === key).sort((x, y) => y.count - x.count);
    b.group("uses", "Areas it imports", out.map((e) => ({ node: this.area(e.to), label: plural(e.count, "import") })), { cap: 6 });
    b.group("used-by", "Areas that import it", inc.map((e) => ({ node: this.area(e.from), label: plural(e.count, "import") })), { cap: 6 });
    b.group("notes", "Notes and documents about it", this.notesOn((n) => n.anchors.some((an) => an.path.replace(/\/+$/, "") === key || inArea(an.path.replace(/\/+$/, "")))));
    this.historyGroups(b, this.commitsOf(key, true), key, true);
    this.reviewGroups(b, (r) => r.areas.includes(key), [key], true);
    b.group("sessions", "Agent sessions that edited it", this.c.sessions.filter((s) => s.edited.some((e) => inArea(e.path))).map((s) => ({ node: this.session(s), label: plural(s.edited.filter((e) => inArea(e.path)).length, "file") })));
    return { purpose: a.purpose, purposeFrom: a.purposeFrom, files: a.files, lines: a.lines, commits90: a.commits90, owners: a.owners, tour: a.tour };
  }

  private fileHood(b: Builder, path: string): Record<string, unknown> {
    const f = this.one<{ id: number; loc: number; lang: string }>("SELECT id, loc, lang FROM files WHERE path = ?", path)!;
    b.group("area", "Area", [{ node: this.area(areaOf(path)) }]);
    const syms = this.db<SymRow & { callers: number }>(
      `SELECT ${SYM_COLS}, (SELECT COUNT(*) FROM edges e WHERE e.dst = s.id AND e.kind = 'calls' AND e.confidence >= ${MIN_CONFIDENCE}) AS callers
       FROM symbols s JOIN files f ON f.id = s.file_id LEFT JOIN symbols p ON p.id = s.parent_id
       WHERE s.file_id = ? AND (s.parent_id IS NULL OR p.kind = 'module') AND s.kind != 'module' AND s.kind NOT IN ${NOISE_KINDS}
       ORDER BY callers DESC, s.exported DESC, s.start_line`,
      f.id,
    );
    b.group("symbols", "What it defines", syms.map((s) => ({ node: this.symbol(s), label: s.callers ? plural(s.callers, "caller") : s.exported ? "exported" : "" })), { cap: 10 });
    const imports = this.db<{ path: string }>("SELECT DISTINCT t.path FROM imports i JOIN files t ON t.id = i.target_file_id WHERE i.file_id = ?", f.id);
    const importers = this.db<{ path: string }>("SELECT DISTINCT s.path FROM imports i JOIN files s ON s.id = i.file_id WHERE i.target_file_id = ?", f.id);
    const tests = confidentTests(this.c.graph, syms.map((x) => x.handle)).filter((t) => t !== path);
    b.group("tests", "Tests that reach it", tests.map((t) => ({ node: this.file(t) })), { cap: 6 });
    b.group("imports", "Files it imports", imports.map((r) => ({ node: this.file(r.path) })), { cap: 6 });
    b.group("imported-by", "Files that import it", importers.map((r) => ({ node: this.file(r.path) })), { cap: 6 });
    b.group("notes", "Notes and documents about it", this.notesOn((n) => n.anchors.some((a) => anchorCovers(a, path))));
    const docs = this.db<{ path: string; title: string }>("SELECT DISTINCT d.path, coalesce(m.title, '') AS title FROM doc_links l JOIN files d ON d.id = l.file_id LEFT JOIN doc_meta m ON m.file_id = d.id WHERE l.path = ?", path);
    b.group("docs", "Documents that link to it", docs.map((d) => ({ node: this.doc(d.path, d.title) })));
    this.historyGroups(b, this.commitsOf(path), path);
    const co = this.db<{ path: string; support: number; count: number }>(
      `SELECT CASE WHEN c.file_a = ?1 THEN fb.path ELSE fa.path END AS path, c.support, c.count FROM cochange c
       JOIN files fa ON fa.id = c.file_a JOIN files fb ON fb.id = c.file_b WHERE c.file_a = ?1 OR c.file_b = ?1 ORDER BY c.support DESC LIMIT 8`,
      f.id,
    );
    b.group("cochange", "Files that change with it", co.map((r) => ({ node: this.file(r.path), label: `${r.count} commits together` })), { band: "history", inferred: true, cap: 5 });
    this.reviewGroups(b, (r) => r.files.includes(path), [path]);
    b.group("edited-by", "Agent sessions that edited it", this.c.sessions.filter((s) => s.edited.some((e) => e.path === path)).map((s) => ({ node: this.session(s), label: plural(s.edited.find((e) => e.path === path)!.count, "edit") })));
    b.group("read-by", "Agent sessions that read it", this.c.sessions.filter((s) => s.read.some((r) => r.path === path) && !s.edited.some((e) => e.path === path)).map((s) => ({ node: this.session(s), label: `read ${s.read.find((r) => r.path === path)!.count}×` })));
    let summary = "";
    try {
      summary = headerSummary(readFileSync(join(this.c.graph.root, path), "utf8").slice(0, 4000));
    } catch {
      // deleted since the index last saw it
    }
    return { path, lines: f.loc, lang: f.lang, summary, symbols: syms.length, tests: tests.length };
  }

  private symbolHood(b: Builder, s: SymRow): Record<string, unknown> {
    b.group("file", "Defined in", [{ node: this.file(s.path) }]);
    const callers = this.db<SymRow>(`SELECT DISTINCT ${SYM_COLS} FROM edges e JOIN symbols s ON s.id = e.src JOIN files f ON f.id = s.file_id WHERE e.dst = ? AND e.kind IN ('calls','references') AND e.confidence >= ${MIN_CONFIDENCE} AND s.kind != 'module'`, s.id);
    const callees = this.db<SymRow>(`SELECT DISTINCT ${SYM_COLS} FROM edges e JOIN symbols s ON s.id = e.dst JOIN files f ON f.id = s.file_id WHERE e.src = ? AND e.kind = 'calls' AND e.confidence >= ${MIN_CONFIDENCE}`, s.id);
    b.group("callers", "Called by", callers.map((c) => ({ node: this.symbol(c), label: c.path === s.path ? "same file" : areaOf(c.path) })), { cap: 10 });
    // Top-level scripts have no enclosing function. Keep tentative name matches
    // separate from resolved callers, especially for overloaded names.
    const refs = this.db<{ path: string; line: number }>(
      `SELECT f.path, min(r.line) AS line FROM refs r JOIN files f ON f.id = r.file_id
       LEFT JOIN symbols parent ON parent.id = r.from_symbol_id
       WHERE r.name = (SELECT name FROM symbols WHERE id = ?) AND r.kind IN ('call','reference')
       AND (parent.id IS NULL OR parent.kind = 'module') GROUP BY f.path ORDER BY f.path`, s.id);
    b.group("topLevel", "Possible top-level references", refs.map(r => ({ node: this.file(r.path), label: "line " + r.line })), { inferred: true });
    b.group("callees", "Calls", callees.map((c) => ({ node: this.symbol(c) })), { cap: 8 });
    const tests = this.db<{ path: string }>(`SELECT DISTINCT f.path FROM edges e JOIN symbols t ON t.id = e.src JOIN files f ON f.id = t.file_id WHERE e.kind = 'tests' AND e.dst = ? AND e.confidence >= ${MIN_CONFIDENCE}`, s.id);
    b.group("tests", "Tests that reach it", tests.map((t) => ({ node: this.file(t.path) })), { cap: 6 });
    b.group("notes", "Notes about it", this.notesOn((n) => n.anchors.some((a) => (a.qualname ? a.path === s.path && a.qualname === s.qualname : anchorCovers(a, s.path)))));
    const concepts = this.db<{ concept: string; confidence: number }>("SELECT concept, confidence FROM symbol_concepts WHERE symbol_id = ? ORDER BY confidence DESC", s.id);
    b.group("concepts", "Concepts it was judged into", concepts.map((c) => ({ node: this.concept(c.concept), label: `${Math.round(c.confidence * 100)}%` })));
    const commits = this.commitsOfSymbol(s.handle);
    this.historyGroups(b, commits.length ? commits : this.commitsOf(s.path), null, false, commits.length ? "it" : "its file");
    b.group("sessions", "Agent sessions that edited its file", this.c.sessions.filter((x) => x.edited.some((e) => e.path === s.path)).map((x) => ({ node: this.session(x) })), { inferred: true });
    return { qualname: s.qualname, kind: s.kind, path: s.path, line: s.line, end: s.end, signature: s.signature, doc: s.doc, exported: !!s.exported, commitsFrom: commits.length ? "symbol" : "file" };
  }

  private noteHood(b: Builder, n: Note): Record<string, unknown> {
    const states = anchorStates(this.c.graph, n);
    const targets = states.map((st) => {
      const a = st.anchor;
      const label = st.state === "current" ? "unchanged" : st.state === "changed" ? "changed since written" : st.movedTo ? `moved to ${st.movedTo}` : "gone";
      if (a.qualname) {
        const row = this.symRow(a.path, a.qualname);
        return { node: row ? this.symbol(row) : { id: `sym:${a.path}#${a.qualname}`, kind: "symbol" as const, label: a.qualname, sub: a.path, tone: "bad" as const }, label };
      }
      const dir = a.path.replace(/\/+$/, "");
      return { node: this.areaExists(dir) ? this.area(dir) : this.fileExists(dir) ? this.file(dir) : { id: `file:${dir}`, kind: "file" as const, label: dir, sub: "pattern" }, label };
    });
    b.group("anchors", "Anchored to", targets);
    const sup = this.c.notes.filter((x) => x.slug === n.supersedes || x.supersedes === n.slug);
    b.group("supersedes", "Replaces or replaced by", sup.map((x) => ({ node: this.note(x), label: x.slug === n.supersedes ? "replaces" : "replaced by" })));
    const anchoredPaths = new Set(n.anchors.map((a) => a.path));
    b.group("related", "Other notes on the same code", this.notesOn((x) => x.slug !== n.slug && x.source === "note" && x.anchors.some((a) => anchoredPaths.has(a.path))));
    this.historyGroups(b, this.commitsOf(n.file), null);
    b.group("reviews", "Reviews that checked it", this.c.reviews.filter((r) => r.notes.includes(n.slug)).map((r) => ({ node: this.review(r), label: r.verdict })));
    b.group("wrote", "Agent sessions that wrote it", this.c.sessions.filter((s) => s.edited.some((e) => e.path === n.file) || (n.by && s.id.startsWith(n.by.split(" ")[1] ?? "\0"))).map((s) => ({ node: this.session(s) })));
    return { ...n, freshness: freshness(states), anchorStates: states };
  }

  private docHood(b: Builder, path: string, d: Note | undefined): Record<string, unknown> {
    if (d) b.group("covers", "What it covers", d.anchors.map((a) => {
      const dir = a.path.replace(/\/+$/, "");
      return { node: this.areaExists(dir) ? this.area(dir) : this.fileExists(dir) ? this.file(dir) : { id: `file:${dir}`, kind: "file" as const, label: a.path, sub: "pattern" } };
    }));
    const links = this.db<{ path: string; symbol: string | null }>("SELECT l.path, l.symbol FROM doc_links l JOIN files d ON d.id = l.file_id WHERE d.path = ?", path);
    b.group("links", "Code it links to", links.filter((l) => this.fileExists(l.path)).map((l) => ({ node: this.file(l.path) })), { cap: 10 });
    this.historyGroups(b, this.commitsOf(path), path);
    return { path, title: d?.title ?? path, description: d?.body ?? "" };
  }

  private commitHood(b: Builder, r: CommitRow): Record<string, unknown> {
    const files = this.db<{ path: string; status: string; insertions: number; deletions: number }>("SELECT path, status, insertions, deletions FROM commit_files WHERE sha = ? ORDER BY insertions + deletions DESC", r.sha);
    const code = files.filter((f) => !f.path.startsWith(`${NOTES_DIR}/`));
    b.group("files", "Files it changed", code.map((f) => ({ node: this.file(f.path), label: `+${f.insertions} −${f.deletions}${f.status === "A" ? ", added" : f.status === "D" ? ", deleted" : ""}` })), { cap: 10 });
    const areas = new Map<string, number>();
    for (const f of code) areas.set(areaOf(f.path), (areas.get(areaOf(f.path)) ?? 0) + 1);
    b.group("areas", "Areas it touched", [...areas].filter(([k]) => this.areaExists(k)).sort((a, b2) => b2[1] - a[1]).map(([k, n]) => ({ node: this.area(k), label: plural(n, "file") })));
    const syms = this.db<SymRow>(
      `SELECT DISTINCT ${SYM_COLS} FROM recall_links l JOIN recall_docs d ON d.id = l.doc JOIN symbols s ON s.handle = l.handle JOIN files f ON f.id = s.file_id
       WHERE d.kind = 'commit' AND d.ref = ? AND s.kind NOT IN ${NOISE_KINDS} AND s.kind != 'module'`,
      r.sha,
    );
    b.group("symbols", "Symbols it changed", syms.map((s) => ({ node: this.symbol(s) })), { cap: 10 });
    b.group("notes", "Notes it added or changed", this.c.notes.filter((n) => files.some((f) => f.path === n.file)).map((n) => ({ node: this.note(n) })));
    const people = [{ node: this.person(r.author_email), label: "author" }, ...coAuthors(r.body).map((a) => ({ node: this.person(a.id.replace(/^person:/, "")), label: "co-author" }))];
    b.group("people", "Who wrote it", people);
    b.group("reviews", "Reviews of it", this.c.reviews.filter((x) => x.head && r.sha.startsWith(x.head)).map((x) => ({ node: this.review(x), label: x.verdict })));
    b.group("sessions", "Agent sessions it likely came from", this.sessionsLikelyMaking(r.sha).map((s) => ({ node: this.session(s), label: s.commands.some((c) => /\bgit\s+commit\b/.test(c.cmd)) ? "ran git commit" : "edited these files" })), { inferred: true });
    return { sha: r.sha, subject: r.subject, body: r.body, author: r.author_name, email: r.author_email, ts: toMs(r.author_ts), files: files.slice(0, 60), coAuthors: coAuthors(r.body) };
  }

  private personHood(b: Builder, key: string): Record<string, unknown> {
    if (key.startsWith("agent:")) {
      const agent = key.slice(6);
      const rows = this.db<CommitRow>("SELECT sha, subject, body, author_name, author_email, author_ts FROM commits WHERE body LIKE ? ORDER BY author_ts DESC LIMIT 60", `%Co-Authored-By: ${agent}%`).filter((r) => coAuthors(r.body).some((a) => a.id === `person:${key}`));
      const total = this.db<{ body: string }>("SELECT body FROM commits WHERE body LIKE ?", `%Co-Authored-By: ${agent}%`).filter((r) => coAuthors(r.body).some((a) => a.id === `person:${key}`)).length;
      b.group("commits", "Commits it co-authored", this.commitItems(rows), { cap: 10, total });
      const sessions = this.c.sessions.filter((s) => s.agent === agent);
      b.group("sessions", "Its sessions in this repository", sessions.map((s) => ({ node: this.session(s), label: s.edited.length ? `${plural(s.edited.length, "file")} edited` : "no edits" })), { cap: 10 });
      const areas = new Map<string, number>();
      for (const s of sessions) for (const e of s.edited) areas.set(areaOf(e.path), (areas.get(areaOf(e.path)) ?? 0) + 1);
      b.group("areas", "Areas it edited", [...areas].filter(([k]) => this.areaExists(k)).sort((a, c) => c[1] - a[1]).map(([k, n]) => ({ node: this.area(k), label: plural(n, "edit") })));
      b.group("notes", "Notes it wrote", this.c.notes.filter((n) => n.by.toLowerCase().startsWith(agent)).map((n) => ({ node: this.note(n) })));
      return { agent, sessions: sessions.length, commits: total };
    }
    if (key.startsWith("gh:")) {
      const login = key.slice(3);
      if (this.hasGithub) {
        b.group("authored", "Pull requests opened", this.db<{ number: number; title: string; state: string; updated_ts: number }>("SELECT number, title, state, updated_ts FROM gh_pulls WHERE author = ? ORDER BY updated_ts DESC", login).map((p) => ({ node: this.pr(p) })));
        b.group("reviewed", "Pull requests reviewed", this.db<{ number: number; title: string; state: string; updated_ts: number; rstate: string }>("SELECT p.number, p.title, p.state, p.updated_ts, r.state AS rstate FROM gh_reviews r JOIN gh_pulls p ON p.number = r.number WHERE r.author = ? ORDER BY r.submitted_ts DESC", login).map((p) => ({ node: this.pr(p), label: p.rstate.toLowerCase().replaceAll("_", " ") })));
      }
      return { login };
    }
    const rows = this.db<CommitRow>("SELECT sha, subject, body, author_name, author_email, author_ts FROM commits WHERE author_email = ? ORDER BY author_ts DESC LIMIT 60", key);
    const a = this.one<{ name: string; commits: number; first_ts: number; last_ts: number; insertions: number; deletions: number }>("SELECT name, commits, first_ts, last_ts, insertions, deletions FROM authors WHERE email = ?", key);
    b.group("commits", "Commits", this.commitItems(rows), { cap: 10, total: a?.commits ?? rows.length });
    const owned = this.db<{ path: string; commits: number }>("SELECT path, commits FROM file_owners WHERE email = ? ORDER BY commits DESC LIMIT 40", key);
    b.group("files", "Files they changed most", owned.map((o) => ({ node: this.file(o.path), label: `${o.commits} commits` })), { cap: 8 });
    const areas = new Map<string, number>();
    for (const o of owned) areas.set(areaOf(o.path), (areas.get(areaOf(o.path)) ?? 0) + o.commits);
    b.group("areas", "Areas", [...areas].filter(([k]) => this.areaExists(k)).sort((x, y) => y[1] - x[1]).map(([k, n]) => ({ node: this.area(k), label: `${n} commits` })));
    const name = a?.name ?? "";
    b.group("reviews", "Reviews they saved", this.c.reviews.filter((r) => name && r.by.startsWith(name)).map((r) => ({ node: this.review(r), label: r.verdict })));
    b.group("notes", "Notes they wrote", this.c.notes.filter((n) => name && n.by.startsWith(name)).map((n) => ({ node: this.note(n) })));
    return { email: key, name, commits: a?.commits ?? rows.length, first: toMs(a?.first_ts ?? 0), last: toMs(a?.last_ts ?? 0), insertions: a?.insertions ?? 0, deletions: a?.deletions ?? 0 };
  }

  private sessionHood(b: Builder, s: SessionView): Record<string, unknown> {
    b.group("edited", "Files it edited", s.edited.map((e) => ({ node: this.file(e.path), label: plural(e.count, "edit") })), { cap: 10 });
    const areas = new Map<string, number>();
    for (const e of s.edited) areas.set(areaOf(e.path), (areas.get(areaOf(e.path)) ?? 0) + 1);
    b.group("areas", "Areas it worked in", [...areas].filter(([k]) => this.areaExists(k)).map(([k, n]) => ({ node: this.area(k), label: plural(n, "file") })));
    b.group("read", "Files it read", s.read.filter((r) => !s.edited.some((e) => e.path === r.path)).map((r) => ({ node: this.file(r.path), label: `${r.count}×` })), { cap: 8 });
    b.group("notes", "Notes it wrote", this.c.notes.filter((n) => s.edited.some((e) => e.path === n.file) || (n.by && s.id.startsWith(n.by.split(" ")[1] ?? "\0"))).map((n) => ({ node: this.note(n) })));
    b.group("agent", "Agent", [{ node: this.person(`agent:${s.agent}`) }]);
    b.group("commits", "Commits it likely made", this.likelyCommits(s).map((r) => ({ node: this.commit(r), label: s.commands.some((c) => /\bgit\s+commit\b/.test(c.cmd)) ? "ran git commit" : "touches its files" })), { inferred: true });
    b.group("reviews", "Reviews that included it", this.c.reviews.filter((r) => r.sessions.includes(s.id)).map((r) => ({ node: this.review(r), label: r.verdict })));
    const tests = s.commands.filter((c) => c.kind === "test");
    return { id: s.id, agent: s.agent, branch: s.branch, worktree: s.worktree, intent: s.intent, outcome: s.outcome, started: s.started, ended: s.ended, state: s.state, prompts: s.prompts, tests: { run: tests.length, passed: tests.filter((t) => t.ok).length } };
  }

  private reviewHood(b: Builder, r: SavedReview): Record<string, unknown> {
    b.group("areas", "Areas it covered", r.areas.filter((k) => this.areaExists(k)).map((k) => ({ node: this.area(k) })));
    // Code first: a review is about behaviour, and the docs it carried are usually the long tail.
    const covered = r.files.filter((p) => this.fileExists(p)).sort((a, c) => Number(/\.(md|txt|json|ya?ml|html)$/.test(a)) - Number(/\.(md|txt|json|ya?ml|html)$/.test(c)));
    b.group("files", "Files it covered", covered.map((p) => ({ node: this.file(p) })), { cap: 10 });
    b.group("notes", "Notes it checked", this.c.notes.filter((n) => r.notes.includes(n.slug)).map((n) => ({ node: this.note(n) })));
    const head = r.head && r.head !== "HEAD" ? this.commitRow(r.head) : undefined;
    if (head) b.group("head", "Reviewed at", [{ node: this.commit(head) }]);
    const reviewer = this.one<{ email: string }>("SELECT email FROM authors WHERE ? LIKE name || '%' ORDER BY commits DESC LIMIT 1", r.by);
    if (reviewer) b.group("reviewer", "Reviewer", [{ node: this.person(reviewer.email) }]);
    b.group("sessions", "Agent sessions in the change", this.c.sessions.filter((s) => r.sessions.includes(s.id)).map((s) => ({ node: this.session(s) })));
    return { ...r };
  }

  private prHood(b: Builder, r: { number: number; title: string; body: string; state: string; author: string; url: string; review_decision: string; additions: number; deletions: number }): Record<string, unknown> {
    const files = this.db<{ path: string; additions: number; deletions: number }>("SELECT path, additions, deletions FROM gh_pull_files WHERE number = ? ORDER BY additions + deletions DESC", r.number);
    b.group("files", "Files it changes", files.map((f) => ({ node: this.file(f.path), label: `+${f.additions} −${f.deletions}` })), { cap: 10 });
    const reviews = this.db<{ author: string; state: string; body: string }>("SELECT author, state, body FROM gh_reviews WHERE number = ? ORDER BY submitted_ts", r.number);
    b.group("people", "Author and reviewers", [{ node: this.person(`gh:${r.author}`), label: "author" }, ...reviews.map((v) => ({ node: this.person(`gh:${v.author}`), label: v.state.toLowerCase().replaceAll("_", " ") }))]);
    const checks = this.db<{ name: string; conclusion: string; status: string }>("SELECT name, conclusion, status FROM gh_checks WHERE number = ?", r.number);
    return { ...r, reviews, checks };
  }

  /** Edges between neighbours, computed only for the relations a reader uses to cross-reference. */
  linksAmong(ids: string[]): GEdge[] {
    const view = new Set(ids);
    const out: GEdge[] = [];
    const add = (from: string, to: string, rel: string, inferred = false) => {
      if (from !== to && view.has(from) && view.has(to)) out.push({ from, to, rel, ...(inferred ? { inferred } : {}) });
    };
    for (const id of ids) {
      const [kind, ...rest] = id.split(":");
      const key = rest.join(":");
      if (kind === "commit") {
        for (const f of this.db<{ path: string }>("SELECT path FROM commit_files WHERE sha = ?", key)) add(id, `file:${f.path}`, "changed");
        const r = this.commitRow(key);
        if (r) {
          add(`person:${r.author_email}`, id, "authored");
          for (const a of coAuthors(r.body)) add(a.id, id, "co-authored");
        }
      } else if (kind === "session") {
        const s = this.c.sessions.find((x) => x.id === key);
        if (!s) continue;
        for (const e of s.edited) add(id, `file:${e.path}`, "edited");
        add(`person:agent:${s.agent}`, id, "ran");
        for (const c of this.likelyCommits(s)) add(id, `commit:${c.sha}`, "likely made", true);
      } else if (kind === "note") {
        const n = this.c.notes.find((x) => x.slug === key);
        for (const a of n?.anchors ?? []) add(id, a.qualname ? `sym:${a.path}#${a.qualname}` : `area:${a.path.replace(/\/+$/, "")}`, "anchored"), add(id, `file:${a.path}`, "anchored");
      } else if (kind === "sym") {
        add(`file:${key.slice(0, key.lastIndexOf("#"))}`, id, "defines");
      } else if (kind === "file") {
        add(`area:${areaOf(key)}`, id, "contains");
      } else if (kind === "review") {
        const r = this.c.reviews.find((x) => x.slug === key);
        for (const p of r?.files ?? []) add(id, `file:${p}`, "covered");
        for (const s of r?.notes ?? []) add(id, `note:${s}`, "checked");
      }
    }
    const seen = new Set<string>();
    return out.filter((e) => {
      const k = `${e.from}>${e.to}>${e.rel}`;
      return !seen.has(k) && seen.add(k);
    });
  }

  // -- finding a node

  search(q: string, limit = 30): GNode[] {
    const text = q.trim();
    if (!text) return [];
    const ws = words(text);
    const score = (s: string): number => {
      const t = new Set(words(s));
      return ws.length ? ws.filter((w) => t.has(w)).length / ws.length : 0;
    };
    const lower = text.toLowerCase();
    const hits: { n: GNode; s: number }[] = [];
    for (const a of this.c.atlas.areas) {
      const s = a.key.toLowerCase().includes(lower) ? 1.2 : score(`${a.key.replaceAll("/", " ")} ${a.purpose}`);
      if (s >= 0.5) hits.push({ n: this.area(a.key), s: s + 0.3 });
    }
    for (const n of this.c.notes) {
      const s = score(`${n.title} ${n.body}`);
      if (s >= 0.5 || n.slug.includes(lower)) hits.push({ n: this.note(n), s: s + 0.4 });
    }
    for (const f of this.db<{ path: string }>("SELECT path FROM files WHERE instr(lower(path), ?) > 0 ORDER BY length(path) LIMIT 8", lower)) hits.push({ n: this.file(f.path), s: f.path.toLowerCase().endsWith(lower) ? 1.3 : 0.9 });
    if (!/\s/.test(text) || ws.length === 1) for (const h of findSymbols(this.c.graph, text, { limit: 8 })) if (!/^(key|section|element|selector|property|module)$/.test(h.kind)) hits.push({ n: this.symbol({ path: h.path, qualname: h.qualname, kind: h.kind, line: h.line }), s: h.name.toLowerCase() === lower ? 1.4 : 0.8 });
    if (/^[0-9a-f]{7,40}$/.test(lower)) {
      const r = this.commitRow(lower);
      if (r) hits.push({ n: this.commit(r), s: 2 });
    }
    for (const r of this.db<CommitRow>("SELECT sha, subject, body, author_name, author_email, author_ts FROM commits ORDER BY author_ts DESC LIMIT 2000")) {
      const s = score(r.subject) || score(r.body) * 0.8;
      if (s >= 0.6) hits.push({ n: this.commit(r), s: s * 0.9 });
    }
    for (const s of this.c.sessions) {
      const v = score(s.intent);
      if (v >= 0.6) hits.push({ n: this.session(s), s: v * 0.85 });
    }
    for (const r of this.c.reviews) if (score(`${r.title} ${r.comment}`) >= 0.5) hits.push({ n: this.review(r), s: 0.8 });
    for (const p of this.db<{ email: string; name: string }>("SELECT email, name FROM authors WHERE instr(lower(name), ?) > 0 OR instr(lower(email), ?) > 0", lower, lower)) hits.push({ n: this.person(p.email), s: 1 });
    if (/^(claude|codex)$/i.test(text)) hits.push({ n: this.person(`agent:${lower}`), s: 3 });
    if (this.hasGithub) for (const p of this.db<{ number: number; title: string; state: string; updated_ts: number }>("SELECT number, title, state, updated_ts FROM gh_pulls ORDER BY updated_ts DESC LIMIT 500")) if (score(p.title) >= 0.5 || `#${p.number}` === text) hits.push({ n: this.pr(p), s: 0.9 });
    const best = new Map<string, { n: GNode; s: number }>();
    for (const h of hits) if (!best.has(h.n.id) || best.get(h.n.id)!.s < h.s) best.set(h.n.id, h);
    return [...best.values()].sort((a, b) => b.s - a.s || (b.n.ts ?? 0) - (a.n.ts ?? 0)).slice(0, limit).map((h) => h.n);
  }

  /** An id, or something a person would type: a path, `path#symbol`, a sha, a note slug, a symbol name. */
  resolve(input: string): string | null {
    const t = input.trim().replace(/^\.\//, "");
    if (!t) return null;
    if (/^(area|file|sym|note|doc|concept|commit|person|pr|review|session):/.test(t)) return t;
    if (/^#?\d+$/.test(t) && this.hasGithub) return `pr:${t.replace("#", "")}`;
    if (t.includes("#")) {
      const at = t.lastIndexOf("#");
      if (this.symRow(t.slice(0, at), t.slice(at + 1))) return `sym:${t}`;
    }
    if (this.areaExists(t.replace(/\/+$/, ""))) return `area:${t.replace(/\/+$/, "")}`;
    if (this.fileExists(t)) return this.c.notes.some((n) => n.source === "doc" && n.file === t) ? `doc:${t}` : `file:${t}`;
    if (/^[0-9a-f]{7,40}$/i.test(t)) {
      const r = this.commitRow(t.toLowerCase());
      if (r) return `commit:${r.sha}`;
    }
    if (this.c.notes.some((n) => n.slug === t)) return `note:${t}`;
    if (this.c.reviews.some((r) => r.slug === t)) return `review:${t}`;
    if (this.c.sessions.some((s) => s.id === t)) return `session:${t}`;
    return this.search(t, 1)[0]?.id ?? null;
  }
}

/** Text for `sgx graph`: the node, then one line per relation with its first few neighbours. */
export function renderNeighbourhood(h: Neighbourhood, now = Date.now()): string {
  const ago = (ts?: number): string => {
    if (!ts) return "";
    const d = Math.round((now - ts) / 86_400_000);
    return d < 1 ? "today" : d === 1 ? "yesterday" : `${d}d ago`;
  };
  const out = [`${h.focus.kind} ${h.focus.label}`, `  ${h.focus.sub}`];
  for (const g of h.groups) {
    out.push(`${g.title}${g.total > g.ids.length ? ` (${g.ids.length} of ${g.total})` : ""}${g.inferred ? ", inferred" : ""}`);
    for (const id of g.ids) {
      const n = h.nodes[id]!;
      const extra = [g.labels[id], n.kind === "commit" || n.kind === "session" ? ago(n.ts) : ""].filter(Boolean).join(", ");
      out.push(`  ${n.label}${n.kind === "commit" ? `  ${n.sub}` : n.kind === "symbol" ? `  ${n.sub}` : ""}${extra ? `  (${extra})` : ""}`);
    }
  }
  return out.join("\n");
}

/** A neighbourhood as a Mermaid flowchart: the focus, each relation as a labelled edge to its group's nodes. */
export function renderMermaid(h: Neighbourhood): string {
  const ids = new Map<string, string>();
  const id = (key: string): string => {
    if (!ids.has(key)) ids.set(key, `n${ids.size}`);
    return ids.get(key)!;
  };
  const q = (s: string): string => `"${s.replace(/"/g, "'").replace(/[[\]{}<>]/g, " ").slice(0, 60)}"`;
  const out = ["flowchart LR", `  ${id(h.focus.id)}[${q(`${h.focus.kind}: ${h.focus.label}`)}]`];
  for (const g of h.groups) {
    for (const nid of g.ids) {
      const n = h.nodes[nid]!;
      out.push(`  ${id(nid)}[${q(`${n.kind}: ${n.label}`)}]`);
      const edge = g.inferred ? "-.->" : "-->";
      // History and knowledge point at the focus; code and work hang off it.
      out.push(g.band === "history" || g.band === "knowledge" ? `  ${id(nid)} ${edge}|${q(g.title)}| ${id(h.focus.id)}` : `  ${id(h.focus.id)} ${edge}|${q(g.title)}| ${id(nid)}`);
    }
  }
  return `${out.join("\n")}\n`;
}
