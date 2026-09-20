/**
 * sgx-locate: which of these candidates could produce this failure?
 *
 * One request carries one question per candidate (a `noul-each` family) plus one about the symptom
 * itself, so ranking N candidates costs one round trip. The family's answers are the prior the
 * bisect starts from; the decision here only says whether the hunt may start at all.
 *
 * The candidates come from the graph (`facts.ts`) — what changed, what a stack frame names, what
 * those call. Nothing in this policy searches; it judges a list it was handed.
 */
import type { CompiledPolicy, JSONValue } from "@jev/core";
import type { Candidate } from "../facts.ts";
import { loadJev } from "../jev.ts";

/** What the judge sees. Candidates are sent; the counts are local, so they stay out of the request. */
export interface LocateInput {
  symptom: string;
  candidates: {
    handle: string;
    name: string;
    kind: string;
    path: string;
    signature: string;
    /** Why it is a candidate at all: "changed", "frame", "seed", "dependency". */
    why: string;
    /** `check` rules that fired on its file, if any. */
    drift: string[];
    source: string;
  }[];
  [key: string]: JSONValue;
}

/** The judge's own words, trimmed to what it can act on. */
export function locateInput(symptom: string, candidates: readonly Candidate[]): LocateInput {
  return {
    symptom,
    candidates: candidates.map((c) => ({
      handle: c.handle,
      name: c.qualname,
      kind: c.kind,
      path: c.path,
      signature: c.signature,
      why: c.origins.join(", "),
      drift: c.drift,
      source: c.source,
    })),
  };
}

let cached: CompiledPolicy | null = null;

/** The compiled policy. Built once; construction validates it, so a typo here throws at load. */
export async function locatePolicy(): Promise<CompiledPolicy> {
  if (cached) return cached;
  const { definePolicy, noul, noulEach, rule, assign, clarify, escalate, threshold } = await loadJev();

  const suspect = noulEach(
    "suspect",
    "Could the code in this candidate produce the failure described in `symptom`? Judge the code you are shown, not the file it sits in. Being near the failure is not enough: the code has to be able to cause it.",
    "candidates",
    { itemKey: "candidate" },
  );
  const understood = noul(
    "understood",
    "Does `symptom` describe a concrete failure — a message, a wrong result, a crash, a specific misbehaviour — rather than a vague complaint or a feature request?",
  );

  cached = definePolicy({
    name: "sgx-locate",
    version: "1",
    owner: "sgx",
    // Candidate source is repository text going to a third party. jev's named redactors run over
    // the whole state before it is sent, and `keys` also blanks a value whose own field name looks
    // like a credential. A per-candidate cap keeps one enormous function from crowding the batch.
    state: { symptom: { maxChars: 4000 }, candidates: {} },
    stateOptions: { redact: ["emails", "keys", "cards", "ssn", "phones", "ips"], maxChars: 60_000 },
    questions: [suspect, understood],
    thresholds: { "understood-min": 0.6, "suspect-min": 0.5 },
    route: {
      clauses: [
        // Not an escalation: a question, which `sgx hunt --answer` resumes. A hunt that dead-ends
        // on a vague report teaches nobody anything.
        rule(
          understood.no(threshold("understood-min")),
          clarify("What actually went wrong — the error message, the wrong value, the failing test's name, or the command you ran?", understood, {
            reason: "the symptom is too vague to localize",
          }),
        ),
        rule(suspect.anyYes(threshold("suspect-min")), assign("ranked")),
      ],
      // Nothing on the list can explain it: widening beats bisecting a set that does not contain
      // the culprit.
      otherwise: escalate("widen", { reason: "no candidate plausibly explains the symptom" }),
    },
  });
  return cached;
}

/** The prior, read straight off the family's answers: candidate handle → probability. */
export function priorFrom(candidates: readonly Candidate[], answers: Record<string, JSONValue>): Record<string, number> {
  const out: Record<string, number> = {};
  candidates.forEach((c, i) => {
    const a = answers[`suspect--${i}`] as { noul?: number } | undefined;
    out[c.handle] = typeof a?.noul === "number" ? a.noul : 0;
  });
  return out;
}

export interface Example {
  name: string;
  input: LocateInput;
  answers: Record<string, JSONValue>;
  expect: { action: string; target: string | null };
}

const candidate = (handle: string): LocateInput["candidates"][number] => ({
  handle,
  name: `fn${handle}`,
  kind: "function",
  path: "src/a.ts",
  signature: "f(): void",
  why: "changed",
  drift: [],
  source: "function f() {}",
});

const input = (n = 2): LocateInput => ({
  symptom: "login returns 500 after the session refactor",
  candidates: Array.from({ length: n }, (_, i) => candidate(`@c${i}`)),
});

const noulAnswer = (v: number) => ({ type: "noul", noul: v }) as JSONValue;

/** The cases that pin the routing down, in the shape `#lang jev`'s `example` records them. */
export const EXAMPLES: Example[] = [
  {
    name: "a plausible candidate starts the hunt",
    input: input(),
    answers: { "suspect--0": noulAnswer(0.8), "suspect--1": noulAnswer(0.1), understood: noulAnswer(0.9) },
    expect: { action: "assign", target: "ranked" },
  },
  {
    name: "a vague symptom is sent back before anything is judged",
    input: input(),
    answers: { "suspect--0": noulAnswer(0.9), "suspect--1": noulAnswer(0.9), understood: noulAnswer(0.2) },
    expect: { action: "clarify", target: null },
  },
  {
    name: "nothing on the list explains it: widen, do not bisect",
    input: input(),
    answers: { "suspect--0": noulAnswer(0.2), "suspect--1": noulAnswer(0.1), understood: noulAnswer(0.95) },
    expect: { action: "escalate", target: "widen" },
  },
  {
    name: "an unjudged run is neutral everywhere: it still ranks, and sgx-verdict is where it refuses",
    input: input(),
    answers: { "suspect--0": noulAnswer(0.5), "suspect--1": noulAnswer(0.5), understood: noulAnswer(0.5) },
    expect: { action: "assign", target: "ranked" },
  },
];
