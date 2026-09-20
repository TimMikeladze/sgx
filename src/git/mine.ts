import type { Graph } from "../db/graph.ts";
import { git } from "./git.ts";

export const MINE_COMMITS = 2000;
/** Commits touching more files than this say nothing about coupling (docs/spec.md §3). */
export const COCHANGE_MAX_FILES = 50;
export const COCHANGE_MIN_SHARED = 3;
const DAY = 86_400;

export interface FileChurn {
  commits: number;
  commits90d: number;
  lastCommitTs: number;
  authors: number;
}

export interface CoChange {
  a: string;
  b: string;
  /** Commits that touched both files. */
  count: number;
}

/** One file's part in one commit. `status` is git's letter: `A`, `M`, `D`, `T`, … */
export interface CommitFile {
  path: string;
  status: string;
  insertions: number;
  deletions: number;
}

export interface CommitRecord {
  sha: string;
  parents: string[];
  authorName: string;
  authorEmail: string;
  authorTs: number;
  committerEmail: string;
  commitTs: number;
  subject: string;
  body: string;
  insertions: number;
  deletions: number;
  merge: boolean;
  files: CommitFile[];
}

export interface AuthorRecord {
  email: string;
  name: string;
  commits: number;
  firstTs: number;
  lastTs: number;
  insertions: number;
  deletions: number;
  /** Distinct files the author has touched. */
  files: number;
}

/** One file's authorship: who commits to it and how much. */
export interface FileOwner {
  path: string;
  email: string;
  commits: number;
  insertions: number;
  deletions: number;
  lastTs: number;
}

export interface GitHistory {
  /** Commits scanned, merges included. */
  commits: number;
  churn: Map<string, FileChurn>;
  /** Pairs with `count >= 3`, `a < b` by path. */
  pairs: CoChange[];
  /** The scanned commits, newest first. */
  log: CommitRecord[];
  authors: AuthorRecord[];
  owners: FileOwner[];
}

export interface MineOptions {
  limit?: number;
  /** Unix seconds treated as "now" for the 90-day window. */
  now?: number;
}

const EMPTY: GitHistory = { commits: 0, churn: new Map(), pairs: [], log: [], authors: [], owners: [] };

/** `%x01` opens a commit record, `%x1f` separates its header fields, `%x02` closes the header. */
const FORMAT = "%x01%H%x1f%P%x1f%an%x1f%ae%x1f%at%x1f%cE%x1f%ct%x1f%s%x1f%b%x02";

/** `:<mode> <mode> <sha> <sha> <status>\t<path>` from `--raw`. */
const RAW = /^:\S+ \S+ \S+ \S+ (\w)\t(.+)$/;
/** `<insertions>\t<deletions>\t<path>` from `--numstat`; `-` for a binary file. */
const NUMSTAT = /^(\d+|-)\t(\d+|-)\t(.+)$/;

/** Parse one `--raw --numstat` commit chunk (header already split off) into its files. */
function parseFiles(lines: string[]): CommitFile[] {
  const files = new Map<string, CommitFile>();
  for (const line of lines) {
    const raw = RAW.exec(line);
    if (raw) {
      const path = raw[2]!;
      const f = files.get(path);
      if (f) f.status = raw[1]!;
      else files.set(path, { path, status: raw[1]!, insertions: 0, deletions: 0 });
      continue;
    }
    const nums = NUMSTAT.exec(line);
    if (!nums) continue;
    const path = nums[3]!;
    const ins = nums[1] === "-" ? 0 : Number(nums[1]);
    const del = nums[2] === "-" ? 0 : Number(nums[2]);
    const f = files.get(path);
    if (f) {
      f.insertions = ins;
      f.deletions = del;
    } else files.set(path, { path, status: "M", insertions: ins, deletions: del });
  }
  return [...files.values()];
}

/**
 * Mine local git history in one `git log --raw --numstat` pass (last 2,000 commits): the commit
 * log with per-file line counts, per-author totals, per-file ownership, and the churn and
 * co-change the graph has always carried. Merge commits are recorded but excluded from churn and
 * co-change, as are commits touching more than 50 files (for co-change). Renames are not followed:
 * history belongs to the path it was made under.
 */
export async function mineHistory(root: string, opts: MineOptions = {}): Promise<GitHistory> {
  const now = opts.now ?? Math.floor(Date.now() / 1000);
  const r = await git(root, [
    "-c", "core.quotepath=off",
    "log", "-n", String(opts.limit ?? MINE_COMMITS), "--no-renames", "--raw", "--numstat",
    `--format=${FORMAT}`,
  ]);
  if (r.code !== 0) return EMPTY;

  const churn = new Map<string, FileChurn & { emails: Set<string> }>();
  const authors = new Map<string, AuthorRecord & { paths: Set<string> }>();
  const owners = new Map<string, FileOwner>();
  const ids = new Map<string, number>();
  const names: string[] = [];
  const shared = new Map<number, number>();
  const log: CommitRecord[] = [];

  for (const chunk of r.stdout.split("\x01")) {
    if (!chunk) continue;
    const end = chunk.indexOf("\x02");
    if (end < 0) continue;
    const h = chunk.slice(0, end).split("\x1f");
    const commit: CommitRecord = {
      sha: h[0] ?? "",
      parents: (h[1] ?? "").split(" ").filter(Boolean),
      authorName: h[2] ?? "",
      authorEmail: h[3] ?? "",
      authorTs: Number(h[4] ?? 0) || 0,
      committerEmail: h[5] ?? "",
      commitTs: Number(h[6] ?? 0) || 0,
      subject: h[7] ?? "",
      body: (h[8] ?? "").trim(),
      insertions: 0,
      deletions: 0,
      merge: (h[1] ?? "").split(" ").filter(Boolean).length > 1,
      files: parseFiles(chunk.slice(end + 1).split("\n")),
    };
    for (const f of commit.files) {
      commit.insertions += f.insertions;
      commit.deletions += f.deletions;
    }
    log.push(commit);

    const a = authors.get(commit.authorEmail) ?? {
      email: commit.authorEmail,
      name: commit.authorName,
      commits: 0,
      firstTs: commit.authorTs,
      lastTs: commit.authorTs,
      insertions: 0,
      deletions: 0,
      files: 0,
      paths: new Set<string>(),
    };
    a.commits++;
    a.insertions += commit.insertions;
    a.deletions += commit.deletions;
    a.firstTs = Math.min(a.firstTs, commit.authorTs);
    a.lastTs = Math.max(a.lastTs, commit.authorTs);
    for (const f of commit.files) a.paths.add(f.path);
    authors.set(commit.authorEmail, a);

    if (commit.merge) continue;
    for (const f of commit.files) {
      let c = churn.get(f.path);
      if (!c) {
        c = { commits: 0, commits90d: 0, lastCommitTs: 0, authors: 0, emails: new Set() };
        churn.set(f.path, c);
      }
      c.commits++;
      if (commit.authorTs >= now - 90 * DAY) c.commits90d++;
      if (commit.authorTs > c.lastCommitTs) c.lastCommitTs = commit.authorTs;
      c.emails.add(commit.authorEmail);

      const key = `${f.path}\0${commit.authorEmail}`;
      const o = owners.get(key) ?? { path: f.path, email: commit.authorEmail, commits: 0, insertions: 0, deletions: 0, lastTs: 0 };
      o.commits++;
      o.insertions += f.insertions;
      o.deletions += f.deletions;
      o.lastTs = Math.max(o.lastTs, commit.authorTs);
      owners.set(key, o);
    }

    const paths = commit.files.map((f) => f.path);
    if (paths.length < 2 || paths.length > COCHANGE_MAX_FILES) continue;
    const idx = paths.map((f) => {
      let i = ids.get(f);
      if (i === undefined) {
        i = names.length;
        ids.set(f, i);
        names.push(f);
      }
      return i;
    }).sort((x, y) => x - y);
    for (let i = 0; i < idx.length; i++) {
      for (let j = i + 1; j < idx.length; j++) {
        const key = idx[i]! * 1_048_576 + idx[j]!;
        shared.set(key, (shared.get(key) ?? 0) + 1);
      }
    }
  }

  const pairs: CoChange[] = [];
  for (const [key, count] of shared) {
    if (count < COCHANGE_MIN_SHARED) continue;
    const a = names[Math.floor(key / 1_048_576)]!;
    const b = names[key % 1_048_576]!;
    pairs.push(a < b ? { a, b, count } : { a: b, b: a, count });
  }
  pairs.sort((x, y) => (x.a < y.a ? -1 : x.a > y.a ? 1 : x.b < y.b ? -1 : x.b > y.b ? 1 : 0));
  const out = new Map<string, FileChurn>();
  for (const [path, c] of churn) out.set(path, { commits: c.commits, commits90d: c.commits90d, lastCommitTs: c.lastCommitTs, authors: c.emails.size });
  return {
    commits: log.length,
    churn: out,
    pairs,
    log,
    authors: [...authors.values()].map(({ paths, ...a }) => ({ ...a, files: paths.size })).sort((x, y) => y.commits - x.commits || (x.email < y.email ? -1 : 1)),
    owners: [...owners.values()],
  };
}

/**
 * Replace `churn`, `cochange`, `commits`, `commit_files`, `authors` and `file_owners` with
 * `history`. Churn, co-change and ownership are keyed on files that are in the graph; the commit
 * log is stored whole, because a commit that only touched deleted files is still history.
 * Call in a transaction.
 */
export function storeHistory(graph: Graph, history: GitHistory): void {
  const ids = new Map<string, number>();
  for (const f of graph.stmt<{ id: number; path: string }, []>("SELECT id, path FROM files").all()) ids.set(f.path, f.id);
  graph.stmt("DELETE FROM churn").run();
  graph.stmt("DELETE FROM cochange").run();
  const insChurn = graph.stmt("INSERT INTO churn (file_id, commits, commits_90d, last_commit_ts, authors) VALUES (?, ?, ?, ?, ?)");
  for (const [path, c] of history.churn) {
    const id = ids.get(path);
    if (id !== undefined) insChurn.run(id, c.commits, c.commits90d, c.lastCommitTs, c.authors);
  }
  const insPair = graph.stmt("INSERT OR REPLACE INTO cochange (file_a, file_b, count, support) VALUES (?, ?, ?, ?)");
  for (const p of history.pairs) {
    const a = ids.get(p.a);
    const b = ids.get(p.b);
    if (a === undefined || b === undefined) continue;
    const support = p.count / Math.min(history.churn.get(p.a)!.commits, history.churn.get(p.b)!.commits);
    insPair.run(Math.min(a, b), Math.max(a, b), p.count, support);
  }

  graph.stmt("DELETE FROM commit_files").run();
  graph.stmt("DELETE FROM commits").run();
  graph.stmt("DELETE FROM authors").run();
  graph.stmt("DELETE FROM file_owners").run();
  const insCommit = graph.stmt(
    `INSERT INTO commits (sha, parents, author_name, author_email, author_ts, committer_email, commit_ts, subject, body, insertions, deletions, files, merge)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const insFile = graph.stmt("INSERT OR REPLACE INTO commit_files (sha, path, status, insertions, deletions) VALUES (?, ?, ?, ?, ?)");
  for (const c of history.log) {
    insCommit.run(c.sha, c.parents.join(" "), c.authorName, c.authorEmail, c.authorTs, c.committerEmail, c.commitTs, c.subject, c.body, c.insertions, c.deletions, c.files.length, c.merge ? 1 : 0);
    for (const f of c.files) insFile.run(c.sha, f.path, f.status, f.insertions, f.deletions);
  }
  const insAuthor = graph.stmt("INSERT OR REPLACE INTO authors (email, name, commits, first_ts, last_ts, insertions, deletions, files) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
  for (const a of history.authors) insAuthor.run(a.email, a.name, a.commits, a.firstTs, a.lastTs, a.insertions, a.deletions, a.files);
  const insOwner = graph.stmt("INSERT OR REPLACE INTO file_owners (path, email, commits, insertions, deletions, last_ts) VALUES (?, ?, ?, ?, ?, ?)");
  for (const o of history.owners) {
    if (ids.has(o.path)) insOwner.run(o.path, o.email, o.commits, o.insertions, o.deletions, o.lastTs);
  }
}
