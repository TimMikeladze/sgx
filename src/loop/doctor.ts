/**
 * `sgx loop doctor`: can this repository run a worker, and what has it spent?
 *
 * Two questions, and neither is answered by guessing. The first is `discoverProviders` rendered —
 * each provider asked whether its CLI exists, is authenticated, and what it charges. The second is
 * `.sgx/work.jsonl`, the loop's own record of every worker run, summed in the three buckets a
 * provider can report and never across them: a subscription call has no dollar value, and inventing
 * one for fx — which reports no price at all — would be the one dishonest number in the harness.
 */
import type { JSONValue } from "jevlang";
import { loadJevProvider } from "./jev.ts";
import { readWork, spendOf, type Spend } from "./record.ts";

/** One provider, as discovery found it. */
export interface ProviderHealth {
  id: string;
  /** `ready`, `logged-out`, `missing` — whatever the adapter's own `availability` says. */
  status: string;
  version: string | null;
  /** `reported-usd`, `subscription` or `unreported`: what a run through it will be able to say. */
  billing: string;
  detail: string | null;
  /** Effort levels it accepts. Empty means a tier must reach it as a tier (`NO_EFFORT`). */
  efforts: string[];
  /** Workers it will run at once — the cap `sgx loop tasks` schedules against. */
  maxParallel: number;
  /** Whether it can take a worker at all: workspace mode, with read, write and shell. */
  worker: boolean;
}

export interface DoctorReport {
  providers: ProviderHealth[];
  /** The provider a worker request would resolve to right now, and why not, when it would not. */
  chosen: { provider: string; model: string | null; effort: string | null } | null;
  rejections: { provider: string; kind: string; detail: string | null }[];
  spend: Spend;
  /** Set when the provider spine itself could not be loaded; everything else is then empty. */
  error?: string;
}

const WORKER_PERMISSIONS = ["read", "write", "shell"];

/** Whether a provider's declared capabilities admit a worker request at all. */
export function takesWorker(caps: { modes: string[]; permissions: string[] }): boolean {
  return caps.modes.includes("workspace") && WORKER_PERMISSIONS.every((p) => caps.permissions.includes(p));
}

/** Discover every provider, resolve what a worker would use, and read what the loop has spent. */
export async function doctor(root: string, opts: { refresh?: boolean; tier?: string } = {}): Promise<DoctorReport> {
  const spend = spendOf(readWork(root));
  let spine: Awaited<ReturnType<typeof loadJevProvider>>;
  try {
    spine = await loadJevProvider();
  } catch (err) {
    return { providers: [], chosen: null, rejections: [], spend, error: err instanceof Error ? err.message : String(err) };
  }
  const config = spine.loadProviderConfig({ role: "worker" });
  const registry = spine.makeDefaultRegistry(config);
  const found = await spine.discoverProviders(registry, { refresh: opts.refresh ?? false });
  const providers: ProviderHealth[] = found.map(({ provider, availability }) => ({
    id: provider.id,
    status: availability.status,
    version: availability.version ?? null,
    billing: availability.billing,
    detail: availability.detail ?? null,
    efforts: [...provider.caps.efforts],
    maxParallel: provider.caps.maxParallel,
    worker: takesWorker(provider.caps),
  }));

  // The same request `runWorker` builds, resolved but not run: it says which provider would take
  // the next worker and, for each that would not, the reason in the adapter's own words.
  const request = spine.providerRequest("workspace", "workspace", {
    role: "worker",
    kind: "code",
    tier: opts.tier ?? "standard",
    modalities: ["text"],
    permissions: WORKER_PERMISSIONS,
    prompt: "",
    schema: null as unknown as JSONValue,
    directory: root,
  });
  try {
    const resolution = await spine.resolveProvider(request, config, registry);
    return {
      providers,
      chosen: { provider: resolution.target.provider.id, model: resolution.target.model, effort: resolution.target.effectiveEffort },
      rejections: resolution.rejections.map((r) => ({ provider: r.provider, kind: r.kind, detail: r.detail })),
      spend,
    };
  } catch (err) {
    const rejections = (err as { attempts?: unknown; rejections?: { provider: string; kind: string; detail: string | null }[] })?.rejections ?? [];
    return { providers, chosen: null, rejections, spend, error: err instanceof Error ? err.message : String(err) };
  }
}
