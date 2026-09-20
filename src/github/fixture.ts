/**
 * The fixture provider reads a JSON file instead of calling anything. It is how the real API
 * provider will be tested, and how a team can pin a demo to a known set of pull requests.
 * Path: `$SGX_GITHUB_FIXTURE`, else `<root>/.sgx/github.json`.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { SGX_DIR } from "../db/graph.ts";
import type { GhCheck, GhIssue, GhPull, GhPullFile, GhRepo, GhReview, GitHubProvider, ProviderContext, ProviderResult } from "./types.ts";

export const FIXTURE_FILE = "github.json";

export function fixturePath(root: string): string {
  return process.env.SGX_GITHUB_FIXTURE || join(root, SGX_DIR, FIXTURE_FILE);
}

const str = (v: unknown, fallback = ""): string => (typeof v === "string" ? v : fallback);
const num = (v: unknown, fallback = 0): number => (typeof v === "number" && Number.isFinite(v) ? v : fallback);
const bool = (v: unknown): boolean => v === true;
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const strings = (v: unknown): string[] => list(v).filter((x): x is string => typeof x === "string");
const obj = (v: unknown): Record<string, unknown> => (typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {});

const oneOf = <T extends string>(v: unknown, allowed: readonly T[], fallback: T): T => (allowed.includes(v as T) ? (v as T) : fallback);

function toFile(v: unknown): GhPullFile {
  const o = obj(v);
  return { path: str(o.path), status: oneOf(o.status, ["added", "modified", "removed"] as const, "modified"), additions: num(o.additions), deletions: num(o.deletions) };
}

function toReview(v: unknown, i: number): GhReview {
  const o = obj(v);
  return {
    id: str(o.id, `r${i + 1}`),
    author: str(o.author),
    state: oneOf(o.state, ["APPROVED", "CHANGES_REQUESTED", "COMMENTED"] as const, "COMMENTED"),
    submittedTs: num(o.submittedTs),
    body: str(o.body),
  };
}

function toCheck(v: unknown, i: number): GhCheck {
  const o = obj(v);
  return {
    id: str(o.id, `c${i + 1}`),
    name: str(o.name),
    status: oneOf(o.status, ["queued", "in_progress", "completed"] as const, "completed"),
    conclusion: oneOf(o.conclusion, ["success", "failure", "neutral", ""] as const, "success"),
    url: str(o.url),
  };
}

function toPull(v: unknown): GhPull {
  const o = obj(v);
  return {
    number: num(o.number),
    title: str(o.title),
    body: str(o.body),
    state: oneOf(o.state, ["open", "merged", "closed"] as const, "open"),
    draft: bool(o.draft),
    author: str(o.author),
    base: str(o.base, "main"),
    head: str(o.head),
    createdTs: num(o.createdTs),
    updatedTs: num(o.updatedTs),
    mergedTs: num(o.mergedTs),
    additions: num(o.additions),
    deletions: num(o.deletions),
    labels: strings(o.labels),
    reviewDecision: oneOf(o.reviewDecision, ["APPROVED", "CHANGES_REQUESTED", "REVIEW_REQUIRED", ""] as const, ""),
    url: str(o.url),
    files: list(o.files).map(toFile).filter((f) => f.path !== ""),
    reviews: list(o.reviews).map(toReview),
    checks: list(o.checks).map(toCheck),
  };
}

function toIssue(v: unknown): GhIssue {
  const o = obj(v);
  return {
    number: num(o.number),
    title: str(o.title),
    body: str(o.body),
    state: oneOf(o.state, ["open", "closed"] as const, "open"),
    author: str(o.author),
    labels: strings(o.labels),
    createdTs: num(o.createdTs),
    updatedTs: num(o.updatedTs),
    url: str(o.url),
  };
}

export class FixtureProvider implements GitHubProvider {
  readonly kind = "fixture" as const;
  constructor(private readonly file: string) {}

  async fetch(ctx: ProviderContext): Promise<ProviderResult> {
    const raw = obj(JSON.parse(readFileSync(this.file, "utf8")));
    const r = obj(raw.repo);
    const repo: GhRepo = {
      slug: str(r.slug, ctx.slug),
      owner: str(r.owner, ctx.owner),
      name: str(r.name, ctx.name),
      url: str(r.url, ctx.url),
      defaultBranch: str(r.defaultBranch, ctx.defaultBranch),
      description: str(r.description),
      stars: num(r.stars),
      openIssues: num(r.openIssues),
    };
    const pulls = list(raw.pulls).map(toPull).filter((p) => p.number > 0);
    const issues = list(raw.issues).map(toIssue).filter((i) => i.number > 0);
    return { repo, pulls, issues };
  }
}

/** A fixture when one is on disk, else null. */
export function fixtureProvider(root: string): FixtureProvider | null {
  const file = fixturePath(root);
  return existsSync(file) ? new FixtureProvider(file) : null;
}
