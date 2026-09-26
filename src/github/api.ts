/**
 * The live GitHub provider, over the GraphQL API. One query returns a page of pull requests with
 * their files, reviews, checks and labels; the REST equivalent is four calls per pull request.
 *
 * Nothing here is on a hot path: only `syncGithub` reaches the network, never indexing, watching,
 * the post-edit hook or any analysis.
 */
import { requireToken } from "./token.ts";
import type { GhCheck, GhIssue, GhPull, GhPullFile, GhRepo, GhReview, GitHubProvider, ProviderContext, ProviderResult, PullState, RateLimit } from "./types.ts";

/** Nested files, reviews and checks make each node large; 20 keeps responses sane. */
const PAGE = 20;
/** A stale open pull request is exactly the one you forget about, so the open set is never capped by `--limit`. */
const OPEN_PAGES = 15;
const RETRIES = 2;
/** The API is asked who we are, not who is running us: no path, repo, user name or email in headers. */
const USER_AGENT = "sgx";

export class GitHubApiError extends Error {
  constructor(
    message: string,
    readonly status = 0,
    readonly retryable = false,
  ) {
    super(message);
  }
}

/** `github.com` → the public endpoint; any other host → its GitHub Enterprise path. */
export function apiEndpoint(host: string): string {
  return !host || host === "github.com" ? "https://api.github.com/graphql" : `https://${host}/api/graphql`;
}

const seconds = (iso: string | null | undefined): number => (iso ? Math.floor(Date.parse(iso) / 1000) || 0 : 0);

/** When the quota resets; a missing or garbled header must not throw (`new Date(NaN).toISOString()` does). */
function resetText(header: string | null): string {
  const ts = Number(header);
  if (!header || !Number.isFinite(ts) || ts <= 0) return "try again later";
  return `it resets at ${new Date(ts * 1000).toISOString().slice(0, 16).replace("T", " ")}`;
}

const PULL_STATE: Record<string, PullState> = { OPEN: "open", MERGED: "merged", CLOSED: "closed" };

const FILE_STATUS: Record<string, GhPullFile["status"]> = { ADDED: "added", DELETED: "removed" };

const REVIEW_STATE: Record<string, GhReview["state"]> = {
  APPROVED: "APPROVED",
  CHANGES_REQUESTED: "CHANGES_REQUESTED",
  COMMENTED: "COMMENTED",
  PENDING: "COMMENTED",
  DISMISSED: "COMMENTED",
};

const CHECK_CONCLUSION: Record<string, GhCheck["conclusion"]> = {
  SUCCESS: "success",
  FAILURE: "failure",
  TIMED_OUT: "failure",
  STARTUP_FAILURE: "failure",
  ACTION_REQUIRED: "failure",
  ERROR: "failure",
  CANCELLED: "neutral",
  SKIPPED: "neutral",
  NEUTRAL: "neutral",
  STALE: "neutral",
  PENDING: "",
  EXPECTED: "",
};

const CHECK_STATUS: Record<string, GhCheck["status"]> = { QUEUED: "queued", IN_PROGRESS: "in_progress", COMPLETED: "completed" };

interface Node {
  [key: string]: unknown;
}

const REPO_FIELDS = `name description url stargazerCount defaultBranchRef { name } issues(states: OPEN) { totalCount }`;

const PULL_FIELDS = `
  number title body state isDraft url createdAt updatedAt mergedAt
  additions deletions changedFiles reviewDecision
  author { login } baseRefName headRefName
  labels(first: 10) { nodes { name } }
  files(first: 100) { nodes { path additions deletions changeType } }
  reviews(first: 20) { nodes { id author { login } state submittedAt body } }
  commits(last: 1) { nodes { commit { statusCheckRollup { contexts(first: 20) { nodes {
    __typename
    ... on CheckRun { name status conclusion detailsUrl }
    ... on StatusContext { context state targetUrl }
  } } } } } }`;

const ISSUE_FIELDS = `number title body state url createdAt updatedAt author { login } labels(first: 10) { nodes { name } }`;

export const PULLS_QUERY = `
query($owner: String!, $name: String!, $first: Int!, $after: String, $states: [PullRequestState!]) {
  rateLimit { remaining resetAt }
  repository(owner: $owner, name: $name) {
    ${REPO_FIELDS}
    pullRequests(first: $first, after: $after, states: $states, orderBy: { field: UPDATED_AT, direction: DESC }) {
      pageInfo { hasNextPage endCursor }
      nodes { ${PULL_FIELDS} }
    }
  }
}`;

export const ISSUES_QUERY = `
query($owner: String!, $name: String!, $first: Int!, $after: String, $states: [IssueState!]) {
  rateLimit { remaining resetAt }
  repository(owner: $owner, name: $name) {
    issues(first: $first, after: $after, states: $states, orderBy: { field: UPDATED_AT, direction: DESC }) {
      pageInfo { hasNextPage endCursor }
      nodes { ${ISSUE_FIELDS} }
    }
  }
}`;

const names = (v: unknown): string[] => ((v as Node)?.nodes as Node[] | undefined)?.map((n) => String(n.name ?? "")).filter(Boolean) ?? [];
const nodesOf = (v: unknown): Node[] => (((v as Node)?.nodes as Node[] | undefined) ?? []).filter(Boolean);

function toChecks(pull: Node): GhCheck[] {
  const commit = nodesOf(pull.commits)[0]?.commit as Node | undefined;
  const contexts = nodesOf((commit?.statusCheckRollup as Node | undefined)?.contexts);
  return contexts.map((c, i) => {
    const run = c.__typename === "CheckRun";
    const raw = String((run ? c.conclusion : c.state) ?? "");
    return {
      id: `${pull.number}-c${i + 1}`,
      name: String((run ? c.name : c.context) ?? "check"),
      status: run ? (CHECK_STATUS[String(c.status ?? "")] ?? "completed") : raw === "PENDING" || raw === "EXPECTED" ? "in_progress" : "completed",
      conclusion: CHECK_CONCLUSION[raw] ?? "neutral",
      url: String((run ? c.detailsUrl : c.targetUrl) ?? ""),
    };
  });
}

function toPull(n: Node): GhPull {
  const files: GhPullFile[] = nodesOf(n.files).map((f) => ({
    path: String(f.path ?? ""),
    status: FILE_STATUS[String(f.changeType ?? "")] ?? "modified",
    additions: Number(f.additions ?? 0),
    deletions: Number(f.deletions ?? 0),
  }));
  const reviews: GhReview[] = nodesOf(n.reviews).map((v, i) => ({
    id: String(v.id ?? `${n.number}-r${i + 1}`),
    author: String((v.author as Node | undefined)?.login ?? ""),
    state: REVIEW_STATE[String(v.state ?? "")] ?? "COMMENTED",
    submittedTs: seconds(v.submittedAt as string),
    body: String(v.body ?? ""),
  }));
  const decision = String(n.reviewDecision ?? "");
  return {
    number: Number(n.number ?? 0),
    title: String(n.title ?? ""),
    body: String(n.body ?? ""),
    state: PULL_STATE[String(n.state ?? "")] ?? "open",
    draft: n.isDraft === true,
    author: String((n.author as Node | undefined)?.login ?? "ghost"),
    base: String(n.baseRefName ?? ""),
    head: String(n.headRefName ?? ""),
    createdTs: seconds(n.createdAt as string),
    updatedTs: seconds(n.updatedAt as string),
    mergedTs: seconds(n.mergedAt as string),
    additions: Number(n.additions ?? 0),
    deletions: Number(n.deletions ?? 0),
    labels: names(n.labels),
    reviewDecision: decision === "APPROVED" || decision === "CHANGES_REQUESTED" || decision === "REVIEW_REQUIRED" ? decision : "",
    url: String(n.url ?? ""),
    files,
    reviews,
    checks: toChecks(n),
    // `changedFiles` is the repository's count; `files` is one API page of at most 100.
    changedFiles: Number(n.changedFiles ?? files.length),
  } as GhPull & { changedFiles: number };
}

function toIssue(n: Node): GhIssue {
  return {
    number: Number(n.number ?? 0),
    title: String(n.title ?? ""),
    body: String(n.body ?? ""),
    state: String(n.state ?? "OPEN") === "CLOSED" ? "closed" : "open",
    author: String((n.author as Node | undefined)?.login ?? "ghost"),
    labels: names(n.labels),
    createdTs: seconds(n.createdAt as string),
    updatedTs: seconds(n.updatedAt as string),
    url: String(n.url ?? ""),
  };
}

/** Only what the provider needs from `fetch`, so a test can pass a plain function. */
export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export interface ApiOptions {
  /** Defaults to the first token `findToken` resolves for the repository's host. */
  token?: string;
  /** Injected in tests; defaults to `globalThis.fetch`. */
  fetch?: FetchLike;
  /** Milliseconds; the backoff between retries. 0 in tests. */
  backoffMs?: number;
}

export class ApiProvider implements GitHubProvider {
  readonly kind = "api" as const;
  private rate: RateLimit | undefined;

  constructor(private readonly opts: ApiOptions = {}) {}

  /** The rate limit reported by the last response, if any. */
  get rateLimit(): RateLimit | undefined {
    return this.rate;
  }

  private async query(endpoint: string, token: string, query: string, variables: Record<string, unknown>): Promise<Node> {
    const doFetch = this.opts.fetch ?? fetch;
    let last: GitHubApiError | undefined;
    for (let attempt = 0; attempt <= RETRIES; attempt++) {
      if (attempt > 0) await Bun.sleep((this.opts.backoffMs ?? 500) * 2 ** (attempt - 1));
      let res: Response;
      try {
        res = await doFetch(endpoint, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "user-agent": USER_AGENT },
          body: JSON.stringify({ query, variables }),
        });
      } catch (err) {
        last = new GitHubApiError(`cannot reach ${endpoint}: ${err instanceof Error ? err.message : String(err)}`, 0, true);
        continue;
      }
      if (res.status === 401 || res.status === 403) {
        // A secondary (abuse) rate limit is a 403 with `retry-after` and quota left, not a missing scope.
        const retryAfter = Number(res.headers.get("retry-after"));
        const exhausted = res.headers.get("x-ratelimit-remaining") === "0";
        const secondary = res.status === 403 && !exhausted && (retryAfter > 0 || /rate limit/i.test(await res.clone().text().catch(() => "")));
        throw new GitHubApiError(
          exhausted
            ? `GitHub rate limit reached; ${resetText(res.headers.get("x-ratelimit-reset"))}`
            : secondary
              ? `GitHub secondary rate limit hit; retry in ${retryAfter > 0 ? `${retryAfter}s` : "a minute"}`
              : res.status === 401
                ? "GitHub rejected the token (401). It is invalid or expired — try `gh auth login`."
                : "GitHub refused the request (403). The token is valid but lacks the `repo` scope for this repository.",
          res.status,
        );
      }
      if (res.status === 404) throw new GitHubApiError("no such repository, or the token cannot see it (404)", 404);
      if (res.status === 429 || res.status >= 500) {
        last = new GitHubApiError(`GitHub returned ${res.status}`, res.status, true);
        continue;
      }
      const body = (await res.json().catch(() => null)) as { data?: Node; errors?: { message?: string }[] } | null;
      if (!body) throw new GitHubApiError("GitHub returned a response that is not JSON", res.status);
      if (body.errors?.length) throw new GitHubApiError(`GitHub: ${body.errors.map((e) => e.message ?? "unknown error").join("; ")}`, res.status);
      if (!body.data) throw new GitHubApiError("GitHub returned no data", res.status);
      const limit = body.data.rateLimit as Node | undefined;
      if (limit) this.rate = { remaining: Number(limit.remaining ?? 0), resetTs: seconds(limit.resetAt as string) };
      return body.data;
    }
    throw last ?? new GitHubApiError("the request failed");
  }

  /** Walk `pullRequests`/`issues` pages until `stop` says enough. Returns the nodes and the repository node. */
  private async page(
    endpoint: string,
    token: string,
    query: string,
    ctx: ProviderContext,
    states: string[] | null,
    maxPages: number,
    want: number,
    field: "pullRequests" | "issues",
  ): Promise<{ nodes: Node[]; repo: Node | undefined }> {
    const out: Node[] = [];
    let after: string | null = null;
    let repo: Node | undefined;
    for (let p = 0; p < maxPages && out.length < want; p++) {
      const data = await this.query(endpoint, token, query, { owner: ctx.owner, name: ctx.name, first: PAGE, after, states });
      const r = data.repository as Node | null;
      if (!r) throw new GitHubApiError(`no such repository: ${ctx.slug}`, 404);
      repo ??= r;
      const conn = r[field] as Node | undefined;
      out.push(...nodesOf(conn));
      const info = conn?.pageInfo as Node | undefined;
      if (info?.hasNextPage !== true) break;
      after = String(info.endCursor ?? "");
    }
    return { nodes: out, repo };
  }

  async fetch(ctx: ProviderContext): Promise<ProviderResult> {
    const host = new URL(ctx.url).hostname;
    const endpoint = apiEndpoint(host);
    const token = this.opts.token ?? requireToken(host).token;
    const limit = Math.max(1, ctx.limit);

    // Every open pull request — "what is in flight" must be complete — plus a recent window of any
    // state. The four passes are independent, so they run together; the rate-limit cost is the same.
    const recentPages = Math.ceil(limit / PAGE);
    const [open, recent, openIssues, recentIssues] = await Promise.all([
      this.page(endpoint, token, PULLS_QUERY, ctx, ["OPEN"], OPEN_PAGES, Number.MAX_SAFE_INTEGER, "pullRequests"),
      this.page(endpoint, token, PULLS_QUERY, ctx, null, recentPages, limit, "pullRequests"),
      // Open issues are capped like the recent window: a repository can have thousands, and unlike
      // pull requests they do not change what is about to land on your branch.
      this.page(endpoint, token, ISSUES_QUERY, ctx, ["OPEN"], recentPages, limit, "issues"),
      this.page(endpoint, token, ISSUES_QUERY, ctx, null, recentPages, limit, "issues"),
    ]);

    const byNumber = new Map<number, GhPull>();
    for (const n of [...recent.nodes, ...open.nodes]) {
      const pull = toPull(n);
      if (pull.number > 0) byNumber.set(pull.number, pull);
    }
    const issues = new Map<number, GhIssue>();
    for (const n of [...recentIssues.nodes, ...openIssues.nodes]) {
      const issue = toIssue(n);
      if (issue.number > 0) issues.set(issue.number, issue);
    }

    const r = open.repo ?? recent.repo;
    const repo: GhRepo = {
      slug: ctx.slug,
      owner: ctx.owner,
      name: String(r?.name ?? ctx.name),
      url: ctx.url,
      description: String(r?.description ?? ""),
      defaultBranch: String((r?.defaultBranchRef as Node | undefined)?.name ?? ctx.defaultBranch),
      stars: Number(r?.stargazerCount ?? 0),
      openIssues: Number((r?.issues as Node | undefined)?.totalCount ?? 0),
    };
    const pulls = [...byNumber.values()].sort((a, b) => b.number - a.number);
    return {
      repo,
      pulls,
      issues: [...issues.values()].sort((a, b) => b.number - a.number),
      rateLimit: this.rate,
      truncated: pulls.filter((p) => (p as GhPull & { changedFiles?: number }).changedFiles! > p.files.length).map((p) => p.number),
    };
  }
}
