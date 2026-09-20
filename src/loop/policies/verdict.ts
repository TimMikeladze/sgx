/**
 * sgx-verdict: is this hunt over, and with what?
 *
 * Asked once after every probe, so the loop's control flow is the policy's, not the caller's.
 * It decides among: run another probe, name the culprit, or hand it to someone with the evidence.
 *
 * The numbers are facts the bisect computed (`bisect.ts`) and are `local`: they never leave the
 * process. The one thing a model is asked is the one thing arithmetic cannot settle — whether the
 * probe transcript actually singles this symbol out, or is merely compatible with it. A high
 * posterior over a thin candidate set is exactly how a confident wrong answer looks.
 */
import type { CompiledPolicy, JSONValue } from "@jev/core";

import { loadJev } from "../jev.ts";

export interface VerdictInput {
  symptom: string;
  /** The leading candidate, as a person would read it: `qualname  path:line`. */
  culprit: string;
  /** What ran and what it showed, one line per probe. */
  transcript: string;
  /** Posterior of the leader, 0–1. */
  top: number;
  /** Gap to the runner-up. */
  margin: number;
  /** Probes run so far, and probes still available. */
  probes: number;
  probesLeft: number;
  /** A failing probe covered exactly one candidate: the graph isolated it, no judgement needed. */
  isolated: boolean;
  /** Whether a judge answered at all. False on the facts-only path. */
  judged: boolean;
  /** The probe the bisect would run next, so the decision to probe names what it means. */
  probeId: string;
  probeFile: string;
  probeTest: string;
  [key: string]: JSONValue;
}

let cached: CompiledPolicy | null = null;

export async function verdictPolicy(): Promise<CompiledPolicy> {
  if (cached) return cached;
  const { definePolicy, noul, rule, act, assign, escalate, threshold, fact, all, not, compare } = await loadJev();

  const consistent = noul(
    "consistent",
    "Does `transcript` — the probes that ran and what each one showed — single out `culprit` as the cause of `symptom`? Answer no if the evidence merely fails to rule it out, or if the probes never exercised it.",
  );

  cached = definePolicy({
    name: "sgx-verdict",
    version: "1",
    owner: "sgx",
    state: {
      symptom: {},
      culprit: {},
      transcript: { maxChars: 4000 },
      top: { local: true },
      margin: { local: true },
      probes: { local: true },
      probesLeft: { local: true },
      isolated: { local: true },
      judged: { local: true },
      probeId: { local: true },
      probeFile: { local: true },
      probeTest: { local: true },
    },
    // Running a probe is a side effect in someone's repository, so it is a declared action rather
    // than a label the loop interprets: the dispatcher checks these parameters, claims the probe
    // once per epoch, and counts it against a budget.
    actions: {
      probe: {
        doc: "Run one test file, or one case in it, to see whether it reproduces the symptom.",
        params: { id: { type: "string" }, file: { type: "string" }, test: { type: "string", optional: true } },
        timeout: 180,
      },
    },
    stateOptions: { redact: ["emails", "keys", "cards", "ssn", "phones", "ips"], maxChars: 12_000 },
    questions: [consistent],
    thresholds: { "top-min": 0.5, "margin-min": 0.35, "consistent-min": 0.7, "isolated-min": 0.9 },
    route: {
      clauses: [
        // The graph did it on its own: a failing probe that covers one candidate needs no judge.
        rule(
          all(fact<boolean>("isolated"), compare("gte", fact<number>("top"), threshold("isolated-min"))),
          assign("accept", { reason: "a failing probe covers this candidate alone" }),
        ),
        // Evidence before a verdict: while a probe can still teach something, run it. A prior is
        // only allowed to settle a hunt once probing has nothing left to add.
        rule(compare("gt", fact<number>("probesLeft"), 0), act("probe", { id: fact("probeId"), file: fact("probeFile"), test: fact("probeTest") })),
        // `top` is diluted by however many candidates the graph proposed, so the decisive number is
        // `margin` — how far clear of the runner-up the leader is — with `top` only as a floor.
        rule(
          all(
            fact<boolean>("judged"),
            compare("gte", fact<number>("top"), threshold("top-min")),
            compare("gte", fact<number>("margin"), threshold("margin-min")),
            consistent.yes(threshold("consistent-min")),
          ),
          assign("accept"),
        ),
        rule(not(fact<boolean>("judged")), escalate("review", { reason: "no judge answered: the facts alone do not single out one candidate" })),
      ],
      otherwise: escalate("review", { reason: "the evidence does not single one candidate out" }),
    },
  });
  return cached;
}

export interface Example {
  name: string;
  input: VerdictInput;
  answers: Record<string, JSONValue>;
  expect: { action: string; target: string | null };
}

const noulAnswer = (v: number) => ({ type: "noul", noul: v }) as JSONValue;

const state = (over: Partial<VerdictInput> = {}): VerdictInput => ({
  symptom: "login returns 500",
  culprit: "login  src/auth/login.ts:12",
  transcript: "src/auth/login.test.ts failed",
  top: 0.9,
  margin: 0.5,
  probes: 1,
  probesLeft: 1,
  isolated: false,
  judged: true,
  probeId: "src/auth/login.test.ts::logs in",
  probeFile: "src/auth/login.test.ts",
  probeTest: "logs in",
  ...over,
});

export const EXAMPLES: Example[] = [
  {
    name: "a well-separated leader the transcript supports, with probing exhausted, is accepted",
    input: state({ probesLeft: 0 }),
    answers: { consistent: noulAnswer(0.9) },
    expect: { action: "assign", target: "accept" },
  },
  {
    name: "evidence first: a probe that can still teach something runs before any acceptance",
    input: state({ top: 0.99, margin: 0.98, probesLeft: 1 }),
    answers: { consistent: noulAnswer(0.95) },
    expect: { action: "act", target: "probe" },
  },
  {
    name: "a failing probe that covers one candidate settles it without a judge",
    input: state({ isolated: true, top: 0.97, judged: false }),
    answers: { consistent: noulAnswer(0.5) },
    expect: { action: "assign", target: "accept" },
  },
  {
    name: "a high posterior the transcript does not support is handed over, not named",
    input: state({ probesLeft: 0, top: 0.95, margin: 0.9 }),
    answers: { consistent: noulAnswer(0.2) },
    expect: { action: "escalate", target: "review" },
  },
  {
    name: "a thin margin with probes left keeps probing",
    input: state({ top: 0.5, margin: 0.05, probesLeft: 3 }),
    answers: { consistent: noulAnswer(0.9) },
    expect: { action: "act", target: "probe" },
  },
  {
    name: "a thin margin with nothing left to run is handed over",
    input: state({ top: 0.6, margin: 0.1, probesLeft: 0, probes: 3 }),
    answers: { consistent: noulAnswer(0.9) },
    expect: { action: "escalate", target: "review" },
  },
  {
    name: "no judge and nothing isolated: escalate, and say that is why",
    input: state({ judged: false, probesLeft: 0, top: 0.99, margin: 0.9 }),
    answers: { consistent: noulAnswer(0.5) },
    expect: { action: "escalate", target: "review" },
  },
];
