/**
 * `sgx loop`: from a symptom to a verified fix, on a branch of its own.
 *
 * ```text
 * LOCATE  sgx hunt, or a handle you already know
 * ROUTE   sgx-route picks a tier from the graph's own numbers, or hands it to a person
 * HUNT    on a retry, the failing checks are bisected into ranked suspects
 * WORK    a worker agent edits in an isolated worktree, through jev's provider spine
 * VERIFY  the loop runs the covering tests and re-checks for contract drift
 * FINISH  sgx-finish accepts, retries with what failed attached, asks, or gives up
 * COMMIT  one commit on the branch; landing it stays a separate, explicit step
 * ```
 *
 * Since `docs/harness.md`, none of that sequence lives here: it is a *flow* — a list of named
 * stages the harness engine runs — and a defect is one task through it. This file is what makes a
 * symptom into that task and the engine's result back into `FixResult`. The working tree is never
 * touched, and the loop runs the checks itself rather than taking the worker's word for them.
 */
import type { JSONValue } from "jevlang";
import { DEFAULT_FLOW, loadConfig } from "../harness/config.ts";
import { runTask, seedAgentFiles, type AttemptRecord, type TaskResult } from "../harness/engine.ts";
import { locateTarget, suspectsOf, SUSPECTS_SHOWN, type Located, type Suspect } from "../harness/locate.ts";
import type { FlowStep, HarnessConfig, TaskSpec } from "../harness/types.ts";
import type { Graph } from "../db/graph.ts";
import type { HuntResult, Verdict } from "./hunt.ts";
import type { Asker } from "./jev.ts";
import type { ProbeCommands } from "./runner.ts";
import type { Tier, WorkResult } from "./worker.ts";
import type { SessionLedger } from "../watch/ledger.ts";

export const DEFAULT_ATTEMPTS = 3;
/**
 * Estimated tokens of packed context a brief may carry. Larger than `sgx context`'s default,
 * because this reader is about to edit the code rather than answer a question about it — and the
 * ledger means the second attempt spends most of it on what the first did not already send.
 */
export const BRIEF_BUDGET = 3000;

/** A defect's flow is the harness's default one; `sgx loop` is one task through it. */
export const FIX_FLOW: FlowStep[] = DEFAULT_FLOW;

export { seedAgentFiles, locateTarget, suspectsOf, SUSPECTS_SHOWN };
export type { Located, Suspect };

export interface FixOptions {
  /** Skip the hunt: fix this symbol. */
  target?: string;
  attempts?: number;
  asker?: Asker | null;
  /** Do everything except call a worker; report the brief it would have sent. */
  dryRun?: boolean;
  provider?: string;
  model?: string;
  budgetUsd?: number;
  /** Replace the worker, for tests. */
  work?: (brief: string, directory: string, tier: Tier) => Promise<WorkResult>;
  /** Replace the verification step, for tests. */
  verify?: (directory: string, tests: string[]) => Promise<{ passed: boolean; detail: string }>;
  commands?: ProbeCommands | null;
  /** Keep the worker journal in memory instead of `.sgx/journal.db`. Tests use it. */
  memoryJournal?: boolean;
  /**
   * The ledger the brief's context is deduped against. One is made per run by default; passing one
   * shares it across tasks, so two workers on one repository do not both pay for the same bodies.
   */
  ledger?: SessionLedger;
  /** Budget, in estimated tokens, for the packed context in the brief. */
  contextBudget?: number;
  /**
   * What the worktree is cut from. `HEAD` by default; `sgx loop tasks` passes the branch of the
   * task before it when two tasks overlap, so the second builds on the first instead of conflicting
   * with it.
   */
  base?: string;
  /** A target the caller already located, so the loop does not hunt for it twice. */
  located?: Located;
}

export interface Attempt {
  n: number;
  tier: Tier;
  summary: string;
  status: string;
  changed: string[];
  passed: boolean;
  newDrift: number;
  detail: string;
  finish: Verdict;
  provider: string | null;
  model: string | null;
  cost: JSONValue | null;
  /** Set when the provider failed after it may already have written files (jev's `mutated`). */
  mutated?: boolean;
}

export interface FixResult {
  symptom: string;
  /** What is being fixed, once located. */
  target: { handle: string; qualname: string; path: string; line: number } | null;
  hunt: HuntResult | null;
  route: Verdict;
  tier: Tier | null;
  /** The branch the work is on, and the worktree it happened in (removed afterwards). */
  branch: string | null;
  attempts: Attempt[];
  decision: Verdict;
  /** `git diff --stat` of the accepted work. */
  diffstat: string;
  requests: number;
  judged: boolean;
  brief: string;
  /**
   * True when a worker failed after it may have edited the worktree. The loop stops there and the
   * branch is kept with the partial work on it, because that is the one case worth looking at.
   */
  mutated: boolean;
  /** What the last retry's hunt made of the failing test: ranked suspects, and what covers them. */
  suspects: Suspect[];
  /** What the brief's packed context cost and what the ledger kept out of it. */
  context: { tokens: number; budget: number; references: number; savedBytes: number } | null;
}

/** The configuration a defect runs under: the repository's, with the loop's attempts and budget. */
export function fixConfig(root: string, opts: FixOptions): HarnessConfig {
  return loadConfig(root, {
    attempts: opts.attempts ?? DEFAULT_ATTEMPTS,
    contextBudget: opts.contextBudget ?? BRIEF_BUDGET,
  });
}

/** The engine's per-attempt record, as `sgx loop` has always reported it. */
const asAttempt = (a: AttemptRecord): Attempt => ({
  n: a.n, tier: a.tier, summary: a.summary, status: a.status, changed: a.changed,
  passed: a.passed, newDrift: a.newDrift, detail: a.detail, finish: a.finish,
  provider: a.provider, model: a.model, cost: a.cost,
  ...(a.mutated ? { mutated: true } : {}),
});

/** The engine's result, as `sgx loop`'s. */
export function asFixResult(symptom: string, result: TaskResult): FixResult {
  const target = result.facts?.target;
  return {
    symptom,
    target: target ? { handle: target.handle, qualname: target.qualname, path: target.path, line: target.line } : null,
    hunt: result.hunt,
    route: result.route,
    tier: result.attempts.length > 0 || result.decision.target === "accept" ? result.run.tier : (result.route.action === "assign" ? result.run.tier : null),
    branch: result.branch,
    attempts: result.attempts.map(asAttempt),
    decision: result.decision,
    diffstat: result.diffstat,
    requests: result.requests,
    judged: result.judged,
    brief: result.brief,
    mutated: result.mutated,
    suspects: result.suspects,
    context: result.context,
  };
}

/** Locate, fix, verify. Returns without touching the repository's working tree. */
export async function fix(graph: Graph, root: string, symptom: string, opts: FixOptions = {}): Promise<FixResult> {
  const config = fixConfig(root, opts);
  const task: TaskSpec = {
    id: `fix-${Date.now().toString(36)}`,
    title: symptom.slice(0, 60),
    kind: "code",
    brief: symptom,
    ...(opts.target ? { target: opts.target } : {}),
  };
  const result = await runTask(graph, root, task, {
    config,
    branchPrefix: "sgx/fix-",
    // A defect is a change to code that exists: without a symbol there is nothing to fix, and the
    // loop says so rather than handing a worker an empty brief.
    requireTarget: true,
    ...(opts.asker !== undefined ? { asker: opts.asker } : {}),
    ...(opts.ledger ? { ledger: opts.ledger } : {}),
    ...(opts.base ? { base: opts.base } : {}),
    ...(opts.dryRun ? { dryRun: true } : {}),
    ...(opts.memoryJournal ? { memoryJournal: true } : {}),
    ...(opts.commands !== undefined ? { commands: opts.commands } : {}),
    ...(opts.located ? { located: opts.located } : {}),
    ...(opts.provider ? { provider: opts.provider } : {}),
    ...(opts.model ? { model: opts.model } : {}),
    ...(opts.budgetUsd ? { budgetUsd: opts.budgetUsd } : {}),
    ...(opts.work ? { work: (brief, dir, tier) => opts.work!(brief, dir, tier) } : {}),
    ...(opts.verify
      ? {
          verify: async (dir: string, tests: string[]) => {
            const one = await opts.verify!(dir, tests);
            return [{ name: "tests", kind: "tests" as const, passed: one.passed, optional: false, skipped: false, detail: one.detail, ms: 0 }];
          },
        }
      : {}),
  });
  return asFixResult(symptom, result);
}
