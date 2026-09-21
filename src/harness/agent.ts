/**
 * A structured agent call: the planner, the owner's proxy, a reviewer.
 *
 * These are read-only calls that must answer in a shape the harness can act on, which is exactly
 * what jev's spine already routes — `structured` mode, a JSON schema, an exact model and effort
 * that are sent or rejected but never quietly lowered. The worker's own call lives in
 * `src/loop/worker.ts`, because a workspace request has rules a structured one does not.
 */
import type { JSONValue } from "jevlang";
import { loadJevProvider } from "../loop/jev.ts";
import { NO_EFFORT } from "../loop/worker.ts";
import type { AgentTarget } from "./types.ts";

export interface StructuredRequest {
  /** The role jev routes by: `plan`, `owner`, `review`. */
  role: string;
  prompt: string;
  schema: JSONValue;
  /** The instruction that frames the answer, carried as the request's system metadata. */
  system?: string;
  target?: AgentTarget;
  /** A directory the call may read. Read-only: these agents never edit. */
  directory?: string;
  timeout?: number;
}

export interface StructuredResult {
  output: Record<string, JSONValue>;
  provider: string | null;
  model: string | null;
  cost: JSONValue | null;
  usage: JSONValue | null;
}

/** Run one structured call. Throws jev's `ProviderError` when nothing can serve it. */
export async function runStructured(req: StructuredRequest): Promise<StructuredResult> {
  const spine = await loadJevProvider();
  const target = req.target ?? {};
  const request = spine.providerRequest(req.role, "structured", {
    role: req.role,
    kind: "text",
    modalities: ["text"],
    permissions: ["read"],
    prompt: req.prompt,
    schema: req.schema,
    ...(req.directory ? { directory: req.directory } : {}),
    target: spine.targetSpec({
      provider: target.provider ?? null,
      model: target.model ?? null,
      // jev refuses an exact effort rather than approximating it, and some providers advertise
      // none at all; asking for one there is an error, not a preference.
      effort: target.provider && NO_EFFORT.has(target.provider) ? null : (target.effort ?? null),
    }),
    limits: { timeout_seconds: req.timeout ?? 300, ...(target.budgetUsd ? { max_budget_usd: target.budgetUsd } : {}) },
    ...(req.system ? { metadata: { system: req.system } } : {}),
  });
  const config = spine.loadProviderConfig({ role: req.role });
  const registry = spine.makeDefaultRegistry(config);
  const result = (await spine.runProviderRequest(request, config, registry)) as unknown as {
    output: Record<string, JSONValue>;
    target?: { provider?: { id?: string } };
    model: string | null;
    cost: JSONValue | null;
    usage: JSONValue | null;
  };
  return {
    output: result.output ?? {},
    provider: result.target?.provider?.id ?? null,
    model: result.model ?? null,
    cost: result.cost ?? null,
    usage: result.usage ?? null,
  };
}
