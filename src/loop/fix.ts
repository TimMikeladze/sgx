/**
 * `sgx loop`: from a symptom to a verified fix, on a branch of its own.
 *
 * ```text
 * LOCATE  sgx hunt, or a handle you already know
 * ROUTE   sgx-route picks a tier from the graph's own numbers, or hands it to a person
 * WORK    a worker agent edits in an isolated worktree, through jev's provider spine
 * VERIFY  the loop runs the covering tests and re-checks for contract drift
 * FINISH  sgx-finish accepts, retries with what failed attached, asks, or gives up
 * ```
 *
 * The working tree is never touched: the work happens in `git worktree` on a new branch, and
 * landing it is a separate, explicit step. The loop runs checks itself and never takes the
 * worker's word for them.
 */
import { existsSync } from "node:fs";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JSONValue } from "jevlang";
import { check } from "../analysis/check.ts";
import { impact, resolveTargets, testFilesFor } from "../analysis/impact.ts";
import { packContext } from "../context/pack.ts";
import type { Graph } from "../db/graph.ts";
import { git, gitOk } from "../git/git.ts";
import { conceptsOfSymbol } from "../semantic/store.ts";
import { SessionLedger } from "../watch/ledger.ts";
import { makeWorkerDispatcher, workDecision } from "./dispatch.ts";
import { hunt, type HuntResult, type Verdict } from "./hunt.ts";
import { judgeAvailable, neutralAnswers, typesafeAsker, type Asker } from "./jev.ts";
import { finishPolicy, type FinishInput } from "./policies/finish.ts";
import { routePolicy, type RouteInput } from "./policies/route.ts";
import { recordWork } from "./record.ts";
import { commandFor, detectProbeCommand, type ProbeCommands } from "./runner.ts";
import { forgetFxTrust, providerFailure, runWorker, type Tier, type WorkResult } from "./worker.ts";

export const DEFAULT_ATTEMPTS = 3;
/**
 * Estimated tokens of packed context a brief may carry. Larger than `sgx context`'s default,
 * because this reader is about to edit the code rather than answer a question about it — and the
 * ledger means the second attempt spends most of it on what the first did not already send.
 */
export const BRIEF_BUDGET = 3000;
/** Ranked suspects a hunt-powered retry puts in front of the worker. */
export const SUSPECTS_SHOWN = 5;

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

/** One ranked suspect a retry's hunt turned the failing test into. */
export interface Suspect {
  handle: string;
  qualname: string;
  path: string;
  line: number;
  p: number;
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

const verdictOf = (d: { action: string; target: string | null; reason: string | null; data?: unknown }): Verdict => {
  const question = (d.data as { question?: unknown } | null)?.question;
  return { action: d.action, target: d.target, reason: d.reason, ...(typeof question === "string" ? { question } : {}) };
};

/**
 * The brief a worker is given: the symptom, the code and its neighbourhood, how it is covered,
 * what failed before, and where that failure points now.
 *
 * The code section is `packContext`'s, not a hand-rolled quote of the symbol: budgeted, ranked
 * outwards from the target, and — through the ledger the caller holds for the whole run — deduped
 * across attempts, so attempt three does not resend bodies the worker already has.
 */
export function briefFor(opts: {
  symptom: string;
  target: { qualname: string; path: string; line: number };
  context: string;
  tests: string[];
  previous?: { summary: string; detail: string };
  suspects?: Suspect[];
  suspectTests?: string[];
}): string {
  const lines = [
    `Fix this defect in ${opts.target.path}.`,
    "",
    `## Symptom`,
    opts.symptom,
    "",
    `## The code`,
    `The defect is in ${opts.target.qualname} — ${opts.target.path}:${opts.target.line}. What follows is that symbol and what the graph says it touches, ranked; \`≡ unchanged since sent\` means you were given the body earlier in this run.`,
    "",
    opts.context,
    "",
    `## How it is covered`,
    opts.tests.length ? opts.tests.map((t) => `- ${t}`).join("\n") : "- nothing covers it; add a test that fails before your change and passes after",
  ];
  if (opts.previous) {
    lines.push("", "## The last attempt failed", opts.previous.summary, "", "What the checks said:", "```", opts.previous.detail, "```");
  }
  if (opts.suspects?.length) {
    lines.push(
      "",
      "## Where the failure points now",
      "A bisect over that failure ranks these, best first. The defect may not be where the brief started.",
      ...opts.suspects.map((s) => `- ${(s.p * 100).toFixed(0)}%  ${s.qualname || s.handle} — ${s.path}:${s.line}  (${s.handle})`),
      ...(opts.suspectTests?.length ? ["", `Tests that cover them: ${opts.suspectTests.join(", ")}`] : []),
    );
  }
  return lines.join("\n");
}

/** What is being fixed, once the symptom has been turned into one symbol. */
export interface Located {
  target: { handle: string; qualname: string; path: string; line: number; id: number } | null;
  hunt: HuntResult | null;
  requests: number;
  reason: string | null;
}

/**
 * Turn a symptom into the one symbol to fix: a reference if one was given, otherwise a hunt that
 * plans but runs no probe. Shared by `fix` and by `sgx loop tasks`, which needs the target before
 * it can say which tasks overlap.
 */
export async function locateTarget(graph: Graph, root: string, symptom: string, opts: { target?: string; asker?: Asker | null } = {}): Promise<Located> {
  if (opts.target) {
    const lookup = resolveTargets(graph, [opts.target]);
    if ("error" in lookup || lookup.symbols.length === 0) {
      return { target: null, hunt: null, requests: 0, reason: `'${opts.target}' is not a symbol in this repository` };
    }
    const s = lookup.symbols[0]!;
    return { target: { handle: s.handle, qualname: s.qualname, path: s.path, line: s.startLine, id: s.id }, hunt: null, requests: 0, reason: null };
  }
  const asker = opts.asker;
  const result = await hunt(graph, root, symptom, { ...(asker === null ? { asker: null } : asker ? { asker } : {}), runner: null, dryRun: true });
  if (result.decision.target !== "accept") {
    const leader = result.top[0];
    const c = leader ? result.candidates.find((x) => x.handle === leader.handle) : undefined;
    return {
      target: null,
      hunt: result,
      requests: result.requests,
      reason: c
        ? `the hunt did not settle on one symbol — its best guess is ${c.qualname} at ${c.path}:${c.line}. Pass --target to fix it anyway.`
        : (result.decision.reason ?? "nothing to fix"),
    };
  }
  const c = result.candidates.find((x) => x.handle === result.top[0]!.handle)!;
  return { target: { handle: c.handle, qualname: c.qualname, path: c.path, line: c.line, id: c.id }, hunt: result, requests: result.requests, reason: null };
}

/** The ranked suspects and covering tests a hunt over a failing test produced. */
export function suspectsOf(result: HuntResult, limit = SUSPECTS_SHOWN): { suspects: Suspect[]; tests: string[] } {
  const byHandle = new Map(result.candidates.map((c) => [c.handle, c]));
  const suspects: Suspect[] = result.top.slice(0, limit).flatMap((row) => {
    const c = byHandle.get(row.handle);
    return c ? [{ handle: c.handle, qualname: c.qualname, path: c.path, line: c.line, p: Math.round(row.p * 100) / 100 }] : [];
  });
  const handles = new Set(suspects.map((s) => s.handle));
  // The minimal covering set: only the probes that touch a suspect, and a case probe over its file.
  const tests = [...new Set(result.available.filter((p) => p.covers.some((h) => handles.has(h))).map((p) => p.id))].slice(0, limit);
  return { suspects, tests };
}

/**
 * How an agent reaches sgx: `.mcp.json` names the server, `AGENTS.md` says to use it. Both are
 * commonly untracked — `sgx init` writes them and repositories often gitignore them — so a worktree
 * checked out of HEAD does not have them, and a worker in it would grep a repository sgx has
 * already indexed. They are copied in for the run and removed before anything is committed, so the
 * branch carries the fix and nothing else.
 */
export const AGENT_FILES = [".mcp.json", "AGENTS.md"];

/** Copy the agent's wiring into a fresh worktree. Returns what was copied, to be removed after. */
export async function seedAgentFiles(root: string, dir: string): Promise<string[]> {
  const copied: string[] = [];
  for (const name of AGENT_FILES) {
    if (!existsSync(join(root, name)) || existsSync(join(dir, name))) continue;
    try {
      await copyFile(join(root, name), join(dir, name));
      copied.push(name);
    } catch {
      // Wiring is a courtesy: a worker without it is worse, not broken.
    }
  }
  return copied;
}

/** Run the covering tests in the worktree. */
async function runTests(dir: string, tests: string[], commands: ProbeCommands | null): Promise<{ passed: boolean; detail: string }> {
  if (!commands) return { passed: false, detail: "no test command was detected, so nothing could be verified" };
  if (tests.length === 0) return { passed: false, detail: "nothing covers this symbol; the loop will not accept a change it cannot check" };
  for (const test of tests) {
    const args = commandFor(commands.file, test);
    const child = Bun.spawn(args, { cwd: dir, stdout: "pipe", stderr: "pipe", env: { ...process.env, CI: "1" } });
    const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
    const code = await child.exited;
    if (code !== 0) return { passed: false, detail: `${args.join(" ")}\n${(err || out).trim().split("\n").slice(-20).join("\n")}` };
  }
  return { passed: true, detail: `${tests.length} covering test file${tests.length === 1 ? "" : "s"} pass` };
}

/** Locate, fix, verify. Returns without touching the repository's working tree. */
export async function fix(graph: Graph, root: string, symptom: string, opts: FixOptions = {}): Promise<FixResult> {
  const attempts = opts.attempts ?? DEFAULT_ATTEMPTS;
  const asker = opts.asker === undefined ? (judgeAvailable() ? typesafeAsker() : null) : opts.asker;
  const commands = opts.commands === undefined ? detectProbeCommand(root) : opts.commands;
  let requests = 0;

  const ask = async (policy: Awaited<ReturnType<typeof routePolicy>>, input: JSONValue) => {
    const built = policy.buildState(input);
    const questions = policy.questions(built.state);
    let answers: Record<string, JSONValue>;
    if (asker) {
      const asked = await asker.ask(built.state, questions);
      answers = asked.answers;
      requests += 1;
    } else {
      answers = neutralAnswers(questions);
    }
    return verdictOf(policy.decide(answers, { facts: built.facts, state: built.state }));
  };

  const empty = (reason: string, over: Partial<FixResult> = {}): FixResult => ({
    symptom, target: null, hunt: null,
    route: { action: "escalate", target: "review", reason },
    tier: null, branch: null, attempts: [],
    decision: { action: "escalate", target: "review", reason },
    diffstat: "", requests, judged: asker !== null, brief: "",
    mutated: false, suspects: [], context: null,
    ...over,
  });

  // 1. Locate — a handle if one was given, otherwise a hunt.
  const located = await locateTarget(graph, root, symptom, { ...(opts.target ? { target: opts.target } : {}), asker });
  const huntResult = located.hunt;
  requests += located.requests;
  if (!located.target) return empty(located.reason ?? "nothing to fix", { ...(huntResult ? { hunt: huntResult } : {}) });
  const found = located.target;

  // 2. Route — the numbers are the graph's, so only two questions are left.
  const blast = impact(graph, [{ id: found.id } as never]);
  const tests = testFilesFor(graph, [found.id]);
  // The semantic layer's own risk score, where it has one: 0 trivial, 1 moderate, 2 dangerous.
  const judged = conceptsOfSymbol(graph, found.handle)[0];
  const before = await check(graph, { mode: "diff" });
  const source = await sourceOf(root, found.path, found.line);
  const routeInput: RouteInput = {
    brief: symptom,
    target: `${found.qualname}  ${found.path}:${found.line}`,
    source,
    callers: blast.callerCount,
    callerFiles: blast.callerFiles,
    tests: tests.length,
    drift: before.findings.filter((f) => f.path === found.path).length,
    risk: judged?.risk ?? -1,
    churn: 0,
    attempt: 1,
  };
  const route = await ask(await routePolicy(), routeInput as unknown as JSONValue);
  if (route.action !== "assign") return empty(route.reason ?? "routed away from the loop", { target: found, hunt: huntResult, route });
  let tier = (route.target ?? "standard") as Tier;

  // 3. Work, verify, finish — in a worktree, on a branch of its own.
  // Unique per run, not merely per millisecond: `sgx loop tasks` starts several at once, and two
  // worktrees asking for one branch name is a lock error rather than a merge.
  const branch = `sgx/fix-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const dir = await mkdtemp(join(tmpdir(), "sgx-fix-"));
  const base = opts.base ?? "HEAD";
  const added = await git(root, ["worktree", "add", "-b", branch, "--quiet", dir, base]);
  if (added.code !== 0) return empty(`could not create a worktree: ${added.stderr.trim().slice(0, 160)}`, { target: found, hunt: huntResult, route });
  const seeded = await seedAgentFiles(root, dir);

  const attemptsRun: Attempt[] = [];
  let decision: Verdict = { action: "escalate", target: "review", reason: "no attempt was made" };
  let brief = "";
  let previous: { summary: string; detail: string } | undefined;
  let suspects: Suspect[] = [];
  let suspectTests: string[] = [];
  let mutated = false;
  /** The branch survives a rejected run only when a mid-edit failure left work worth seeing. */
  let kept = false;
  let contextStat: FixResult["context"] = null;
  // One ledger for the whole run: what attempt one was sent, attempt two is only reminded of.
  const ledger = opts.ledger ?? new SessionLedger(graph);
  const head = (await gitOk(root, ["rev-parse", base]).catch(() => "")).trim().slice(0, 12);
  // A worker is the most expensive thing here, so it is a declared action with a budget and a
  // claim — the same guard a ten-millisecond test probe already had.
  const guard = await makeWorkerDispatcher(
    root,
    async (workBrief, directory, workTier) =>
      (opts.work
        ? await opts.work(workBrief, directory, workTier as Tier)
        : await runWorker({
            brief: workBrief, directory, tier: workTier as Tier,
            ...(opts.provider ? { provider: opts.provider } : {}),
            ...(opts.model ? { model: opts.model } : {}),
            ...(opts.budgetUsd ? { budgetUsd: opts.budgetUsd } : {}),
          })) as unknown as JSONValue,
    { ...(opts.memoryJournal ? { memory: true } : {}) },
  );
  try {
    for (let n = 1; n <= attempts; n++) {
      // The context is repacked per attempt against the same ledger: the target's neighbourhood
      // ranked outwards, and anything the worker already holds reduced to one line.
      const packed = packContext(graph, `${found.qualname} ${found.path} ${symptom}`, {
        budget: opts.contextBudget ?? BRIEF_BUDGET,
        seeds: [found.handle, ...suspects.map((s) => s.handle)],
        // The worker edits code, so the brief is code: a repository's own documentation outranks
        // the function being fixed otherwise, and a section heading is not a defect.
        code: true,
        ledger,
      });
      contextStat = { tokens: packed.tokens, budget: packed.budget, references: packed.ledger?.references ?? 0, savedBytes: packed.ledger?.savedBytes ?? 0 };
      brief = briefFor({
        symptom,
        target: found,
        context: packed.text,
        tests,
        ...(previous ? { previous } : {}),
        ...(suspects.length ? { suspects, suspectTests } : {}),
      });
      if (opts.dryRun) {
        decision = { action: "escalate", target: "dry-run", reason: "the brief was prepared; no worker was called" };
        break;
      }
      // The same brief, at the same commit, on the same attempt is the same edit: worth reusing
      // after an interruption, never worth paying a frontier model for twice.
      const claim = `${found.handle}:${head}:${n}`;
      let outcome: Awaited<ReturnType<typeof guard.run>>;
      try {
        outcome = await guard.run({ target: found.handle, attempt: n } as unknown as JSONValue, workDecision({ brief, directory: dir, tier }), claim);
      } catch (err) {
        // jev's workspace rule: a failure that may already have written files is never handed to
        // another provider, and the loop's retry is exactly that hand-off.
        const failure = providerFailure(err);
        mutated = failure.mutated;
        // A run that cannot have edited anything gives its claim back: a provider that was logged
        // out once must not make that attempt unrunnable for good.
        if (!failure.mutated) await guard.release(claim).catch(() => {});
        attemptsRun.push({
          n, tier, summary: failure.message, status: "blocked", changed: (await gitOk(dir, ["diff", "--name-only", "HEAD"]).catch(() => "")).split("\n").filter(Boolean),
          passed: false, newDrift: 0, detail: `${failure.kind}: ${failure.message}`,
          finish: { action: "escalate", target: "review", reason: failure.kind },
          provider: opts.provider ?? null, model: opts.model ?? null, cost: null,
          ...(failure.mutated ? { mutated: true } : {}),
        });
        recordWork(root, {
          target: found.handle, tier, attempt: n, provider: opts.provider ?? null, model: opts.model ?? null,
          costMode: "unreported", usd: null, status: "blocked", passed: false, accepted: false,
          ...(failure.mutated ? { mutated: true } : {}), failure: failure.kind,
        });
        decision = failure.mutated
          ? { action: "escalate", target: "review", reason: `the worker failed after it may already have edited the worktree (${failure.kind}); nothing else was run against it` }
          : { action: "escalate", target: "review", reason: `the worker failed: ${failure.message.split("\n")[0]}` };
        break;
      }
      const work = outcome.result as WorkResult | null;
      if (!work || typeof work.summary !== "string") {
        decision = { action: "escalate", target: "review", reason: `the worker did not run: ${outcome.status}` };
        break;
      }
      if (work.mutated) mutated = true;

      const changedFiles = (await gitOk(dir, ["diff", "--name-only", "HEAD"]).catch(() => "")).split("\n").filter(Boolean);
      const verified = opts.verify ? await opts.verify(dir, tests) : await runTests(dir, tests, commands);
      // Drift is re-derived from the worktree's own diff, not from the worker's account of it.
      const after = await check(graph, { mode: "diff" });
      const newDrift = Math.max(0, after.findings.length - before.findings.length);

      const finishInput: FinishInput = {
        task: `fix ${found.qualname} in ${found.path}: ${symptom}`,
        summary: work.summary,
        passed: verified.passed,
        newDrift,
        changed: changedFiles.length,
        attempt: n,
        maxAttempts: attempts,
        status: work.status,
      };
      const finish = await ask(await finishPolicy(), finishInput as unknown as JSONValue);
      attemptsRun.push({
        n, tier,
        summary: work.summary,
        status: work.status,
        changed: changedFiles,
        passed: verified.passed,
        newDrift,
        detail: verified.detail,
        finish,
        provider: work.provider,
        model: work.model,
        cost: work.cost,
        ...(work.mutated ? { mutated: true } : {}),
      });
      const costRecord = (work.cost ?? null) as { mode?: unknown; usd?: unknown } | null;
      recordWork(root, {
        target: found.handle, tier, attempt: n, provider: work.provider, model: work.model,
        costMode: typeof costRecord?.mode === "string" ? costRecord.mode : "unreported",
        usd: typeof costRecord?.usd === "number" ? costRecord.usd : null,
        status: work.status, passed: verified.passed, accepted: finish.target === "accept",
        ...(work.mutated ? { mutated: true } : {}),
      });
      decision = finish;
      if (finish.target !== "retry") break;
      if (mutated) {
        decision = { action: "escalate", target: "review", reason: "the worker reported that it may have edited the worktree before failing; it is not retried" };
        break;
      }
      previous = { summary: work.summary, detail: verified.detail };
      // The retry is a hunt, not a re-prompt. A failing test is a symptom, and `hunt` already turns
      // one into ranked suspects plus the tests that separate them — the quoted case in the output
      // is the evidence `knownFailing()` takes for free. No probe is run here: the loop is about to
      // run the covering tests itself, so the hunt plans and ranks and stops.
      if (!verified.passed && n < attempts) {
        const retryHunt = await hunt(graph, root, `${symptom}\n\n${verified.detail}`, {
          ...(asker === null ? { asker: null } : { asker }),
          runner: null,
          dryRun: true,
        }).catch(() => null);
        if (retryHunt) {
          requests += retryHunt.requests;
          ({ suspects, tests: suspectTests } = suspectsOf(retryHunt));
        }
      }
      // A failed attempt climbs the ladder, which is what `attempt` means to sgx-route.
      const again = await ask(await routePolicy(), { ...routeInput, attempt: n + 1 } as unknown as JSONValue);
      if (again.action === "assign") tier = (again.target ?? tier) as Tier;
    }

    // The wiring goes before anything is staged: the branch carries the fix, not sgx's plumbing.
    for (const name of seeded) await rm(join(dir, name), { force: true }).catch(() => {});
    const accepted = decision.target === "accept";
    const diffstat = accepted || mutated ? await gitOk(dir, ["diff", "--stat", "HEAD"]).catch(() => "") : "";
    if (accepted) {
      // The work is committed on its own branch. Landing it stays a separate, explicit act.
      await gitOk(dir, ["add", "-A"]).catch(() => {});
      await git(dir, ["-c", "commit.gpgsign=false", "commit", "-q", "-m", `fix: ${found.qualname} — ${symptom.slice(0, 60)}`]);
    } else if (mutated && diffstat.trim()) {
      // "May have edited" is the one failure worth looking at: the partial work is committed as a
      // `wip:` and the branch is kept, rather than thrown away with the worktree.
      await gitOk(dir, ["add", "-A"]).catch(() => {});
      await git(dir, ["-c", "commit.gpgsign=false", "commit", "-q", "-m", `wip: ${found.qualname} — a worker failed mid-edit (${symptom.slice(0, 60)})`]);
      kept = true;
    }
    return {
      symptom, target: found, hunt: huntResult, route, tier, branch: accepted || kept ? branch : null,
      attempts: attemptsRun, decision, diffstat, requests, judged: asker !== null, brief,
      mutated, suspects, context: contextStat,
    };
  } finally {
    await guard.close();
    // Before the directory goes: fx records trust per absolute path and has no way to forget one.
    forgetFxTrust(dir);
    await git(root, ["worktree", "remove", "--force", dir]).catch(() => {});
    await rm(dir, { recursive: true, force: true }).catch(() => {});
    if (decision.target !== "accept" && !kept) await git(root, ["branch", "-D", branch]).catch(() => {});
    await git(root, ["worktree", "prune"]).catch(() => {});
  }
}

/** The symbol's own lines, for the brief. */
async function sourceOf(root: string, path: string, line: number): Promise<string> {
  try {
    const text = await Bun.file(join(root, path)).text();
    return text.split("\n").slice(Math.max(0, line - 1), line + 40).join("\n").slice(0, 2400);
  } catch {
    return "";
  }
}
