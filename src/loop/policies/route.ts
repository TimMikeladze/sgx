/**
 * sgx-route: what does fixing this need?
 *
 * `jev-ship`'s route policy asks a model how much of the codebase a task touches and whether a
 * mistake would be dangerous. sgx knows both exactly — `impact()` counts the callers and the files,
 * the semantic layer already scored the symbol's risk — so those stop being questions and become
 * facts, and the tier is chosen by arithmetic over them.
 *
 * Two questions are left, because no graph can answer them: whether doing the work would itself
 * reach outside the repository, and whether the brief says enough to act on. ship learned the
 * wording for the first one the hard way — asked "would the worker publish something", Jev read
 * *building a GitHub client* as publishing — so it asks about the work, and names what does not
 * count.
 */
import type { CompiledPolicy, JSONValue } from "@jev/core";
import { loadJev } from "../jev.ts";

export interface RouteInput {
  /** What is being fixed, in the words a person would use. */
  brief: string;
  /** The symbol being changed, and what it looks like. */
  target: string;
  source: string;
  /** Facts, all local: they never leave the process. */
  callers: number;
  callerFiles: number;
  tests: number;
  drift: number;
  /** 0 trivial, 1 moderate, 2 dangerous, from the semantic layer; -1 when it has no opinion. */
  risk: number;
  churn: number;
  /** Attempts already spent on this fix. */
  attempt: number;
  [key: string]: JSONValue;
}

/** Where a blast radius stops being small. Counts, not confidences. */
export const WIDE_CALLERS = 12;
export const WIDE_FILES = 5;

let cached: CompiledPolicy | null = null;

export async function routePolicy(): Promise<CompiledPolicy> {
  if (cached) return cached;
  const { definePolicy, noul, rule, assign, clarify, escalate, threshold, fact, all, any, compare } = await loadJev();

  const outward = noul(
    "outward",
    "Would making the change described in `brief` itself deploy or publish something, submit to an app store, spend money, send messages to real people, or use real credentials? Writing and testing code that could do those things later — against fakes, mocks or placeholder keys — does not count.",
  );
  const underspecified = noul(
    "underspecified",
    "Is `brief` too vague to act on — does it fail to say what the code should do instead of what it does now?",
  );

  cached = definePolicy({
    name: "sgx-route",
    version: "1",
    owner: "sgx",
    state: {
      brief: { maxChars: 2000 },
      target: {},
      source: { maxChars: 4000 },
      callers: { local: true },
      callerFiles: { local: true },
      tests: { local: true },
      drift: { local: true },
      risk: { local: true },
      churn: { local: true },
      attempt: { local: true },
    },
    stateOptions: { redact: ["emails", "keys", "cards", "ssn", "phones", "ips"], maxChars: 12_000 },
    questions: [outward, underspecified],
    // jev's thresholds are confidences, and these two are. How wide "wide" is is not a
    // confidence at all — it is a count the graph produces — so it stays an ordinary constant.
    thresholds: { "outward-min": 0.6, "vague-min": 0.7 },
    route: {
      clauses: [
        rule(underspecified.yes(threshold("vague-min")), clarify("What should it do instead? Name the expected behaviour, or the test that should pass.", underspecified)),
        // Anything outward is a person's decision, whatever the tier would have been.
        rule(outward.yes(threshold("outward-min")), escalate("human-gate", { reason: "the work itself would reach outside the repository" })),
        // A second attempt climbs the ladder: expensive targets are used where a cheaper one
        // demonstrably failed, not on a guess about difficulty.
        rule(compare("gte", fact<number>("attempt"), 2), assign("deep", { reason: "earlier attempts failed" })),
        rule(
          any(
            compare("gte", fact<number>("risk"), 2),
            compare("gte", fact<number>("callers"), WIDE_CALLERS),
            compare("gte", fact<number>("callerFiles"), WIDE_FILES),
          ),
          assign("deep", { reason: "a wide blast radius or dangerous code" }),
        ),
        // Small, covered and quiet: the cheap tier is the right tool.
        rule(all(compare("lte", fact<number>("callers"), 2), compare("gte", fact<number>("tests"), 1), compare("lte", fact<number>("drift"), 0)), assign("light")),
      ],
      otherwise: assign("standard"),
    },
  });
  return cached;
}

export interface Example {
  name: string;
  input: RouteInput;
  answers: Record<string, JSONValue>;
  expect: { action: string; target: string | null };
}

const noulAnswer = (v: number) => ({ type: "noul", noul: v }) as JSONValue;
const answers = (over: { outward?: number; vague?: number } = {}) => ({
  outward: noulAnswer(over.outward ?? 0.05),
  underspecified: noulAnswer(over.vague ?? 0.05),
});

const input = (over: Partial<RouteInput> = {}): RouteInput => ({
  brief: "margin returns 0 for a lone candidate; it should return 1",
  target: "margin  src/loop/bisect.ts:127",
  source: "export function margin() {}",
  callers: 1,
  callerFiles: 1,
  tests: 1,
  drift: 0,
  risk: 0,
  churn: 2,
  attempt: 1,
  ...over,
});

export const EXAMPLES: Example[] = [
  {
    name: "a small, covered, quiet change takes the cheap tier",
    input: input(),
    answers: answers(),
    expect: { action: "assign", target: "light" },
  },
  {
    name: "many callers means the deep tier, with no question asked about it",
    input: input({ callers: 20 }),
    answers: answers(),
    expect: { action: "assign", target: "deep" },
  },
  {
    name: "code the semantic layer called dangerous takes the deep tier",
    input: input({ risk: 2 }),
    answers: answers(),
    expect: { action: "assign", target: "deep" },
  },
  {
    name: "a second attempt climbs the ladder",
    input: input({ attempt: 2 }),
    answers: answers(),
    expect: { action: "assign", target: "deep" },
  },
  {
    name: "untested code is not light work, even when it is small",
    input: input({ tests: 0 }),
    answers: answers(),
    expect: { action: "assign", target: "standard" },
  },
  {
    name: "anything outward goes to a person",
    input: input(),
    answers: answers({ outward: 0.8 }),
    expect: { action: "escalate", target: "human-gate" },
  },
  {
    name: "a brief with no expected behaviour is asked about, not guessed at",
    input: input({ brief: "make it better" }),
    answers: answers({ vague: 0.9 }),
    expect: { action: "clarify", target: null },
  },
];
