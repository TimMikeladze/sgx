/**
 * The stages, by name.
 *
 * This is where `fix()`'s hard-coded sequence went. Each step it performed is one stage with a
 * name, reading and writing a shared `StageContext`; a flow is a list of those names, so the
 * repository decides the order, which stages it wants, and what options they take. A stage that
 * does not exist in a repository's own source can be written in TypeScript and registered, and a
 * shell step needs no code at all — `{"stage": "command", "run": "bun run typecheck"}`.
 *
 * Every stage returns a status the engine acts on: `ok` (carry on), `retry` (this attempt is over,
 * try again with what went wrong attached), `accept` (the task is done), `stop` (the task is over
 * and not accepted), `wait` (a person must answer something first).
 */
import type { JSONValue } from "jevlang";
import { packContext } from "../context/pack.ts";
import { hunt } from "../loop/hunt.ts";
import { finishPolicy, type FinishInput } from "../loop/policies/finish.ts";
import { routePolicy, type RouteInput } from "../loop/policies/route.ts";
import { providerFailure, type Tier } from "../loop/worker.ts";
import { gitOk } from "../git/git.ts";
import { runStructured } from "./agent.ts";
import { changedFiles, driftOf, failureDetail, passed, runCommand } from "./checks.ts";
import { renderBrief } from "./brief.ts";
import { stepTarget, targetOf } from "./target.ts";
import { suspectsOf } from "./locate.ts";
import { answerQuestion } from "./owner.ts";
import type { FlowStep, Stage, StageContext, StageOutcome } from "./types.ts";

const TIERS = new Set(["light", "standard", "deep"]);

/** `sgx-route`: what does this task need? The counts are the graph's; two questions are left. */
export const routeStage: Stage = {
  name: "route",
  async run(ctx): Promise<StageOutcome> {
    const input: RouteInput = {
      brief: ctx.task.brief,
      target: ctx.facts.target ? `${ctx.facts.target.qualname}  ${ctx.facts.target.path}:${ctx.facts.target.line}` : (ctx.task.files ?? []).join(", ") || ctx.task.title,
      source: ctx.facts.source,
      callers: ctx.facts.callers,
      callerFiles: ctx.facts.callerFiles,
      tests: ctx.facts.tests.length,
      drift: ctx.facts.drift,
      risk: ctx.facts.risk,
      churn: 0,
      attempt: ctx.run.attempt,
    };
    const verdict = await ctx.ask(await routePolicy(), input as unknown as JSONValue);
    ctx.log("route", { action: verdict.action, target: verdict.target, reason: verdict.reason });
    if (verdict.action === "clarify") {
      return { status: "wait", reason: verdict.question ?? verdict.reason ?? "the brief does not say what the code should do" };
    }
    if (verdict.action !== "assign") {
      return { status: "stop", reason: verdict.reason ?? "routed away from the harness" };
    }
    if (verdict.target && TIERS.has(verdict.target)) ctx.run.tier = verdict.target as Tier;
    return { status: "ok", ...(verdict.reason ? { reason: verdict.reason } : {}) };
  },
};

/**
 * The retry is a bisect, not a re-prompt.
 *
 * A failing check is a symptom, and `hunt` already turns one into ranked suspects plus the tests
 * that separate them. No probe is run: the harness is about to run the checks itself, so the hunt
 * plans and ranks and stops. On the first attempt there is nothing to hunt and the stage is free.
 */
export const huntStage: Stage = {
  name: "hunt",
  async run(ctx): Promise<StageOutcome> {
    if (!ctx.previous || !ctx.facts.target) return { status: "ok" };
    const result = await hunt(ctx.graph, ctx.root, `${ctx.task.brief}\n\n${ctx.previous.detail}`, {
      ...(ctx.asker === null ? { asker: null } : { asker: ctx.asker }),
      runner: null,
      dryRun: true,
    }).catch(() => null);
    if (!result) return { status: "ok", reason: "the hunt could not run" };
    ctx.spend.requests += result.requests;
    const found = suspectsOf(result);
    ctx.suspects = found.suspects;
    ctx.suspectTests = found.tests;
    ctx.log("hunt", { suspects: found.suspects.length });
    return { status: "ok" };
  },
};

/** `packContext` over the task, then the brief's sections. Budgeted, ranked, deduped. */
export const contextStage: Stage = {
  name: "context",
  async run(ctx, options): Promise<StageOutcome> {
    const budget = typeof options.budget === "number" ? options.budget : ctx.config.contextBudget;
    const seedRefs = [ctx.facts.target?.handle, ...ctx.suspects.map((s) => s.handle)].filter((s): s is string => Boolean(s));
    const packed = packContext(ctx.graph, `${ctx.task.title} ${ctx.task.brief} ${(ctx.task.files ?? []).join(" ")}`, {
      budget,
      seeds: seedRefs,
      // The worker edits code, so the brief is code: a repository's documentation outranks the
      // function being changed otherwise, and a section heading is not a defect.
      code: true,
      ledger: ctx.ledger,
    });
    ctx.context = { tokens: packed.tokens, budget: packed.budget, references: packed.ledger?.references ?? 0, savedBytes: packed.ledger?.savedBytes ?? 0 };
    ctx.brief = renderBrief({
      task: ctx.task,
      facts: ctx.facts,
      context: packed.text,
      ...(ctx.previous ? { previous: ctx.previous } : {}),
      ...(ctx.suspects.length ? { suspects: ctx.suspects, suspectTests: ctx.suspectTests } : {}),
      ...(ctx.answers.length ? { answers: ctx.answers } : {}),
    });
    return { status: "ok" };
  },
};

/** One worker attempt, through jev's provider spine, in the task's worktree. */
export const workStage: Stage = {
  name: "work",
  async run(ctx, options): Promise<StageOutcome> {
    // A step may name its own provider, model or effort — `{"stage": "work", "model": "opus"}` —
    // which binds to that step alone and beats the tier it would otherwise have used.
    const step = stepTarget(options);
    try {
      ctx.work = await ctx.runWork(ctx.brief, ctx.dir, ctx.run.tier, ctx.run.attempt, ctx.task.id, step);
    } catch (err) {
      // jev's workspace rule: a failure that may already have written files is never handed to
      // another provider, and a retry is exactly such a hand-off.
      const failure = providerFailure(err);
      ctx.mutated = failure.mutated;
      ctx.log("work-failed", { kind: failure.kind, mutated: failure.mutated });
      return {
        status: "stop",
        reason: failure.mutated
          ? `the worker failed after it may already have edited the worktree (${failure.kind}); nothing else was run against it`
          : `the worker failed: ${failure.message.split("\n")[0]}`,
      };
    }
    if (ctx.work.mutated) ctx.mutated = true;
    ctx.log("work", { status: ctx.work.status, provider: ctx.work.provider, model: ctx.work.model });
    return { status: "ok" };
  },
};

/** The checks, run by the orchestrator. The worker's claim is evidence, never the verdict. */
export const verifyStage: Stage = {
  name: "verify",
  async run(ctx): Promise<StageOutcome> {
    ctx.checks = await ctx.runChecks(ctx.dir);
    ctx.run.checks = ctx.checks;
    ctx.log("verify", { passed: passed(ctx.checks), checks: ctx.checks.length });
    return { status: "ok" };
  },
};

/** A shell step in the flow itself: formatters, generators, installs. Failing it retries. */
export const commandStage: Stage = {
  name: "command",
  async run(ctx, options): Promise<StageOutcome> {
    const line = typeof options.run === "string" ? options.run : "";
    if (!line) return { status: "ok", reason: "no command was configured" };
    const timeout = typeof options.timeout === "number" ? options.timeout : undefined;
    const result = await runCommand(ctx.dir, line, timeout);
    ctx.log("command", { run: line, passed: result.passed });
    if (result.passed) return { status: "ok" };
    // The next attempt is told what the command said, the same way a failing check is.
    ctx.previous = { summary: ctx.work?.summary ?? "", detail: result.detail };
    return { status: "retry", reason: `${line} failed` };
  },
};

/** What a reviewer must answer with. Anything else is treated as no review at all. */
export const REVIEW_SCHEMA = {
  type: "object",
  properties: {
    ok: { type: "boolean" },
    issues: { type: "array", items: { type: "string" } },
  },
  required: ["ok"],
  additionalProperties: false,
} as const;

const REVIEW_SYSTEM = [
  "You are reviewing one diff against the task it was meant to do. You cannot edit anything.",
  "Answer `ok: false` only for something that would have to change before this is committed: it does not do the task, it breaks something else, or it does work nobody asked for.",
  "Style, naming and taste are not reasons to reject. List each real issue in one line.",
].join(" ");

/**
 * A second reader, before the decision — off by default.
 *
 * The checks say the code works; a reviewer says whether it did the task. It is a structured,
 * read-only call, so it can run on a different provider from the worker, and its issues reach the
 * next attempt's brief rather than being summarised away.
 */
export const reviewStage: Stage = {
  name: "review",
  async run(ctx, options): Promise<StageOutcome> {
    const diff = await gitOk(ctx.dir, ["diff", "HEAD"]).catch(() => "");
    if (!diff.trim()) return { status: "ok", reason: "nothing to review" };
    const limit = typeof options.maxChars === "number" ? options.maxChars : 24_000;
    try {
      const result = await runStructured({
        role: "review",
        prompt: [`## The task`, `${ctx.task.title}: ${ctx.task.brief}`, ctx.task.acceptance ? `Done means: ${ctx.task.acceptance}` : "", "", "## The diff", "```diff", diff.slice(0, limit), "```"]
          .filter(Boolean)
          .join("\n"),
        schema: REVIEW_SCHEMA as unknown as JSONValue,
        system: REVIEW_SYSTEM,
        target: { ...targetOf(ctx.config, { role: "review" }), ...stepTarget(options) },
      });
      const issues = Array.isArray(result.output.issues) ? result.output.issues.filter((i): i is string => typeof i === "string") : [];
      ctx.log("review", { ok: result.output.ok === true, issues: issues.length, provider: result.provider });
      if (result.output.ok === true) return { status: "ok" };
      ctx.previous = { summary: ctx.work?.summary ?? "", detail: [failureDetail(ctx.checks), "", "A reviewer read the diff and asked for:", ...issues.map((i) => `- ${i}`)].join("\n") };
      return { status: "retry", reason: issues[0] ?? "the reviewer did not accept the change" };
    } catch (err) {
      // No reviewer configured or reachable is not a failed attempt: the checks still decide.
      ctx.log("review", { skipped: (err instanceof Error ? err.message.split("\n")[0] : String(err)) ?? "unknown" });
      return { status: "ok", reason: "no reviewer answered" };
    }
  },
};

/** `sgx-finish`: accept, retry, ask the owner, or give up — over checks the harness measured. */
export const finishStage: Stage = {
  name: "finish",
  async run(ctx): Promise<StageOutcome> {
    const changed = await changedFiles(ctx.dir);
    const checksPassed = passed(ctx.checks);
    const input: FinishInput = {
      // The files the task owns bound what "undone" can mean: a worker that notes the server has no
      // routes yet, in a schema task that does not own the server, is reporting, not leaving work.
      task: `${ctx.task.title}: ${ctx.task.brief}${ctx.task.acceptance ? ` — done means: ${ctx.task.acceptance}` : ""}${ctx.task.files?.length ? ` — this task owns only: ${ctx.task.files.join(", ")}; anything outside them belongs to another task` : ""}`,
      summary: ctx.work?.summary ?? "",
      passed: checksPassed,
      newDrift: driftOf(ctx.checks),
      changed: changed.length,
      attempt: ctx.run.attempt,
      maxAttempts: ctx.config.attempts,
      status: ctx.work?.status ?? "blocked",
    };
    const verdict = await ctx.ask(await finishPolicy(), input as unknown as JSONValue);
    const summary = (ctx.work?.summary ?? "").slice(0, 4000);
    ctx.log("finish", { target: verdict.target, reason: verdict.reason, passed: checksPassed, summary, ...(verdict.judged ? { judged: verdict.judged } : {}) });
    (ctx.run.finishes ??= []).push({ attempt: ctx.run.attempt, summary, target: verdict.target, reason: verdict.reason, ...(verdict.judged ? { judged: verdict.judged } : {}) });
    // `ok` carries on to whatever the flow does with accepted work — `commit`, by default. A flow
    // that runs out of stages has accepted the task, which is why this is not `accept` itself.
    if (verdict.target === "accept") return { status: "ok", ...(verdict.reason ? { reason: verdict.reason } : {}) };
    if (verdict.target === "ask-owner") {
      const question = verdict.question ?? ctx.work?.summary ?? "the worker needs a decision only a person can make";
      const answered = await answerQuestion(ctx, question);
      if (answered.answer) {
        // `sgx-owner` judged it safe to decide, so the run continues with the assumption recorded
        // and carried into the next brief.
        ctx.answers.push(`${question} → ${answered.answer}`);
        ctx.previous = { summary: ctx.work?.summary ?? "", detail: failureDetail(ctx.checks) };
        return { status: "retry", reason: `answered: ${answered.answer}` };
      }
      return { status: "wait", reason: question, decision: "ask-owner" };
    }
    if (verdict.target === "owner-review") {
      // Straight to a person, never the owner proxy: an answer would only buy a retry, and there
      // are no attempts left. The engine keeps the branch, and the run files the question in the
      // inbox as it does for every waiting task.
      const reason = verdict.reason ?? "out of attempts with passing checks";
      return { status: "wait", reason: `${reason}. The worker said: ${summary.slice(0, 600) || "(nothing)"} — is the task done, or what is missing?`, decision: "ask-owner" };
    }
    if (verdict.target === "retry") {
      // Passing checks are not a failure report: handing them over as one sends the next worker
      // hunting for a failure that does not exist. Say why the attempt was not accepted instead.
      const detail = checksPassed ? `every check passed; not accepted because ${verdict.reason ?? "the work was judged unfinished"}` : failureDetail(ctx.checks);
      ctx.previous = { summary: ctx.work?.summary ?? "", detail };
      return { status: "retry", reason: verdict.reason ?? "the checks did not pass" };
    }
    return { status: "stop", reason: verdict.reason ?? "gave up", decision: verdict.target ?? "give-up" };
  },
};

/** One accepted task, one commit on its own branch. Landing it stays a separate, explicit act. */
export const commitStage: Stage = {
  name: "commit",
  async run(ctx, options): Promise<StageOutcome> {
    const prefix = typeof options.prefix === "string" ? options.prefix : kindPrefix(ctx.task.kind);
    const sha = await ctx.commit(`${prefix}: ${ctx.task.title}`);
    ctx.log("commit", { commit: sha });
    // Nothing to commit is not an accepted task: `sgx-finish` refuses a change of no files, and a
    // flow without a `verify` stage must not be able to accept one either.
    if (!sha) return { status: "stop", reason: "nothing was committed" };
    return { status: "ok" };
  },
};

/** The commit type a task kind writes, so a run reads as ordinary history. */
export function kindPrefix(kind: string): string {
  return kind === "test" ? "test" : kind === "docs" ? "docs" : kind === "setup" ? "chore" : kind === "feature" ? "feat" : "fix";
}

/** How deep flows may nest. A loop of loops is composition; a loop of itself is a bug. */
export const MAX_DEPTH = 6;

/** What running a list of steps produced: the first outcome that was not `ok`, or `accept`. */
export interface StepsOutcome {
  status: StageOutcome["status"];
  reason: string | null;
  decision: string | null;
  /** Which step ended it, for the record. */
  stage: string | null;
}

/**
 * Run a list of steps against one context.
 *
 * This is the engine's attempt body, and it is here rather than in the engine so that a *stage*
 * can call it: `flow` runs a named flow, `loop` runs one until it passes, `spawn` runs one per
 * sub-task. A flow is therefore composable out of flows, which is what makes a plugin's pipeline
 * — jev-port's survey, record, build, tune — expressible as configuration instead of a new loop.
 */
export async function runSteps(ctx: StageContext, steps: FlowStep[]): Promise<StepsOutcome> {
  let reason: string | null = null;
  for (const entry of steps) {
    const step = stepOf(entry);
    const stage = getStage(step.stage);
    if (!stage) return { status: "stop", reason: `the flow names a stage this build does not have: '${step.stage}'`, decision: null, stage: step.label };
    // `--dry-run` stops where the spending would start, with the brief already built.
    if (ctx.dryRun && step.stage === "work") return { status: "stop", reason: "the brief was prepared; no worker was called", decision: "dry-run", stage: step.label };
    const started = performance.now();
    const outcome = await stage.run(ctx, step.options);
    const ms = performance.now() - started;
    ctx.run.stages.push({ attempt: ctx.run.attempt, stage: step.label, status: outcome.status, reason: outcome.reason ?? null, ms });
    ctx.live?.({ kind: "stage", text: step.label, data: { status: outcome.status, ms: Math.round(ms), reason: outcome.reason ?? null } });
    if (outcome.status === "ok") {
      if (outcome.reason) reason = outcome.reason;
      continue;
    }
    return { status: outcome.status, reason: outcome.reason ?? null, decision: outcome.decision ?? null, stage: step.label };
  }
  return { status: "accept", reason, decision: null, stage: null };
}

/** The steps a composing stage was given: an inline list, or the name of one in `flows`. */
function stepsOf(ctx: StageContext, options: Record<string, JSONValue>): { steps: FlowStep[]; label: string; error?: string } {
  const use = typeof options.use === "string" ? options.use : null;
  if (use) {
    const named = ctx.config.flows?.[use];
    // A flow that names a flow nobody defined is a configuration error, not an empty step: it would
    // otherwise pass silently and the pipeline would be quietly missing a stretch of itself.
    if (!named) return { steps: [], label: use, error: `there is no flow called '${use}' — name it under 'flows' in .sgx/harness.json` };
    return { steps: named, label: use };
  }
  const inline = options.steps ?? options.flow;
  if (!Array.isArray(inline)) return { steps: [], label: "inline", error: "no flow was named" };
  return { steps: inline as FlowStep[], label: "inline" };
}

/**
 * Go one level deeper on the *same* context, and come back up.
 *
 * A nested flow shares the task's state rather than a copy of it: what the inner `verify` measured
 * is what the outer `finish` reads, and what an inner `work` produced is the attempt's work. A copy
 * would make a sub-loop unable to see its own checks, which is the one thing it exists to do.
 */
async function nested<T>(ctx: StageContext, fn: () => Promise<T>): Promise<T> {
  ctx.depth += 1;
  try {
    return await fn();
  } finally {
    ctx.depth -= 1;
  }
}

/**
 * One flow inside another: `{"stage": "flow", "use": "harden"}`.
 *
 * The sub-flow shares the task's context — its worktree, its brief, its checks — so composing is
 * cheap: nothing is re-packed, no worker is re-briefed, and what the inner steps learn is what the
 * outer ones see.
 */
export const flowStage: Stage = {
  name: "flow",
  async run(ctx, options): Promise<StageOutcome> {
    if (ctx.depth >= MAX_DEPTH) return { status: "stop", reason: `flows nested more than ${MAX_DEPTH} deep` };
    const found = stepsOf(ctx, options);
    if (found.error) return { status: "stop", reason: found.error };
    const result = await nested(ctx, () => runSteps(ctx, found.steps));
    ctx.log("flow", { use: found.label, status: result.status });
    // An inner flow that ran to its end is not an accepted task: the outer flow decides that.
    if (result.status === "accept") return { status: "ok", ...(result.reason ? { reason: result.reason } : {}) };
    return { status: result.status, ...(result.reason ? { reason: result.reason } : {}), ...(result.decision ? { decision: result.decision } : {}) };
  },
};

/**
 * A sub-loop: run a flow until its checks pass, or `max` times.
 *
 * The outer attempt loop exists to re-brief a worker after a failure. This one is cheaper and
 * narrower — repeat *part* of a flow (a generator and its checks, a formatter, a migration step)
 * without paying for another brief or another attempt.
 */
export const loopStage: Stage = {
  name: "loop",
  async run(ctx, options): Promise<StageOutcome> {
    if (ctx.depth >= MAX_DEPTH) return { status: "stop", reason: `flows nested more than ${MAX_DEPTH} deep` };
    const found = stepsOf(ctx, options);
    if (found.error) return { status: "stop", reason: found.error };
    const max = typeof options.max === "number" && options.max > 0 ? Math.floor(options.max) : 3;
    let last: StepsOutcome | null = null;
    for (let i = 1; i <= max; i++) {
      last = await nested(ctx, () => runSteps(ctx, found.steps));
      ctx.log("loop", { use: found.label, round: i, status: last.status });
      // `until: "checks"` (the default) repeats while the checks the inner flow ran are failing.
      const done = last.status === "accept" && (ctx.checks.length === 0 || passed(ctx.checks));
      if (done) return { status: "ok", reason: `${found.label} settled after ${i} round${i === 1 ? "" : "s"}` };
      if (last.status === "stop" || last.status === "wait") return { status: last.status, ...(last.reason ? { reason: last.reason } : {}), ...(last.decision ? { decision: last.decision } : {}) };
    }
    // Out of rounds with the checks still failing is an ordinary failed attempt: retry, or the
    // attempt loop gives up, exactly as if the inner flow had been written out in place.
    return { status: "retry", reason: `${found.label} did not settle in ${max} rounds${last?.reason ? `: ${last.reason}` : ""}` };
  },
};

/**
 * Sub-tasks inside one task: each gets the task's worktree and its own brief and flow.
 *
 * This is decomposition without another worktree, another branch or another commit — a task that
 * is really three steps in one file says so, and each step is briefed, worked and checked on its
 * own. A sub-task that fails ends the parent's attempt, because a half-done decomposition is not
 * a result.
 */
export const spawnStage: Stage = {
  name: "spawn",
  async run(ctx, options): Promise<StageOutcome> {
    if (ctx.depth >= MAX_DEPTH) return { status: "stop", reason: `flows nested more than ${MAX_DEPTH} deep` };
    const raw = Array.isArray(options.tasks) ? options.tasks : [];
    if (raw.length === 0) return { status: "ok", reason: "no sub-tasks" };
    const given = stepsOf(ctx, options);
    const steps = given.error ? ["context", "work", "verify"] : given.steps;
    const parent = ctx.task;
    for (const [i, entry] of raw.entries()) {
      const sub = entry as { id?: string; title?: string; brief?: string; acceptance?: string; files?: string[] };
      if (!sub.brief) continue;
      // The sub-task borrows the context — one worktree, one attempt, one set of checks — and
      // hands it back. What it produced therefore belongs to the parent task, which is the point:
      // the commit is the parent's.
      ctx.task = {
        ...parent,
        id: `${parent.id}.${sub.id ?? i + 1}`,
        title: sub.title ?? sub.brief.slice(0, 60),
        brief: sub.brief,
        ...(sub.files ? { files: sub.files } : {}),
        ...(sub.acceptance ? { acceptance: sub.acceptance } : {}),
      };
      const id = ctx.task.id;
      const result = await nested(ctx, () => runSteps(ctx, steps)).finally(() => {
        ctx.task = parent;
      });
      ctx.log("spawn", { task: id, status: result.status });
      if (result.status !== "accept") {
        return { status: result.status === "ok" ? "retry" : result.status, reason: `${id}: ${result.reason ?? "did not finish"}`, ...(result.decision ? { decision: result.decision } : {}) };
      }
    }
    return { status: "ok", reason: `${raw.length} sub-task${raw.length === 1 ? "" : "s"} done` };
  },
};

const BUILT_IN: Stage[] = [routeStage, huntStage, contextStage, workStage, verifyStage, reviewStage, commandStage, flowStage, loopStage, spawnStage, finishStage, commitStage];

const registry = new Map<string, Stage>(BUILT_IN.map((s) => [s.name, s]));

/** Add a stage a flow can then name. A repository's own stages are registered before the run. */
export function registerStage(stage: Stage): void {
  registry.set(stage.name, stage);
}

export function getStage(name: string): Stage | undefined {
  return registry.get(name);
}

/** Every stage a flow may name, for the CLI's help and for validation. */
export function stageNames(): string[] {
  return [...registry.keys()].sort();
}

/** A flow entry, normalised: which stage, under what label, with what options. */
export function stepOf(entry: FlowStep): { stage: string; label: string; options: Record<string, JSONValue> } {
  if (typeof entry === "string") return { stage: entry, label: entry, options: {} };
  const { stage, name, ...options } = entry;
  // A composing step is recorded under the flow it runs (`build`, `attempt`), not under the word
  // `flow`: what a person wants to read back is which part of the pipeline ran, not how it nested.
  const label = typeof name === "string" && name ? name : typeof options.use === "string" && options.use ? options.use : stage;
  return { stage, label, options: options as Record<string, JSONValue> };
}

export type { StageContext };
