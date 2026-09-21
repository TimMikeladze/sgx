/**
 * Which model does this piece of work, and who decided.
 *
 * Every call the harness makes names a **role** (`worker`, `plan`, `review`, `owner`) and, for a
 * worker, a **tier** (`light`, `standard`, `deep`) and a **task kind** (`code`, `docs`, …). A
 * target — provider, model, effort, budget — is resolved from those by a fixed precedence, one
 * field at a time:
 *
 * ```text
 * profile  →  agents.<role>  →  tiers.<tier>  →  tiers.<tier>.kinds.<kind>  →  environment  →  command line
 * ```
 *
 * Later wins, per field: a tier may raise the model without touching the provider a role chose, and
 * `--model` on one run beats all of it without editing anything. A profile is the bottom layer —
 * a named cast of providers (`--profile codex`) that the repository's own `agents` and `tiers`
 * override field by field, which is why it is folded into them before anything is resolved. Roles express purpose, tiers
 * express escalation, kinds express the one exception a repository keeps making, and the command
 * line is for this run only — which is jev-ship's rule, kept.
 *
 * What is *not* here: discovery, capability routing and fallback. That is jev's
 * (`.jev/providers.json`), and a second registry beside it was the one thing the design said not
 * to build. A target says what to ask for; jev decides what can serve it, and refuses an exact
 * model or effort rather than quietly lowering it.
 */
import type { AgentTarget, HarnessConfig } from "./types.ts";

/** Where each field of a resolved target came from. Printed by `sgx build agents`. */
export type Source = "profile" | "role" | "tier" | "kind" | "env" | "flag" | "default";

export interface ResolvedTarget {
  provider: string | null;
  model: string | null;
  effort: string | null;
  budgetUsd: number | null;
  /** Per field, the layer that set it. */
  sources: Record<"provider" | "model" | "effort" | "budgetUsd", Source>;
}

/** The profile the environment asks for: `SGX_PROFILE=codex sgx build …`, with no file edited. */
export const PROFILE_ENV = "SGX_PROFILE";

/** The environment a run may be steered by, without editing anything. */
export const ENV_KEYS = {
  provider: "SGX_PROVIDER",
  model: "SGX_MODEL",
  effort: "SGX_EFFORT",
  budgetUsd: "SGX_BUDGET_USD",
} as const;

/** What the environment asks for, if anything. */
export function envTarget(env: Record<string, string | undefined> = process.env): AgentTarget {
  const out: AgentTarget = {};
  if (env[ENV_KEYS.provider]) out.provider = env[ENV_KEYS.provider];
  if (env[ENV_KEYS.model]) out.model = env[ENV_KEYS.model];
  if (env[ENV_KEYS.effort]) out.effort = env[ENV_KEYS.effort];
  const budget = Number(env[ENV_KEYS.budgetUsd]);
  if (env[ENV_KEYS.budgetUsd] && Number.isFinite(budget)) out.budgetUsd = budget;
  return out;
}

export interface ResolveOptions {
  role: string;
  /** For a worker: which tier the route policy chose, and what kind of task it is. */
  tier?: string;
  kind?: string;
  /** A flow step's own `{"stage": "work", "model": "…"}`, which binds to that step only. */
  step?: AgentTarget;
  /** `--provider`, `--model`, `--budget`: this run only, above everything. */
  flags?: AgentTarget;
  env?: Record<string, string | undefined>;
}

const LAYER_FIELDS = ["provider", "model", "effort", "budgetUsd"] as const;

/** Resolve one target, and record which layer set each field. Side-effect free. */
export function resolveTarget(config: HarnessConfig, opts: ResolveOptions): ResolvedTarget {
  const role = config.agents[opts.role] ?? {};
  const tier = opts.tier ? (config.tiers[opts.tier] ?? {}) : {};
  const kind = opts.kind ? (tier.kinds?.[opts.kind] ?? {}) : {};
  const layers: [Source, AgentTarget][] = [
    ["role", role],
    ["tier", tier],
    ["kind", kind],
    ["env", envTarget(opts.env)],
    // A flow step is as specific as a flag and is written down, so it sits just under one.
    ["flag", opts.step ?? {}],
    ["flag", opts.flags ?? {}],
  ];
  const out: ResolvedTarget = {
    provider: null,
    model: null,
    effort: null,
    budgetUsd: null,
    sources: { provider: "default", model: "default", effort: "default", budgetUsd: "default" },
  };
  for (const [source, layer] of layers) {
    for (const field of LAYER_FIELDS) {
      const value = layer[field];
      if (value === undefined) continue;
      (out as unknown as Record<string, unknown>)[field] = value;
      out.sources[field] = source;
    }
  }
  return out;
}

/** The plain target, for the callers that only need what to ask for. */
export function targetOf(config: HarnessConfig, opts: ResolveOptions): AgentTarget {
  const resolved = resolveTarget(config, opts);
  return {
    ...(resolved.provider ? { provider: resolved.provider } : {}),
    ...(resolved.model ? { model: resolved.model } : {}),
    ...(resolved.effort ? { effort: resolved.effort } : {}),
    ...(resolved.budgetUsd !== null ? { budgetUsd: resolved.budgetUsd } : {}),
  };
}

/** A flow step's own target fields, if it named any. */
export function stepTarget(options: Record<string, unknown>): AgentTarget {
  const out: AgentTarget = {};
  for (const field of ["provider", "model", "effort"] as const) {
    if (typeof options[field] === "string") out[field] = options[field] as string;
  }
  if (typeof options.budgetUsd === "number") out.budgetUsd = options.budgetUsd;
  return out;
}

/** Every role and tier this configuration would use, resolved — what `sgx build agents` prints. */
export function resolveAll(config: HarnessConfig, opts: { kinds?: string[]; flags?: AgentTarget; env?: Record<string, string | undefined> } = {}): {
  roles: { role: string; target: ResolvedTarget }[];
  workers: { tier: string; kind: string | null; target: ResolvedTarget }[];
} {
  const base = { ...(opts.flags ? { flags: opts.flags } : {}), ...(opts.env ? { env: opts.env } : {}) };
  const roles = ["plan", "review", "owner"].map((role) => ({ role, target: resolveTarget(config, { role, ...base }) }));
  const workers: { tier: string; kind: string | null; target: ResolvedTarget }[] = [];
  for (const tier of Object.keys(config.tiers)) {
    workers.push({ tier, kind: null, target: resolveTarget(config, { role: "worker", tier, ...base }) });
    for (const kind of opts.kinds ?? Object.keys(config.tiers[tier]?.kinds ?? {})) {
      workers.push({ tier, kind, target: resolveTarget(config, { role: "worker", tier, kind, ...base }) });
    }
  }
  return { roles, workers };
}
