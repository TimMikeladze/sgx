/**
 * Profiles: who does the work, separately from how the work is done.
 *
 * A preset is a *flow* — stages, checks, a planner. A profile is a *cast* — which provider, model
 * and effort each role and tier asks for. Keeping them apart is what makes `--preset ship
 * --profile codex` a sentence rather than a combinatorial explosion of presets, and it is why
 * switching every call in a run to another CLI is one word rather than an edit.
 *
 * A profile adds no registry and no discovery: it writes the two keys `target.ts` already resolves
 * (`agents` by role, `tiers` by escalation level), and jev decides what can serve them. A profile
 * naming a provider jev has no command for fails in jev, by name — which is the right place for it
 * to fail, and the reason there is no list of "supported" providers here.
 */
import type { AgentTarget, HarnessConfig } from "./types.ts";

export interface Profile {
  description: string;
  /** By role: `plan`, `review`, `owner`, `worker`. */
  agents?: Record<string, AgentTarget>;
  /** By tier: `light`, `standard`, `deep` — and `kinds` under a tier for the usual exception. */
  tiers?: Record<string, AgentTarget>;
}

/** One provider for everything, with the effort ladder the tiers already mean. */
const solo = (provider: string, description: string, efforts: [string, string, string] | null = ["low", "medium", "high"]): Profile => ({
  description,
  agents: { plan: { provider }, review: { provider }, owner: { provider }, worker: { provider } },
  tiers: efforts
    ? { light: { provider, effort: efforts[0] }, standard: { provider, effort: efforts[1] }, deep: { provider, effort: efforts[2] } }
    // No effort at all: `null` clears the tier's own, because a CLI that advertises none is sent
    // an error rather than an approximation when one is asked for.
    : { light: { provider, effort: null }, standard: { provider, effort: null }, deep: { provider, effort: null } },
});

/**
 * The profiles this build ships with.
 *
 * The single-provider ones are the common case — "run all of this through Codex today". The mixed
 * ones are the argument for the concept: a reviewer that is not the author catches what an author
 * re-reading itself does not, and a light tier on a cheap CLI is most of a run's calls.
 */
export const PROFILES: Record<string, Profile> = {
  claude: solo("claude", "claude everywhere, low/medium/high by tier"),
  // Codex advertises `xhigh`, so the deep tier can actually mean it.
  codex: solo("codex", "codex everywhere, deep at xhigh", ["low", "medium", "xhigh"]),
  // fx grants read, write and shell together and has no exact effort selection, so none is asked
  // for: jev refuses an effort it cannot serve rather than approximating it.
  fx: solo("fx", "fx everywhere; no effort is asked for, because fx advertises none", null),
  opencode: solo("opencode", "opencode everywhere — the provider's own model choice stands", null),
  glm: solo("glm", "glm everywhere, for a GLM-backed CLI declared in .jev/providers.json", null),
  mixed: {
    description: "claude plans and writes, codex takes the deep tier, fx takes the light one",
    agents: { plan: { provider: "claude", effort: "high" }, review: { provider: "codex" }, owner: { provider: "claude", effort: "low" }, worker: { provider: "claude" } },
    tiers: {
      light: { provider: "fx", effort: null },
      standard: { provider: "claude", effort: "medium" },
      deep: { provider: "codex", effort: "xhigh" },
    },
  },
  cross: {
    description: "claude writes, codex reviews — the reviewer is never the author",
    agents: { plan: { provider: "claude", effort: "high" }, review: { provider: "codex", effort: "xhigh" }, owner: { provider: "claude", effort: "low" }, worker: { provider: "claude" } },
    tiers: { light: { provider: "claude", effort: "low" }, standard: { provider: "claude", effort: "medium" }, deep: { provider: "claude", effort: "high" } },
  },
  // Claude, kept cheap: sonnet does the routine tiers, opus only the deep one and the plan, and
  // nothing asks for more than `medium` — the effort, not the model, is most of a call's cost.
  cheap: {
    description: "claude on a budget: sonnet low/medium for routine work, opus medium for the deep tier and the plan",
    agents: {
      plan: { provider: "claude", model: "opus", effort: "medium" },
      review: { provider: "claude", model: "sonnet", effort: "medium" },
      owner: { provider: "claude", model: "sonnet", effort: "low" },
      worker: { provider: "claude", model: "sonnet" },
    },
    tiers: {
      light: { provider: "claude", model: "sonnet", effort: "low" },
      standard: { provider: "claude", model: "sonnet", effort: "medium" },
      deep: { provider: "claude", model: "opus", effort: "medium" },
    },
  },
  frugal: {
    description: "opencode does light and standard work, claude only the deep tier",
    agents: { plan: { provider: "opencode" }, review: { provider: "opencode" }, owner: { provider: "opencode" }, worker: { provider: "opencode" } },
    tiers: { light: { provider: "opencode", effort: null }, standard: { provider: "opencode", effort: null }, deep: { provider: "claude", effort: "high" } },
  },
};

/** The built-ins plus whatever the repository declared; a repository's name replaces a built-in. */
export function profilesOf(config: HarnessConfig): Record<string, Profile> {
  const declared = Object.entries(config.profiles ?? {}).map(([name, p]): [string, Profile] => [
    name,
    { description: p.description ?? "declared by this repository", ...(p.agents ? { agents: p.agents } : {}), ...(p.tiers ? { tiers: p.tiers } : {}) },
  ]);
  return { ...PROFILES, ...Object.fromEntries(declared) };
}

/** A profile by name, or null — the caller reports the name, because it knows where it came from. */
export function findProfile(config: HarnessConfig, name: string): Profile | null {
  return profilesOf(config)[name] ?? null;
}

/** `{...under, ...over}` per field, with `kinds` merged rather than replaced. */
function overlay(under: AgentTarget = {}, over: AgentTarget = {}): AgentTarget {
  const out: AgentTarget = { ...under, ...over };
  if (under.kinds || over.kinds) out.kinds = Object.fromEntries(
    [...new Set([...Object.keys(under.kinds ?? {}), ...Object.keys(over.kinds ?? {})])].map((kind) => [kind, overlay(under.kinds?.[kind], over.kinds?.[kind])]),
  );
  return out;
}

const merge = (under: Record<string, AgentTarget>, over: Record<string, AgentTarget>): Record<string, AgentTarget> =>
  Object.fromEntries([...new Set([...Object.keys(under), ...Object.keys(over)])].map((key) => [key, overlay(under[key], over[key])]));

/**
 * Apply a profile to a configuration.
 *
 * Like a preset, a profile is a *default*: a repository that wrote its own `agents` or `tiers`
 * meant them, so those win field by field. Everything else — the environment, `--provider`,
 * `--model` — is resolved later in `target.ts` and beats both.
 */
export function applyProfile(profile: Profile, config: HarnessConfig, configured: Set<string> = new Set()): HarnessConfig {
  const agents = configured.has("agents") ? merge(profile.agents ?? {}, config.agents) : merge(config.agents, profile.agents ?? {});
  const tiers = configured.has("tiers") ? merge(profile.tiers ?? {}, config.tiers) : merge(config.tiers, profile.tiers ?? {});
  return { ...config, agents, tiers };
}
