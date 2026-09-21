/**
 * `sgx hunt`: find the code that explains a symptom.
 *
 * The loop is the one in `docs/jev-harness.md` §4 — candidates from the graph, a prior from one
 * batched judgement, then a bisect over probes whose split is arithmetic. After every probe the
 * `sgx-verdict` policy decides whether to keep going, name the culprit, or hand it over. The
 * control flow is the policy's; this module only carries facts to it and runs what it asks for.
 */
import type { CompiledPolicy, JSONValue } from "jevlang";
import type { Finding } from "../analysis/check.ts";
import type { Graph } from "../db/graph.ts";
import { chooseProbe, DEFAULT_RATES, margin as marginOf, normalize, ranking, update, type Belief, type Probe, type Ranked, type RateBook } from "./bisect.ts";
import { makeProbeDispatcher, runOf } from "./dispatch.ts";
import { gatherFacts, namedCases, type Candidate, type FactOptions, type HuntFacts } from "./facts.ts";
import { judgeAvailable, loadJev, neutralAnswers, typesafeAsker, type Asker } from "./jev.ts";
import { locateInput, locatePolicy, priorFrom } from "./policies/locate.ts";
import { verdictPolicy, type VerdictInput } from "./policies/verdict.ts";

export const DEFAULT_ROUNDS = 6;

/** One probe, run — or taken as known-failing because the symptom named it. */
export interface ProbeRun {
  probe: string;
  /** The probe's kind, carried through so a rate can be measured per kind of evidence. */
  kind: Probe["kind"];
  command: string;
  /** `run` when this hunt ran it; `symptom` when the person's own report is the evidence. */
  source: "run" | "symptom";
  /** Did it reproduce the symptom? */
  failed: boolean;
  exitCode: number;
  ms: number;
  covers: string[];
  /** The last line of output worth reading. */
  detail: string;
  /**
   * False when the probe could not say anything — a test file that did not exist at that commit,
   * a worktree that would not build. An unusable probe is recorded and never updates the belief.
   */
  usable?: boolean;
}

export type ProbeRunner = (probe: Probe) => Promise<ProbeRun>;

export interface Verdict {
  action: string;
  target: string | null;
  reason: string | null;
  /** The question a `clarify` decision asks; `sgx hunt --answer` resumes from it. */
  question?: string | null;
}

export interface HuntOptions extends FactOptions {
  /** Most probes to run. Default 6. */
  rounds?: number;
  /**
   * Refuse to ask a judge a request bigger than this many estimated tokens. The hunt then drops to
   * its facts-only path instead of sending something nobody priced.
   */
  maxTokens?: number;
  /** Who answers the policies' questions. Default: TypeSafe when a key is set, else nobody. */
  asker?: Asker | null;
  /** How a probe is run. Default: the repository's test command. */
  runner?: ProbeRunner | null;
  /** Keep the probe journal in memory instead of `.sgx/journal.db`. Tests use it. */
  memoryJournal?: boolean;
  rates?: RateBook;
  /** Plan the probes without running any. */
  dryRun?: boolean;
}

export interface HuntResult {
  symptom: string;
  epoch: number;
  /** Whether a judge answered. False means every question took its neutral answer. */
  judged: boolean;
  model: string | null;
  /** Which provider answered, when the request went through jev's routing. */
  provider: string | null;
  /** What the prior's request was priced at before it was sent. */
  estimate: { tokens: number; usd: number; warnings: string[] } | null;
  /** Round trips to the judge. */
  requests: number;
  candidates: Candidate[];
  dropped: number;
  drift: Finding[];
  prior: Belief;
  belief: Belief;
  /** The judge's raw answers to `sgx-locate`: what calibration reads back later. */
  locateAnswers: Record<string, JSONValue>;
  /** The last verdict this hunt took, with what it was given: what threshold tuning replays. */
  verdict: { input: VerdictInput; answers: Record<string, JSONValue> } | null;
  top: Ranked[];
  margin: number;
  probes: ProbeRun[];
  available: Probe[];
  locate: Verdict;
  decision: Verdict;
  /** The probe a hunt would run next: what `--dry-run` reports instead of running it. */
  planned: { probe: string; gain: number } | null;
  /** Dispatcher outcomes that were not an ordinary run: a duplicate, a budget, a refusal. */
  skipped: { probe: string; status: string }[];
  /** What ran and what it showed, as the verdict policy read it. */
  transcript: string;
}

const verdict = (d: { action: string; target: string | null; reason: string | null; data?: unknown }): Verdict => {
  // A `clarify` decision carries its question in `data`, the way `#lang jev` records it.
  const question = (d.data as { question?: unknown } | null)?.question;
  return { action: d.action, target: d.target, reason: d.reason, ...(typeof question === "string" ? { question } : {}) };
};

/** Lines the verdict policy judges: what ran, what it showed, and what it covered. */
export function transcriptOf(runs: readonly ProbeRun[], byHandle: Map<string, Candidate>): string {
  if (runs.length === 0) return "no probe has run yet";
  return runs
    .map((r) => {
      const names = r.covers.map((h) => byHandle.get(h)?.qualname ?? h).join(", ");
      const what = r.source === "symptom" ? "reported failing in the symptom" : r.failed ? `reproduced the symptom (${Math.round(r.ms)} ms)` : `passed (${Math.round(r.ms)} ms)`;
      return `${r.probe}: ${what}; it exercises ${names || "nothing on the list"}`;
    })
    .join("\n");
}

/**
 * What one request of this policy over this input would cost, before it is sent. Estimation is
 * jev's: ~4 characters per token, and the warnings its own budget check raises.
 */
export async function priceRequest(policy: CompiledPolicy, input: JSONValue): Promise<HuntResult["estimate"]> {
  try {
    const jev = await loadJev();
    const report = jev.cost(policy, { input });
    return { tokens: report.per_call.tokens, usd: report.per_call.usd, warnings: [...report.warnings] };
  } catch {
    // A price is a courtesy, never a reason to refuse to hunt.
    return null;
  }
}

/**
 * Probes the symptom itself reports as failing: a case probe whose name the symptom quotes. Only
 * case probes qualify — a whole file covers every candidate, so knowing it fails discriminates
 * nothing.
 */
export function knownFailing(probes: readonly Probe[], symptom: string): Probe[] {
  const quoted = namedCases(symptom).map((q) => q.toLowerCase());
  const lower = symptom.toLowerCase();
  return probes.filter((p) => {
    if (!p.test) return false;
    const name = p.test.toLowerCase();
    return quoted.some((q) => q === name || q.includes(name) || name.includes(q)) || lower.includes(name);
  });
}

/** Find the code that explains `symptom`. Runs probes unless `dryRun` or no runner is available. */
export async function hunt(graph: Graph, root: string, symptom: string, opts: HuntOptions = {}): Promise<HuntResult> {
  const rounds = opts.rounds ?? DEFAULT_ROUNDS;
  const rates = opts.rates ?? DEFAULT_RATES;
  let asker = opts.asker === undefined ? (judgeAvailable() ? typesafeAsker() : null) : opts.asker;
  const facts: HuntFacts = await gatherFacts(graph, root, symptom, opts);
  const byHandle = new Map(facts.candidates.map((c) => [c.handle, c]));
  let requests = 0;
  let model: string | null = null;
  let provider: string | null = null;
  let estimate: HuntResult["estimate"] = null;

  const empty = (reason: string): HuntResult => ({
    symptom,
    epoch: facts.epoch,
    judged: asker !== null,
    model,
    provider,
    estimate,
    requests,
    candidates: facts.candidates,
    dropped: facts.dropped,
    drift: facts.drift,
    prior: {},
    belief: {},
    locateAnswers: {},
    verdict: null,
    top: [],
    margin: 0,
    probes: [],
    available: facts.probes,
    locate: { action: "escalate", target: "widen", reason },
    decision: { action: "escalate", target: "widen", reason },
    planned: null,
    skipped: [],
    transcript: "no candidate to probe",
  });

  if (facts.candidates.length === 0) {
    return empty("nothing indexed matches this symptom: name a file, a symbol or a stack frame, or edit the code first");
  }

  // 1. The prior: one request, one question per candidate.
  const locate = await locatePolicy();
  const locateState = locate.buildState(locateInput(symptom, facts.candidates) as unknown as JSONValue);
  const locateQuestions = locate.questions(locateState.state);
  // Price it before sending it. A hunt over a big candidate set is the only request here that can
  // get large, and a request nobody priced is a request nobody can budget.
  estimate = await priceRequest(locate, locateInput(symptom, facts.candidates) as unknown as JSONValue);
  const tooBig = opts.maxTokens !== undefined && estimate !== null && estimate.tokens > opts.maxTokens;
  let answers: Record<string, JSONValue>;
  if (asker && !tooBig) {
    const asked = await asker.ask(locateState.state, locateQuestions);
    answers = asked.answers;
    model = asked.model;
    provider = asked.provider ?? provider;
    requests += 1;
  } else {
    answers = neutralAnswers(locateQuestions);
    if (tooBig) asker = null;
  }
  const locateDecision = verdict(locate.decide(answers, { facts: locateState.facts, state: locateState.state }));

  // Judged: the judge's probabilities. Unjudged: the graph's own weights, which is the honest
  // ordering to bisect with when nobody answered.
  const priorWeights = asker
    ? priorFrom(facts.candidates, answers)
    : Object.fromEntries(facts.candidates.map((c) => [c.handle, c.weight]));
  const prior = normalize(priorWeights);
  let belief = prior;

  if (locateDecision.action === "escalate" || locateDecision.action === "clarify") {
    return {
      ...empty(locateDecision.reason ?? "the symptom could not be localized"),
      prior,
      belief,
      locateAnswers: answers,
      verdict: null,
      top: ranking(belief),
      margin: marginOf(belief),
      locate: locateDecision,
      decision: locateDecision,
      model,
      requests,
    };
  }

  // 2. The bisect. The verdict policy is asked after every probe, including before the first.
  const policy = await verdictPolicy();
  const runs: ProbeRun[] = [];
  const skipped: { probe: string; status: string }[] = [];
  const done = new Set<string>();

  // Evidence the person already gave: a probe whose case the symptom names is known to fail. It
  // is the strongest evidence in the hunt and it costs nothing, so it is applied before any probe
  // is chosen — and never run again.
  for (const probe of knownFailing(facts.probes, symptom)) {
    runs.push({ probe: probe.id, kind: probe.kind, command: "(named by the symptom)", source: "symptom", failed: true, exitCode: 1, ms: 0, covers: probe.covers, detail: "" });
    done.add(probe.id);
    belief = update(belief, probe, true, rates);
  }
  let decision: Verdict = { action: "escalate", target: "review", reason: "no verdict was reached" };
  let lastVerdict: HuntResult["verdict"] = null;
  let dispatcher: Awaited<ReturnType<typeof makeProbeDispatcher>> | null = null;

  // What the hunt would run next, whether or not it is allowed to: `--dry-run` reports it.
  let planned: { probe: string; gain: number } | null = null;

  for (let round = 0; round <= rounds; round++) {
    const canRun = opts.runner != null && !opts.dryRun && round < rounds;
    const choice = chooseProbe(belief, facts.probes, done, rates);
    if (round === 0 && choice) planned = { probe: choice.probe.id, gain: choice.gain };
    const next = canRun ? choice : null;
    const leader = ranking(belief)[0];
    const lead = leader ? byHandle.get(leader.handle) : undefined;
    const lastFail = runs.filter((r) => r.failed).at(-1);
    const input: VerdictInput = {
      symptom,
      probeId: next?.probe.id ?? "",
      probeFile: next?.probe.file ?? "",
      probeTest: next?.probe.test ?? "",
      culprit: lead ? `${lead.qualname}  ${lead.path}:${lead.line}` : "nothing",
      transcript: transcriptOf(runs, byHandle),
      top: leader?.p ?? 0,
      margin: marginOf(belief),
      probes: runs.length,
      probesLeft: next ? 1 : 0,
      isolated: lastFail !== undefined && lastFail.covers.length === 1 && lastFail.covers[0] === leader?.handle,
      judged: asker !== null,
    };
    const built = policy.buildState(input as unknown as JSONValue);
    const questions = policy.questions(built.state);
    let verdictAnswers: Record<string, JSONValue>;
    if (asker) {
      const asked = await asker.ask(built.state, questions);
      verdictAnswers = asked.answers;
      model = asked.model ?? model;
      provider = asked.provider ?? provider;
      requests += 1;
    } else {
      verdictAnswers = neutralAnswers(questions);
    }
    const raw = policy.decide(verdictAnswers, { facts: built.facts, state: built.state });
    decision = verdict(raw);
    lastVerdict = { input, answers: verdictAnswers };
    if (!(decision.action === "act" && decision.target === "probe")) break;
    if (!next || !opts.runner) break;

    // The dispatcher owns the side effect: one claim per probe per epoch, a budget over the day,
    // and `dry-run` without a branch here.
    dispatcher ??= await makeProbeDispatcher(root, policy, opts.runner, { ...(opts.memoryJournal ? { memory: true } : {}) });
    const outcome = await dispatcher.run(built.state, raw, next.probe, facts.epoch);
    done.add(next.probe.id);
    const run = runOf(outcome, next.probe);
    if (!run) {
      skipped.push({ probe: next.probe.id, status: outcome.status });
      // Out of budget is the end of probing, not the end of the hunt: the verdict still speaks.
      if (outcome.status === "over-budget") break;
      continue;
    }
    runs.push({ ...run, source: "run" });
    belief = update(belief, next.probe, run.failed, rates);
  }
  await dispatcher?.close();

  return {
    symptom,
    epoch: facts.epoch,
    judged: asker !== null,
    model,
    provider,
    estimate,
    requests,
    candidates: facts.candidates,
    dropped: facts.dropped,
    drift: facts.drift,
    prior,
    belief,
    locateAnswers: answers,
    verdict: lastVerdict,
    top: ranking(belief),
    margin: marginOf(belief),
    probes: runs,
    available: facts.probes,
    locate: locateDecision,
    decision,
    planned,
    skipped,
    transcript: transcriptOf(runs, byHandle),
  };
}
