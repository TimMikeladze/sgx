/** Choosing a provider, deciding when to reach the network, and storing what comes back. */
import { basename } from "node:path";
import type { Graph } from "../db/graph.ts";
import { listRemotes } from "../git/query.ts";
import { readRefs, storeRefs } from "../git/refs.ts";
import { ApiProvider } from "./api.ts";
import { fixtureProvider } from "./fixture.ts";
import { readRepo, storeGithub, type SyncSummary } from "./store.ts";
import type { GitHubProvider, ProviderContext, RepoRef } from "./types.ts";

/** Pull requests and issues fetched beyond the open set, which is always complete. */
export const DEFAULT_LIMIT = 100;
/** A read command refreshes a cache older than this; `sgx github sync` ignores it. */
export const REFRESH_MS = 15 * 60 * 1000;

/**
 * The repository this graph is a checkout of: the `origin` remote when there is one (any GitHub-like
 * host), else a local slug from the directory name so a repo with no remote still has a page.
 */
export function repoRef(graph: Graph): RepoRef {
  const remotes = listRemotes(graph);
  const origin = remotes.find((r) => r.name === "origin" && r.owner) ?? remotes.find((r) => r.owner);
  const head = graph.stmt<{ name: string }, []>("SELECT name FROM branches WHERE is_head = 1 LIMIT 1").get();
  const defaultBranch = graph.stmt<{ name: string }, []>("SELECT name FROM branches WHERE name IN ('main','master') ORDER BY name LIMIT 1").get()?.name ?? head?.name ?? "main";
  if (origin) {
    return { slug: `${origin.owner}/${origin.repo}`, owner: origin.owner, name: origin.repo, url: `https://${origin.host || "github.com"}/${origin.owner}/${origin.repo}`, defaultBranch };
  }
  const name = basename(graph.root) || "repo";
  return { slug: `local/${name}`, owner: "local", name, url: `https://github.com/local/${name}`, defaultBranch };
}

export function providerContext(graph: Graph, limit = DEFAULT_LIMIT): ProviderContext {
  return { ...repoRef(graph), limit };
}

/** Recorded responses on disk win over the network; otherwise the live API. */
export function resolveProvider(graph: Graph): GitHubProvider {
  return fixtureProvider(graph.root) ?? new ApiProvider();
}

/** True when this repository has no GitHub remote, so there is nothing to sync. */
export function hasRemote(graph: Graph): boolean {
  return repoRef(graph).owner !== "local";
}

export interface SyncOptions {
  provider?: GitHubProvider;
  limit?: number;
  now?: number;
}

/** `SGX_OFFLINE=1` means no network — it blocks the API provider, never recorded responses on disk. */
export const isOffline = (): boolean => process.env.SGX_OFFLINE === "1";

export async function syncGithub(graph: Graph, opts: SyncOptions = {}): Promise<SyncSummary> {
  const now = opts.now ?? Date.now();
  const provider = opts.provider ?? resolveProvider(graph);
  if (provider.kind === "api" && isOffline()) {
    throw new Error("SGX_OFFLINE=1 is set, so sgx will not reach GitHub. Unset it, or put recorded responses in .sgx/github.json.");
  }
  // Adding a remote does not move HEAD, so the indexer would not have re-read it — and the remote
  // is exactly what says which repository this is.
  const refs = await readRefs(graph.root).catch(() => null);
  if (refs) graph.tx(() => storeRefs(graph, refs));
  const result = await provider.fetch(providerContext(graph, opts.limit));
  return graph.tx(() => storeGithub(graph, result, provider.kind, now));
}

export interface EnsureOptions extends SyncOptions {
  /** Never reach the network; answer from whatever is cached. */
  offline?: boolean;
  /** Refresh even when the cache is fresh. */
  force?: boolean;
}

export interface EnsureResult {
  synced: SyncSummary | null;
  /** Why no sync happened, for the caller to print. Empty when one did. */
  skipped: "" | "offline" | "fresh" | "no-remote";
  error: Error | null;
}

/**
 * Refresh before a read when the cache is empty or older than 15 minutes. A failed refresh keeps the
 * cache and reports the error rather than emptying the tables, so a flight without wifi still shows
 * the pull requests you synced this morning.
 */
export async function ensureSynced(graph: Graph, opts: EnsureOptions = {}): Promise<EnsureResult> {
  const now = opts.now ?? Date.now();
  const cached = readRepo(graph);
  if (!opts.force && cached && now - cached.syncedTs < REFRESH_MS) return { synced: null, skipped: "fresh", error: null };
  const provider = opts.provider ?? resolveProvider(graph);
  // A repository with no GitHub remote can never sync, whatever the network says — report that first.
  if (provider.kind === "api" && !hasRemote(graph)) return { synced: null, skipped: "no-remote", error: null };
  // Offline blocks the network provider; recorded responses on disk are not a network call.
  if (provider.kind === "api" && (opts.offline || isOffline())) return { synced: null, skipped: "offline", error: null };
  try {
    return { synced: await syncGithub(graph, { ...opts, provider, now }), skipped: "", error: null };
  } catch (err) {
    return { synced: null, skipped: "", error: err instanceof Error ? err : new Error(String(err)) };
  }
}
