import type { Graph } from "../db/graph.ts";
import { git } from "./git.ts";

export interface BranchRef {
  name: string;
  sha: string;
  upstream: string | null;
  ahead: number;
  behind: number;
  isHead: boolean;
  ts: number;
}

export interface TagRef {
  name: string;
  sha: string;
  ts: number;
}

export interface RemoteRef {
  name: string;
  url: string;
  /** Parsed from `url` when it looks like a hosted repository, else empty strings. */
  host: string;
  owner: string;
  repo: string;
}

export interface Refs {
  branches: BranchRef[];
  tags: TagRef[];
  remotes: RemoteRef[];
}

/** One path with an uncommitted change. `index` and `worktree` are git's status letters. */
export interface StatusEntry {
  path: string;
  index: string;
  worktree: string;
}

export interface WorkingTree {
  branch: string | null;
  head: string | null;
  upstream: string | null;
  ahead: number;
  behind: number;
  staged: StatusEntry[];
  unstaged: StatusEntry[];
  untracked: string[];
  conflicted: string[];
  clean: boolean;
}

const SEP = "\x1f";

/**
 * `git@host:owner/repo.git`, `https://host/owner/repo(.git)`, `ssh://git@host/owner/repo`.
 * Anything else gives empty parts rather than a guess.
 */
export function parseRemoteUrl(url: string): { host: string; owner: string; repo: string } {
  const scp = /^(?:[\w.-]+@)?([\w.-]+):([^/].*)$/.exec(url);
  const rest = scp ? { host: scp[1]!, path: scp[2]! } : (() => {
    try {
      const u = new URL(url);
      return { host: u.hostname, path: u.pathname.replace(/^\//, "") };
    } catch {
      return null;
    }
  })();
  if (!rest) return { host: "", owner: "", repo: "" };
  const parts = rest.path.replace(/\.git$/, "").split("/").filter(Boolean);
  if (parts.length < 2) return { host: rest.host, owner: "", repo: parts[0] ?? "" };
  return { host: rest.host, owner: parts.slice(0, -1).join("/"), repo: parts[parts.length - 1]! };
}

/** `[ahead 2, behind 1]` from `%(upstream:track)`. */
function parseTrack(track: string): { ahead: number; behind: number } {
  const ahead = /ahead (\d+)/.exec(track);
  const behind = /behind (\d+)/.exec(track);
  return { ahead: ahead ? Number(ahead[1]) : 0, behind: behind ? Number(behind[1]) : 0 };
}

/** Branches, tags and remotes in three cheap `git` calls. A non-repo yields empty lists. */
export async function readRefs(root: string): Promise<Refs> {
  const [heads, tags, remotes] = await Promise.all([
    git(root, ["for-each-ref", `--format=%(refname:short)${SEP}%(objectname)${SEP}%(upstream:short)${SEP}%(upstream:track)${SEP}%(committerdate:unix)${SEP}%(HEAD)`, "refs/heads"]),
    git(root, ["for-each-ref", `--format=%(refname:short)${SEP}%(objectname)${SEP}%(creatordate:unix)`, "refs/tags"]),
    git(root, ["remote", "-v"]),
  ]);
  const lines = (s: string) => s.split("\n").filter(Boolean);
  const branches: BranchRef[] = heads.code !== 0 ? [] : lines(heads.stdout).map((l) => {
    const [name, sha, upstream, track, ts, head] = l.split(SEP);
    return { name: name!, sha: sha ?? "", upstream: upstream || null, ...parseTrack(track ?? ""), isHead: head === "*", ts: Number(ts ?? 0) || 0 };
  });
  const tagRefs: TagRef[] = tags.code !== 0 ? [] : lines(tags.stdout).map((l) => {
    const [name, sha, ts] = l.split(SEP);
    return { name: name!, sha: sha ?? "", ts: Number(ts ?? 0) || 0 };
  });
  const byName = new Map<string, RemoteRef>();
  if (remotes.code === 0) {
    for (const l of lines(remotes.stdout)) {
      const [name, rest] = l.split("\t");
      const url = (rest ?? "").replace(/ \((fetch|push)\)$/, "");
      if (!name || byName.has(name)) continue;
      byName.set(name, { name, url, ...parseRemoteUrl(url) });
    }
  }
  return { branches, tags: tagRefs, remotes: [...byName.values()] };
}

/** Replace `branches`, `tags` and `remotes`. Call in a transaction. */
export function storeRefs(graph: Graph, refs: Refs): void {
  graph.stmt("DELETE FROM branches").run();
  graph.stmt("DELETE FROM tags").run();
  graph.stmt("DELETE FROM remotes").run();
  const b = graph.stmt("INSERT OR REPLACE INTO branches (name, sha, upstream, ahead, behind, is_head, ts) VALUES (?, ?, ?, ?, ?, ?, ?)");
  for (const r of refs.branches) b.run(r.name, r.sha, r.upstream, r.ahead, r.behind, r.isHead ? 1 : 0, r.ts);
  const t = graph.stmt("INSERT OR REPLACE INTO tags (name, sha, ts) VALUES (?, ?, ?)");
  for (const r of refs.tags) t.run(r.name, r.sha, r.ts);
  const m = graph.stmt("INSERT OR REPLACE INTO remotes (name, url, host, owner, repo) VALUES (?, ?, ?, ?, ?)");
  for (const r of refs.remotes) m.run(r.name, r.url, r.host, r.owner, r.repo);
}

/**
 * The working tree right now, from `git status --porcelain=v2 --branch`. Never stored: it is cheap
 * to ask and a cached answer would be wrong the moment someone touches a file.
 */
export async function workingTree(root: string): Promise<WorkingTree> {
  const empty: WorkingTree = { branch: null, head: null, upstream: null, ahead: 0, behind: 0, staged: [], unstaged: [], untracked: [], conflicted: [], clean: true };
  const r = await git(root, ["status", "--porcelain=v2", "--branch", "--untracked-files=all"]);
  if (r.code !== 0) return empty;
  const out: WorkingTree = { ...empty, staged: [], unstaged: [], untracked: [], conflicted: [] };
  for (const line of r.stdout.split("\n")) {
    if (line.startsWith("# branch.oid ")) out.head = line.slice(13) === "(initial)" ? null : line.slice(13);
    else if (line.startsWith("# branch.head ")) out.branch = line.slice(14) === "(detached)" ? null : line.slice(14);
    else if (line.startsWith("# branch.upstream ")) out.upstream = line.slice(18);
    else if (line.startsWith("# branch.ab ")) {
      const m = /\+(\d+) -(\d+)/.exec(line);
      if (m) {
        out.ahead = Number(m[1]);
        out.behind = Number(m[2]);
      }
    } else if (line.startsWith("1 ") || line.startsWith("2 ")) {
      const xy = line.slice(2, 4);
      // `1 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <path>`; a rename (`2 …`) adds a score field and
      // ends with `<path>\t<origPath>`, where the new path is the one the graph knows.
      const p = line.split(" ").slice(line.startsWith("2 ") ? 9 : 8).join(" ").split("\t")[0]!;
      if (xy[0] !== "." && xy[0] !== undefined) out.staged.push({ path: p, index: xy[0]!, worktree: xy[1] ?? "." });
      if (xy[1] !== "." && xy[1] !== undefined) out.unstaged.push({ path: p, index: xy[0] ?? ".", worktree: xy[1]! });
    } else if (line.startsWith("u ")) out.conflicted.push(line.split(" ").slice(10).join(" "));
    else if (line.startsWith("? ")) out.untracked.push(line.slice(2));
  }
  out.clean = out.staged.length === 0 && out.unstaged.length === 0 && out.untracked.length === 0 && out.conflicted.length === 0;
  return out;
}
