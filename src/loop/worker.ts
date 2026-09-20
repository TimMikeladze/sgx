/**
 * The worker: an agent that edits, in a worktree of its own.
 *
 * It runs through jev's provider spine, so the same request reaches a Claude or Codex CLI by
 * capability rather than by a hard-coded command, the model and effort asked for are sent or
 * rejected (never quietly lowered), and what it cost is reported separately from what it claimed.
 *
 * The worker never decides whether it succeeded. It returns a summary and the files it touched;
 * the loop runs the checks and `sgx-finish` reads both.
 */
import type { JSONValue } from "@jev/core";
import { loadJevProvider } from "./jev.ts";

/** Tiers, as `sgx-route` names them. */
export type Tier = "light" | "standard" | "deep";

export const TIER_EFFORT: Record<Tier, string> = { light: "low", standard: "medium", deep: "high" };

/**
 * Providers that advertise no effort levels at all. jev refuses an exact effort rather than
 * approximating it — fx's adapter throws `fx v0.0.10 does not support exact effort selection` —
 * so a tier reaches them as the tier alone, and the model is the only dial.
 */
export const NO_EFFORT = new Set(["fx"]);

export interface WorkRequest {
  /** What to do, in full: the symptom, the target, what failed last time. */
  brief: string;
  /** The worktree the worker may edit. Nothing outside it is writable. */
  directory: string;
  tier: Tier;
  /** Seconds before the worker is killed. */
  timeout?: number;
  provider?: string;
  model?: string;
  /** Hard cap in USD, where the provider supports one. */
  budgetUsd?: number;
}

export interface WorkResult {
  summary: string;
  changed: string[];
  /**
   * True when the provider reported that the run may have edited files before it failed. jev's
   * workspace rule: never fall back to another provider after edits may have begun.
   */
  mutated?: boolean;
  status: "done" | "blocked" | "needs-input";
  provider: string | null;
  model: string | null;
  /** What the provider reported, unchanged: a number, a subscription call, or nothing. */
  cost: JSONValue | null;
  usage: JSONValue | null;
}

/** What a worker must answer with. Anything else is rejected before the loop sees it. */
export const WORK_SCHEMA = {
  type: "object",
  properties: {
    summary: { type: "string" },
    changed: { type: "array", items: { type: "string" } },
    status: { type: "string", enum: ["done", "blocked", "needs-input"] },
  },
  required: ["summary", "status"],
  additionalProperties: false,
} as const;

const SYSTEM = [
  "You are fixing one defect in a repository, in a worktree of your own.",
  "Make the smallest change that fixes it. Do not reformat, do not refactor around it, do not fix anything you were not asked about.",
  "The tests are run for you afterwards; do not report success you have not seen.",
  "Answer with the structured output: a summary of what you changed and why, the files you changed, and a status.",
  "Use status 'blocked' when you could not make the change, and 'needs-input' when only a person can decide what the behaviour should be.",
].join(" ");

/** Run one worker. Throws `ProviderError` when no provider can take the request. */
export async function runWorker(req: WorkRequest): Promise<WorkResult> {
  const spine = await loadJevProvider();
  const request = spine.providerRequest("workspace", "workspace", {
    role: "worker",
    kind: "code",
    tier: req.tier,
    modalities: ["text"],
    // Edits and the commands a test needs; the directory is the worktree, not the repository.
    permissions: ["read", "write", "shell"],
    prompt: req.brief,
    schema: WORK_SCHEMA as unknown as JSONValue,
    directory: req.directory,
    target: spine.targetSpec({
      provider: req.provider ?? null,
      model: req.model ?? null,
      effort: req.provider && NO_EFFORT.has(req.provider) ? null : TIER_EFFORT[req.tier],
    }),
    limits: { timeout_seconds: req.timeout ?? 900, ...(req.budgetUsd ? { max_budget_usd: req.budgetUsd } : {}) },
    metadata: { system: SYSTEM },
  });
  const config = spine.loadProviderConfig({ role: "worker" });
  const registry = spine.makeDefaultRegistry(config);
  const result = (await spine.runProviderRequest(request, config, registry, {
    validate: (output: unknown) => (output && typeof output === "object" && typeof (output as { summary?: unknown }).summary === "string" ? null : "a worker must answer with a summary"),
  })) as unknown as {
    output: { summary: string; changed?: string[]; status?: string };
    target?: { provider?: { id?: string } };
    model: string | null;
    cost: JSONValue | null;
    usage: JSONValue | null;
    changed?: string[];
  };
  const status = result.output.status === "blocked" || result.output.status === "needs-input" ? result.output.status : "done";
  return {
    summary: result.output.summary,
    changed: result.output.changed ?? result.changed ?? [],
    status,
    provider: result.target?.provider?.id ?? null,
    model: result.model,
    cost: result.cost ?? null,
    usage: result.usage ?? null,
  };
}
