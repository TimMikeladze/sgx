/**
 * sgx-owner: may the harness decide this itself?
 *
 * A run that stops at every question is not autonomous, and a run that answers every question is
 * not safe. This policy is the line between them, and it is the only decision in the harness that
 * is *about* a decision: given the question a worker raised, the brief it came from and what the
 * graph says the work touches, is this a choice a person must make?
 *
 * Three things make it a person's: it is a product or business judgement rather than an
 * engineering one; acting on the wrong guess would be expensive to undo; or the question itself is
 * about something outward — money, credentials, publishing, real people. Everything else the owner
 * agent answers, the assumption is written to the inbox, and the run continues.
 */
import type { CompiledPolicy, JSONValue } from "jevlang";
import { loadJev } from "../jev.ts";

export interface OwnerInput {
  /** The question the worker raised, verbatim. */
  question: string;
  /** What the task was, and what the run as a whole is for. */
  task: string;
  brief: string;
  /** Facts, all local. */
  files: number;
  callers: number;
  /** How many questions this task has already had answered for it. */
  answered: number;
  [key: string]: JSONValue;
}

let cached: CompiledPolicy | null = null;

export async function ownerPolicy(): Promise<CompiledPolicy> {
  if (cached) return cached;
  const { definePolicy, noul, rule, assign, threshold, fact, any, compare } = await loadJev();

  const productDecision = noul(
    "product-decision",
    "Is `question` a product or business judgement — what the thing should do, what it should be called, what it should cost, who it is for — rather than an engineering choice about how to build what `brief` already describes?",
  );
  const costly = noul(
    "costly",
    "Would guessing wrong on `question` be expensive to undo — data loss, a public interface others depend on, a migration, or work that would have to be thrown away?",
  );
  const outward = noul(
    "outward",
    "Is `question` about something outward: spending money, real credentials, publishing or deploying, or messaging real people? Choosing how to write or test code that could do those things later does not count.",
  );

  cached = definePolicy({
    name: "sgx-owner",
    version: "1",
    owner: "sgx",
    state: {
      question: { maxChars: 2000 },
      task: { maxChars: 1000 },
      brief: { maxChars: 2000 },
      files: { local: true },
      callers: { local: true },
      answered: { local: true },
    },
    stateOptions: { redact: ["emails", "keys", "cards", "ssn", "phones", "ips"], maxChars: 12_000 },
    questions: [productDecision, costly, outward],
    thresholds: { "product-min": 0.6, "costly-min": 0.6, "outward-min": 0.6 },
    route: {
      clauses: [
        rule(
          any(
            productDecision.yes(threshold("product-min")),
            costly.yes(threshold("costly-min")),
            outward.yes(threshold("outward-min")),
          ),
          assign("person", { reason: "this is a decision for a person" }),
        ),
        // A task that has already had several questions answered for it is drifting away from its
        // brief, whatever each answer looked like on its own.
        rule(compare("gte", fact<number>("answered"), 3), assign("person", { reason: "too much of this task has been assumed" })),
      ],
      otherwise: assign("proxy"),
    },
  });
  return cached;
}

export interface Example {
  name: string;
  input: OwnerInput;
  answers: Record<string, JSONValue>;
  expect: { action: string; target: string | null };
}

const noulAnswer = (v: number) => ({ type: "noul", noul: v }) as JSONValue;
const answers = (over: { product?: number; costly?: number; outward?: number } = {}) => ({
  "product-decision": noulAnswer(over.product ?? 0.05),
  costly: noulAnswer(over.costly ?? 0.05),
  outward: noulAnswer(over.outward ?? 0.05),
});

const input = (over: Partial<OwnerInput> = {}): OwnerInput => ({
  question: "should the retry wait one second or two between attempts?",
  task: "add a retry to the uploader",
  brief: "uploads fail on a flaky connection; retry them",
  files: 2,
  callers: 3,
  answered: 0,
  ...over,
});

export const EXAMPLES: Example[] = [
  { name: "an engineering detail is decided by the harness", input: input(), answers: answers(), expect: { action: "assign", target: "proxy" } },
  { name: "a product judgement goes to a person", input: input({ question: "should the free plan include exports?" }), answers: answers({ product: 0.9 }), expect: { action: "assign", target: "person" } },
  { name: "an expensive guess goes to a person", input: input({ question: "should this migration drop the old column?" }), answers: answers({ costly: 0.8 }), expect: { action: "assign", target: "person" } },
  { name: "anything outward goes to a person", input: input({ question: "which production API key should it use?" }), answers: answers({ outward: 0.9 }), expect: { action: "assign", target: "person" } },
  { name: "a task that has been assumed at three times over goes to a person", input: input({ answered: 3 }), answers: answers(), expect: { action: "assign", target: "person" } },
];
