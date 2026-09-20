/**
 * sgx-blame: which of these commits could have introduced this failure?
 *
 * The same shape as `sgx-locate`, over commits instead of symbols: one question per commit in one
 * request. The answers are a prior, not a verdict — the bisect still has to prove it, and a
 * bisect over a monotone history is correct whatever the prior says. A good prior only changes
 * where the first probe lands, which is why this policy is allowed to be wrong cheaply.
 */
import type { CompiledPolicy, JSONValue } from "@jev/core";
import type { CommitCandidate } from "../commits.ts";
import { loadJev } from "../jev.ts";

export interface BlameInput {
  symptom: string;
  commits: {
    sha: string;
    subject: string;
    /** Only the files that could explain the symptom, not everything the commit touched. */
    files: string[];
    changed: string;
  }[];
  [key: string]: JSONValue;
}

export function blameInput(symptom: string, commits: readonly CommitCandidate[]): BlameInput {
  return {
    symptom,
    commits: commits.map((c) => ({
      sha: c.short,
      subject: c.subject,
      files: c.files,
      changed: `+${c.insertions}/-${c.deletions}`,
    })),
  };
}

let cached: CompiledPolicy | null = null;

export async function blamePolicy(): Promise<CompiledPolicy> {
  if (cached) return cached;
  const { definePolicy, noulEach, rule, assign, escalate, threshold } = await loadJev();

  const introduced = noulEach(
    "introduced",
    "Could this commit have introduced the failure described in `symptom`? Judge its subject and the files it touched. A commit that only renames, reformats, or adds tests is unlikely to have introduced a behaviour change.",
    "commits",
    { itemKey: "commit" },
  );

  cached = definePolicy({
    name: "sgx-blame",
    version: "1",
    owner: "sgx",
    state: { symptom: { maxChars: 4000 }, commits: {} },
    stateOptions: { redact: ["emails", "keys", "cards", "ssn", "phones", "ips"], maxChars: 40_000 },
    questions: [introduced],
    thresholds: { "introduced-min": 0.4 },
    route: {
      clauses: [rule(introduced.anyYes(threshold("introduced-min")), assign("ranked"))],
      // Nothing in the range looks capable of it. The bisect would still be correct, but the range
      // is the wrong question: say so rather than spending checkouts on it.
      otherwise: escalate("widen", { reason: "no commit in this range looks capable of causing it" }),
    },
  });
  return cached;
}

/** The prior over commits, read off the family's answers in range order. */
export function blamePrior(commits: readonly CommitCandidate[], answers: Record<string, JSONValue>): Record<string, number> {
  const out: Record<string, number> = {};
  commits.forEach((c, i) => {
    const a = answers[`introduced--${i}`] as { noul?: number } | undefined;
    out[c.sha] = typeof a?.noul === "number" ? a.noul : 0;
  });
  return out;
}

export interface Example {
  name: string;
  input: BlameInput;
  answers: Record<string, JSONValue>;
  expect: { action: string; target: string | null };
}

const noulAnswer = (v: number) => ({ type: "noul", noul: v }) as JSONValue;

const input = (n = 2): BlameInput => ({
  symptom: "the token is upper case since last week",
  commits: Array.from({ length: n }, (_, i) => ({ sha: `abc123${i}`, subject: `change ${i}`, files: ["src/a.ts"], changed: "+3/-1" })),
});

export const EXAMPLES: Example[] = [
  {
    name: "a plausible commit starts the bisect",
    input: input(),
    answers: { "introduced--0": noulAnswer(0.7), "introduced--1": noulAnswer(0.1) },
    expect: { action: "assign", target: "ranked" },
  },
  {
    name: "nothing in the range could have done it: widen, do not spend checkouts",
    input: input(),
    answers: { "introduced--0": noulAnswer(0.1), "introduced--1": noulAnswer(0.05) },
    expect: { action: "escalate", target: "widen" },
  },
  {
    name: "an unjudged range is neutral, which is enough to bisect on",
    input: input(),
    answers: { "introduced--0": noulAnswer(0.5), "introduced--1": noulAnswer(0.5) },
    expect: { action: "assign", target: "ranked" },
  },
];
