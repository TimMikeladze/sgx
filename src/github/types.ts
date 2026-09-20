/** The slice of GitHub sgx models. Every record is a cache of someone else's truth. */

export interface RepoRef {
  /** `owner/name`. */
  slug: string;
  owner: string;
  name: string;
  url: string;
  defaultBranch: string;
}

export interface GhRepo extends RepoRef {
  description: string;
  stars: number;
  openIssues: number;
}

export type PullState = "open" | "merged" | "closed";

export interface GhPullFile {
  path: string;
  status: "added" | "modified" | "removed";
  additions: number;
  deletions: number;
}

export interface GhReview {
  id: string;
  author: string;
  state: "APPROVED" | "CHANGES_REQUESTED" | "COMMENTED";
  submittedTs: number;
  body: string;
}

export interface GhCheck {
  id: string;
  name: string;
  status: "queued" | "in_progress" | "completed";
  conclusion: "success" | "failure" | "neutral" | "";
  url: string;
}

export interface GhPull {
  number: number;
  title: string;
  body: string;
  state: PullState;
  draft: boolean;
  author: string;
  base: string;
  head: string;
  createdTs: number;
  updatedTs: number;
  mergedTs: number;
  additions: number;
  deletions: number;
  labels: string[];
  reviewDecision: "APPROVED" | "CHANGES_REQUESTED" | "REVIEW_REQUIRED" | "";
  url: string;
  files: GhPullFile[];
  reviews: GhReview[];
  checks: GhCheck[];
}

export interface GhIssue {
  number: number;
  title: string;
  body: string;
  state: "open" | "closed";
  author: string;
  labels: string[];
  createdTs: number;
  updatedTs: number;
  url: string;
}

/** What a provider is handed: which repository to fetch, and how much history to pull in. */
export interface ProviderContext extends RepoRef {
  /** Cap on pull requests and issues fetched beyond the open set. */
  limit: number;
}

/** What GitHub's rate limiter said on the last response. */
export interface RateLimit {
  remaining: number;
  /** Unix seconds when the budget resets. */
  resetTs: number;
}

export interface ProviderResult {
  repo: GhRepo;
  pulls: GhPull[];
  issues: GhIssue[];
  rateLimit?: RateLimit;
  /** Pull requests whose file list the API truncated, by number. */
  truncated?: number[];
}

/** One source of GitHub data: the live API, or recorded responses replayed from disk. */
export interface GitHubProvider {
  readonly kind: "fixture" | "api";
  fetch(ctx: ProviderContext): Promise<ProviderResult>;
}
