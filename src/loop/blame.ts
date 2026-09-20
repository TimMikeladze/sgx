/**
 * `sgx hunt --since <ref>`: which commit introduced it.
 *
 * The same loop as a symbol hunt, over a different set: the graph says which files could explain
 * the symptom, git gives the commits that touched them in the right order, a judged prior orders
 * them, and the bisect proves it. `sgx-verdict` still decides when to stop, so a commit is named
 * under the same rule a symbol is — clear of the runner-up, and the transcript has to support it.
 */
import type { JSONValue } from "@jev/core";
import type { Graph } from "../db/graph.ts";
import { chooseProbe, margin as marginOf, normalize, ranking, update, type Belief, type Probe, type Ranked, type RateBook } from "./bisect.ts";
import { COMMIT_RATES, commitProbes, commitRange, commitWeights, type CommitCandidate } from "./commits.ts";
import { gatherFacts, type FactOptions } from "./facts.ts";
import { judgeAvailable, neutralAnswers, typesafeAsker, type Asker } from "./jev.ts";
import { blameInput, blamePolicy, blamePrior } from "./policies/blame.ts";
import { verdictPolicy, type VerdictInput } from "./policies/verdict.ts";
import { transcriptOf, type ProbeRun, type ProbeRunner, type Verdict } from "./hunt.ts";

export const DEFAULT_CHECKOUTS = 8;

export interface BlameOptions extends FactOptions {
  /** How far back to look. Anything `git rev-list` accepts: `HEAD~50`, a tag, `@{2.weeks.ago}`. */
  since: string;
  /** Most commits to check out. A bisect needs about log2(range) of them. */
  checkouts?: number;
  asker?: Asker | null;
  runner?: ProbeRunner | null;
  rates?: RateBook;
  dryRun?: boolean;
  /** Most commits to carry in the range. */
  range?: number;
}

export interface BlameResult {
  symptom: string;
  since: string;
  epoch: number;
  judged: boolean;
  model: string | null;
  requests: number;
  commits: CommitCandidate[];
  /** The files the range was filtered to: what the graph said could explain the symptom. */
  paths: string[];
  prior: Belief;
  belief: Belief;
  /** The judge's raw answers to `sgx-blame`, for calibration. */
  answers: Record<string, JSONValue>;
  top: Ranked[];
  margin: number;
  probes: ProbeRun[];
  skipped: { probe: string; status: string }[];
  available: Probe[];
  decision: Verdict;
  transcript: string;
  /** True when the leading commit is the oldest in the range, so the cause may predate it. */
  atRangeEdge: boolean;
}

const verdictOf = (d: { action: string; target: string | null; reason: string | null; data?: unknown }): Verdict => {
  const question = (d.data as { question?: unknown } | null)?.question;
  return { action: d.action, target: d.target, reason: d.reason, ...(typeof question === "string" ? { question } : {}) };
};

/** Find the commit that introduced the symptom. Never touches the working tree. */
export async function blame(graph: Graph, root: string, symptom: string, opts: BlameOptions): Promise<BlameResult> {
  const checkouts = opts.checkouts ?? DEFAULT_CHECKOUTS;
  const rates: RateBook = opts.rates ?? { ...COMMIT_RATES, byKind: { commit: COMMIT_RATES } };
  const asker = opts.asker === undefined ? (judgeAvailable() ? typesafeAsker() : null) : opts.asker;

  // The candidate files come from the ordinary fact pass: what the symptom names, what it tests,
  // what changed. They are what narrows the range from every commit to the ones that could matter.
  const facts = await gatherFacts(graph, root, symptom, { ...opts, source: false });
  const paths = [...new Set(facts.candidates.map((c) => c.path))];
  const commits = await commitRange(graph, root, opts.since, paths, opts.range);
  const byHandle = new Map(commits.map((c) => [c.sha, { qualname: `${c.short} ${c.subject}`, path: c.short, line: 0 } as never]));

  let requests = 0;
  let model: string | null = null;
  const empty = (reason: string): BlameResult => ({
    symptom, since: opts.since, epoch: facts.epoch, judged: asker !== null, model, requests,
    commits, paths, prior: {}, belief: {}, answers: {}, top: [], margin: 0, probes: [], skipped: [], available: [],
    decision: { action: "escalate", target: "widen", reason },
    transcript: "no commit to probe", atRangeEdge: false,
  });

  if (commits.length === 0) {
    return empty(paths.length > 0 ? `no commit since ${opts.since} touched ${paths.length} candidate file${paths.length === 1 ? "" : "s"}` : `no commit since ${opts.since}`);
  }

  // 1. The prior: one request for the whole range.
  const policy = await blamePolicy();
  const state = policy.buildState(blameInput(symptom, commits) as unknown as JSONValue);
  const questions = policy.questions(state.state);
  let answers: Record<string, JSONValue>;
  if (asker) {
    const asked = await asker.ask(state.state, questions);
    answers = asked.answers;
    model = asked.model;
    requests += 1;
  } else {
    answers = neutralAnswers(questions);
  }
  const decided = verdictOf(policy.decide(answers, { facts: state.facts, state: state.state }));
  // A uniform prior is a perfectly good bisect; the judge only moves where the first probe lands.
  const prior = normalize(asker ? blamePrior(commits, answers) : commitWeights(commits, () => 1));
  let belief = prior;
  if (decided.action === "escalate") return { ...empty(decided.reason ?? "the range is wrong"), prior, belief, top: ranking(belief), margin: marginOf(belief) };

  // 2. The bisect: one probe per commit, covering the prefix up to it.
  const probes = commitProbes(commits);
  const verdict = await verdictPolicy();
  const runs: ProbeRun[] = [];
  const skipped: { probe: string; status: string }[] = [];
  const done = new Set<string>();
  let decision: Verdict = { action: "escalate", target: "review", reason: "no verdict was reached" };

  for (let round = 0; round <= checkouts; round++) {
    const canRun = opts.runner != null && !opts.dryRun && round < checkouts;
    const choice = chooseProbe(belief, probes, done, rates);
    const next = canRun ? choice : null;
    const leader = ranking(belief)[0];
    const lead = leader ? commits.find((c) => c.sha === leader.handle) : undefined;
    const input: VerdictInput = {
      symptom,
      culprit: lead ? `${lead.short} ${lead.subject} (${lead.author})` : "nothing",
      transcript: transcriptOf(runs, byHandle),
      top: leader?.p ?? 0,
      margin: marginOf(belief),
      probes: runs.length,
      probesLeft: next ? 1 : 0,
      // A commit probe that fails and covers one commit is that commit, exactly as a lone test is.
      isolated: runs.filter((r) => r.failed).at(-1)?.covers.length === 1 && runs.filter((r) => r.failed).at(-1)?.covers[0] === leader?.handle,
      judged: asker !== null,
      probeId: next?.probe.id ?? "",
      probeFile: next?.probe.file ?? "",
      probeTest: next?.probe.test ?? "",
    };
    const built = verdict.buildState(input as unknown as JSONValue);
    const vq = verdict.questions(built.state);
    let vAnswers: Record<string, JSONValue>;
    if (asker) {
      const asked = await asker.ask(built.state, vq);
      vAnswers = asked.answers;
      model = asked.model ?? model;
      requests += 1;
    } else {
      vAnswers = neutralAnswers(vq);
    }
    decision = verdictOf(verdict.decide(vAnswers, { facts: built.facts, state: built.state }));
    if (!(decision.action === "act" && decision.target === "probe")) break;
    if (!next || !opts.runner) break;

    const run = await opts.runner(next.probe);
    done.add(next.probe.id);
    if (run.usable === false) {
      skipped.push({ probe: next.probe.id, status: "unusable" });
      runs.push(run);
      continue;
    }
    runs.push(run);
    belief = update(belief, next.probe, run.failed, rates);
  }

  const top = ranking(belief);
  return {
    symptom, since: opts.since, epoch: facts.epoch, judged: asker !== null, model, requests,
    commits, paths, prior, belief, answers, top, margin: marginOf(belief),
    probes: runs, skipped, available: probes, decision,
    transcript: transcriptOf(runs, byHandle),
    // The oldest commit leading means the change may be older than the range itself.
    atRangeEdge: top[0]?.handle === commits[0]?.sha,
  };
}
