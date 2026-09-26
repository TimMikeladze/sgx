/** Reads over the mined git tables, plus the text `sgx git` prints. */
import type { Graph } from "../db/graph.ts";
import { workingTree, type BranchRef, type RemoteRef, type TagRef, type WorkingTree } from "./refs.ts";

export interface CommitRow {
  sha: string;
  parents: string;
  authorName: string;
  authorEmail: string;
  authorTs: number;
  subject: string;
  body: string;
  insertions: number;
  deletions: number;
  files: number;
  merge: number;
}

export interface AuthorRow {
  email: string;
  name: string;
  commits: number;
  firstTs: number;
  lastTs: number;
  insertions: number;
  deletions: number;
  files: number;
}

export interface OwnerRow {
  email: string;
  name: string;
  commits: number;
  insertions: number;
  deletions: number;
  lastTs: number;
  /** This author's commits as a fraction of the file's commits. */
  share: number;
}

export interface GitOverview {
  head: string | null;
  branch: string | null;
  worktree: WorkingTree;
  commits: number;
  authors: number;
  branches: BranchRef[];
  tags: TagRef[];
  remotes: RemoteRef[];
  recent: CommitRow[];
  topAuthors: AuthorRow[];
}

const COMMIT_COLUMNS =
  "sha, parents, author_name AS authorName, author_email AS authorEmail, author_ts AS authorTs, subject, body, insertions, deletions, files, merge";

export function listCommits(graph: Graph, opts: { limit?: number; path?: string; author?: string } = {}): CommitRow[] {
  const limit = Math.max(1, Math.min(opts.limit ?? 50, 2000));
  // Filters combine: `--path` and `--author` together mean commits by that author touching that path.
  const where: string[] = [];
  const params: (string | number)[] = [];
  if (opts.path) {
    where.push("sha IN (SELECT sha FROM commit_files WHERE path = ?)");
    params.push(opts.path);
  }
  if (opts.author) {
    where.push("author_email = ?");
    params.push(opts.author);
  }
  const clause = where.length ? ` WHERE ${where.join(" AND ")}` : "";
  return graph
    .stmt<CommitRow, (string | number)[]>(`SELECT ${COMMIT_COLUMNS} FROM commits${clause} ORDER BY author_ts DESC LIMIT ?`)
    .all(...params, limit);
}

export interface CommitDetail extends CommitRow {
  changed: { path: string; status: string; insertions: number; deletions: number }[];
}

/**
 * The mined commits a full or abbreviated sha names. A prefix must be 4+ hex characters, so `%`,
 * `_` or a single letter never match by wildcard; at most `cap` shas come back.
 */
export function matchCommits(graph: Graph, sha: string, cap = 5): string[] {
  const prefix = sha.trim().toLowerCase();
  if (!/^[0-9a-f]{4,40}$/.test(prefix)) return [];
  return graph
    .stmt<{ sha: string }, [number, string, number]>("SELECT sha FROM commits WHERE substr(sha, 1, ?) = ? ORDER BY author_ts DESC LIMIT ?")
    .all(prefix.length, prefix, cap)
    .map((r) => r.sha);
}

/** One commit by full or abbreviated sha, with its files; null when the sha names none or several. */
export function commitDetail(graph: Graph, sha: string): CommitDetail | null {
  const shas = matchCommits(graph, sha, 2);
  if (shas.length !== 1) return null;
  const row = graph.stmt<CommitRow, [string]>(`SELECT ${COMMIT_COLUMNS} FROM commits WHERE sha = ?`).get(shas[0]!);
  if (!row) return null;
  const changed = graph
    .stmt<{ path: string; status: string; insertions: number; deletions: number }, [string]>(
      "SELECT path, status, insertions, deletions FROM commit_files WHERE sha = ? ORDER BY path",
    )
    .all(row.sha);
  return { ...row, changed };
}

export function listAuthors(graph: Graph, limit = 50): AuthorRow[] {
  return graph
    .stmt<AuthorRow, [number]>(
      "SELECT email, name, commits, first_ts AS firstTs, last_ts AS lastTs, insertions, deletions, files FROM authors ORDER BY commits DESC, email LIMIT ?",
    )
    .all(Math.max(1, Math.min(limit, 500)));
}

/** Who has committed to one file, best share first. */
export function fileOwners(graph: Graph, path: string): OwnerRow[] {
  const rows = graph
    .stmt<Omit<OwnerRow, "share">, [string]>(
      `SELECT o.email, coalesce(a.name, '') AS name, o.commits, o.insertions, o.deletions, o.last_ts AS lastTs
       FROM file_owners o LEFT JOIN authors a ON a.email = o.email WHERE o.path = ? ORDER BY o.commits DESC, o.email`,
    )
    .all(path);
  const total = rows.reduce((n, r) => n + r.commits, 0) || 1;
  return rows.map((r) => ({ ...r, share: r.commits / total }));
}

export function listBranches(graph: Graph): BranchRef[] {
  return graph
    .stmt<{ name: string; sha: string; upstream: string | null; ahead: number; behind: number; is_head: number; ts: number }, []>(
      "SELECT name, sha, upstream, ahead, behind, is_head, ts FROM branches ORDER BY is_head DESC, ts DESC, name",
    )
    .all()
    .map(({ is_head, ...b }) => ({ ...b, isHead: is_head === 1 }));
}

export function listTags(graph: Graph, limit = 50): TagRef[] {
  return graph.stmt<TagRef, [number]>("SELECT name, sha, ts FROM tags ORDER BY ts DESC, name LIMIT ?").all(Math.max(1, limit));
}

export function listRemotes(graph: Graph): RemoteRef[] {
  return graph.stmt<RemoteRef, []>("SELECT name, url, host, owner, repo FROM remotes ORDER BY name").all();
}

/** Everything `sgx git` and the UI's git screen need, in one call. */
export async function gitOverview(graph: Graph, opts: { recent?: number } = {}): Promise<GitOverview> {
  const wt = await workingTree(graph.root);
  const branches = listBranches(graph);
  return {
    head: wt.head ?? graph.getMeta("git_head") ?? null,
    branch: wt.branch,
    worktree: wt,
    commits: graph.stmt<{ n: number }, []>("SELECT count(*) AS n FROM commits").get()!.n,
    authors: graph.stmt<{ n: number }, []>("SELECT count(*) AS n FROM authors").get()!.n,
    branches,
    tags: listTags(graph, 20),
    remotes: listRemotes(graph),
    recent: listCommits(graph, { limit: opts.recent ?? 20 }),
    topAuthors: listAuthors(graph, 10),
  };
}

const day = (ts: number) => (ts ? new Date(ts * 1000).toISOString().slice(0, 10) : "—");
const pct = (x: number) => `${Math.round(x * 100)}%`;

export function renderStatus(o: GitOverview): string {
  const w = o.worktree;
  const track = w.upstream ? ` → ${w.upstream}${w.ahead || w.behind ? ` (ahead ${w.ahead}, behind ${w.behind})` : ""}` : "";
  const lines = [`${w.branch ?? "detached"}${track} · ${o.head ? o.head.slice(0, 7) : "no commits"} · ${o.commits} commits · ${o.authors} authors`];
  if (w.clean) lines.push("working tree clean");
  else {
    for (const e of w.staged) lines.push(`staged     ${e.index} ${e.path}`);
    for (const e of w.unstaged) lines.push(`unstaged   ${e.worktree} ${e.path}`);
    for (const p of w.conflicted) lines.push(`conflict   U ${p}`);
    for (const p of w.untracked) lines.push(`untracked  ? ${p}`);
  }
  return lines.join("\n");
}

export function renderLog(rows: CommitRow[]): string {
  if (rows.length === 0) return "no commits mined";
  return rows
    .map((c) => `${c.sha.slice(0, 7)} ${day(c.authorTs)} ${c.authorName.padEnd(16).slice(0, 16)} +${c.insertions}/-${c.deletions} ${c.files}f  ${c.merge ? "⑂ " : ""}${c.subject}`)
    .join("\n");
}

export function renderAuthors(rows: AuthorRow[]): string {
  if (rows.length === 0) return "no history mined";
  return rows.map((a) => `${String(a.commits).padStart(5)} ${a.name || a.email} <${a.email}> · ${a.files} files · +${a.insertions}/-${a.deletions} · ${day(a.firstTs)}…${day(a.lastTs)}`).join("\n");
}

export function renderBranches(rows: BranchRef[]): string {
  if (rows.length === 0) return "no branches";
  return rows.map((b) => `${b.isHead ? "*" : " "} ${b.name.padEnd(24)} ${b.sha.slice(0, 7)} ${b.upstream ? `→ ${b.upstream}` : ""}${b.ahead || b.behind ? ` (ahead ${b.ahead}, behind ${b.behind})` : ""}`).join("\n");
}

export function renderRemotes(rows: RemoteRef[]): string {
  if (rows.length === 0) return "no remotes";
  return rows.map((r) => `${r.name.padEnd(10)} ${r.url}${r.owner ? `  [${r.host} ${r.owner}/${r.repo}]` : ""}`).join("\n");
}

export function renderOwners(path: string, rows: OwnerRow[]): string {
  if (rows.length === 0) return `${path}: no history mined`;
  return [`${path} · ${rows.length} author${rows.length === 1 ? "" : "s"}`, ...rows.map((o) => `  ${pct(o.share).padStart(4)} ${o.name || o.email} <${o.email}> · ${o.commits} commits · +${o.insertions}/-${o.deletions} · last ${day(o.lastTs)}`)].join("\n");
}
