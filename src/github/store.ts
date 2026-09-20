/** Writing the provider's answer into the graph, and reading it back. */
import type { Graph } from "../db/graph.ts";
import type { GhCheck, GhIssue, GhPull, GhPullFile, GhRepo, GhReview, ProviderResult } from "./types.ts";

export interface SyncSummary {
  slug: string;
  provider: string;
  /** Pull requests and issues in this response, and how many of them are open. */
  pulls: number;
  open: number;
  issues: number;
  openIssues: number;
  syncedTs: number;
  /** What GitHub's rate limiter said, when the provider reached it. */
  rateLimit?: { remaining: number; resetTs: number };
  /** Pull requests whose file list the API truncated at one page. */
  truncated: number[];
}

/**
 * Upsert the cached GitHub rows from `result`. A sync fetches the open set plus a recent window, so
 * rows it does not mention are older history that is still true — they are kept, not deleted. A
 * pull request that *is* mentioned has its files, reviews and checks replaced, because those are
 * the parts that change. Call in a transaction.
 */
export function storeGithub(graph: Graph, result: ProviderResult, provider: string, now = Date.now()): SyncSummary {
  const { repo, pulls, issues } = result;
  graph.stmt("DELETE FROM gh_repo").run();
  graph
    .stmt(
      `INSERT INTO gh_repo (slug, owner, name, url, description, default_branch, stars, open_issues, provider, synced_ts)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(repo.slug, repo.owner, repo.name, repo.url, repo.description, repo.defaultBranch, repo.stars, repo.openIssues, provider, now);

  const insPull = graph.stmt(
    `INSERT OR REPLACE INTO gh_pulls (number, title, body, state, draft, author, base, head, created_ts, updated_ts, merged_ts, additions, deletions, changed_files, review_decision, labels, url)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const clearFiles = graph.stmt("DELETE FROM gh_pull_files WHERE number = ?");
  const clearReviews = graph.stmt("DELETE FROM gh_reviews WHERE number = ?");
  const clearChecks = graph.stmt("DELETE FROM gh_checks WHERE number = ?");
  const insFile = graph.stmt("INSERT OR REPLACE INTO gh_pull_files (number, path, status, additions, deletions) VALUES (?, ?, ?, ?, ?)");
  const insReview = graph.stmt("INSERT OR REPLACE INTO gh_reviews (id, number, author, state, submitted_ts, body) VALUES (?, ?, ?, ?, ?, ?)");
  const insCheck = graph.stmt("INSERT OR REPLACE INTO gh_checks (id, number, name, status, conclusion, url) VALUES (?, ?, ?, ?, ?, ?)");
  for (const p of pulls) {
    clearChecks.run(p.number);
    clearReviews.run(p.number);
    clearFiles.run(p.number);
    // `changedFiles` is the repository's own count; `files` may be one API page of it.
    const changed = (p as GhPull & { changedFiles?: number }).changedFiles ?? p.files.length;
    insPull.run(p.number, p.title, p.body, p.state, p.draft ? 1 : 0, p.author, p.base, p.head, p.createdTs, p.updatedTs, p.mergedTs, p.additions, p.deletions, changed, p.reviewDecision, p.labels.join(","), p.url);
    for (const f of p.files) insFile.run(p.number, f.path, f.status, f.additions, f.deletions);
    for (const v of p.reviews) insReview.run(v.id, p.number, v.author, v.state, v.submittedTs, v.body);
    for (const c of p.checks) insCheck.run(c.id, p.number, c.name, c.status, c.conclusion, c.url);
  }
  const insIssue = graph.stmt(
    "INSERT OR REPLACE INTO gh_issues (number, title, body, state, author, labels, created_ts, updated_ts, url) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  );
  for (const i of issues) insIssue.run(i.number, i.title, i.body, i.state, i.author, i.labels.join(","), i.createdTs, i.updatedTs, i.url);

  return {
    slug: repo.slug,
    provider,
    pulls: pulls.length,
    open: pulls.filter((p) => p.state === "open").length,
    issues: issues.length,
    openIssues: issues.filter((i) => i.state === "open").length,
    syncedTs: now,
    ...(result.rateLimit ? { rateLimit: result.rateLimit } : {}),
    truncated: result.truncated ?? [],
  };
}

export interface StoredRepo extends GhRepo {
  provider: string;
  syncedTs: number;
}

export function readRepo(graph: Graph): StoredRepo | null {
  const r = graph
    .stmt<{ slug: string; owner: string; name: string; url: string; description: string; default_branch: string; stars: number; open_issues: number; provider: string; synced_ts: number }, []>(
      "SELECT slug, owner, name, url, description, default_branch, stars, open_issues, provider, synced_ts FROM gh_repo LIMIT 1",
    )
    .get();
  if (!r) return null;
  return { slug: r.slug, owner: r.owner, name: r.name, url: r.url, description: r.description, defaultBranch: r.default_branch, stars: r.stars, openIssues: r.open_issues, provider: r.provider, syncedTs: r.synced_ts };
}

interface PullRow {
  number: number; title: string; body: string; state: GhPull["state"]; draft: number; author: string; base: string; head: string;
  created_ts: number; updated_ts: number; merged_ts: number; additions: number; deletions: number; changed_files: number;
  review_decision: GhPull["reviewDecision"]; labels: string; url: string;
}

const PULL_COLUMNS = "number, title, body, state, draft, author, base, head, created_ts, updated_ts, merged_ts, additions, deletions, changed_files, review_decision, labels, url";

/** A pull request without its files, reviews and checks — enough for a list. */
export interface PullSummary extends Omit<GhPull, "files" | "reviews" | "checks"> {
  changedFiles: number;
}

const toSummary = (r: PullRow): PullSummary => ({
  number: r.number,
  title: r.title,
  body: r.body,
  state: r.state,
  draft: r.draft === 1,
  author: r.author,
  base: r.base,
  head: r.head,
  createdTs: r.created_ts,
  updatedTs: r.updated_ts,
  mergedTs: r.merged_ts,
  additions: r.additions,
  deletions: r.deletions,
  labels: r.labels ? r.labels.split(",") : [],
  reviewDecision: r.review_decision,
  url: r.url,
  changedFiles: r.changed_files,
});

export function listPulls(graph: Graph, opts: { state?: GhPull["state"] | "all"; limit?: number } = {}): PullSummary[] {
  const limit = Math.max(1, Math.min(opts.limit ?? 50, 500));
  const rows = !opts.state || opts.state === "all"
    ? graph.stmt<PullRow, [number]>(`SELECT ${PULL_COLUMNS} FROM gh_pulls ORDER BY number DESC LIMIT ?`).all(limit)
    : graph.stmt<PullRow, [string, number]>(`SELECT ${PULL_COLUMNS} FROM gh_pulls WHERE state = ? ORDER BY number DESC LIMIT ?`).all(opts.state, limit);
  return rows.map(toSummary);
}

export function readPull(graph: Graph, number: number): GhPull | null {
  const r = graph.stmt<PullRow, [number]>(`SELECT ${PULL_COLUMNS} FROM gh_pulls WHERE number = ?`).get(number);
  if (!r) return null;
  const files = graph
    .stmt<{ path: string; status: GhPullFile["status"]; additions: number; deletions: number }, [number]>(
      "SELECT path, status, additions, deletions FROM gh_pull_files WHERE number = ? ORDER BY path",
    )
    .all(number);
  const reviews = graph
    .stmt<{ id: string; author: string; state: GhReview["state"]; submitted_ts: number; body: string }, [number]>(
      "SELECT id, author, state, submitted_ts, body FROM gh_reviews WHERE number = ? ORDER BY submitted_ts, id",
    )
    .all(number)
    .map((v) => ({ id: v.id, author: v.author, state: v.state, submittedTs: v.submitted_ts, body: v.body }));
  const checks = graph.stmt<GhCheck, [number]>("SELECT id, name, status, conclusion, url FROM gh_checks WHERE number = ? ORDER BY name").all(number);
  const { changedFiles: _drop, ...rest } = toSummary(r);
  return { ...rest, files, reviews, checks };
}

export function listIssues(graph: Graph, opts: { state?: GhIssue["state"] | "all"; limit?: number } = {}): GhIssue[] {
  const limit = Math.max(1, Math.min(opts.limit ?? 50, 500));
  const rows = !opts.state || opts.state === "all"
    ? graph.stmt<{ number: number; title: string; body: string; state: GhIssue["state"]; author: string; labels: string; created_ts: number; updated_ts: number; url: string }, [number]>(
        "SELECT number, title, body, state, author, labels, created_ts, updated_ts, url FROM gh_issues ORDER BY number DESC LIMIT ?",
      ).all(limit)
    : graph.stmt<{ number: number; title: string; body: string; state: GhIssue["state"]; author: string; labels: string; created_ts: number; updated_ts: number; url: string }, [string, number]>(
        "SELECT number, title, body, state, author, labels, created_ts, updated_ts, url FROM gh_issues WHERE state = ? ORDER BY number DESC LIMIT ?",
      ).all(opts.state, limit);
  return rows.map((r) => ({ ...r, labels: r.labels ? r.labels.split(",") : [], createdTs: r.created_ts, updatedTs: r.updated_ts }));
}

/** Pull requests whose changed files include `path` — "what else is in flight here". */
export function pullsTouching(graph: Graph, path: string): PullSummary[] {
  return graph
    .stmt<PullRow, [string]>(`SELECT ${PULL_COLUMNS} FROM gh_pulls WHERE number IN (SELECT number FROM gh_pull_files WHERE path = ?) ORDER BY number DESC`)
    .all(path)
    .map(toSummary);
}
