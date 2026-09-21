/**
 * sgx-finish: is this fix done?
 *
 * The loop ran the checks itself; the worker's summary is one input, never the verdict. That is
 * `jev-ship`'s position, and its comments record why — judged on the summary alone, an honest
 * caveat ("not tested as a standalone bundle") read as work left undone. Here the summary sits
 * beside facts the loop measured: whether the covering tests pass, whether the change left new
 * contract drift, and how many files actually changed.
 *
 * `retry` means "again, with what went wrong attached"; `sgx-route` decides whether that retry
 * climbs a tier.
 */
import type { CompiledPolicy, JSONValue } from "jevlang";
import { loadJev } from "../jev.ts";

export interface FinishInput {
  /** What the worker was asked to do, and what it says it did. */
  task: string;
  summary: string;
  /** Facts the loop measured, all local. */
  passed: boolean;
  /** Findings `check` reports on the changed files that were not there before. */
  newDrift: number;
  changed: number;
  attempt: number;
  maxAttempts: number;
  /** The worker's own status: done, blocked, needs-input. */
  status: string;
  [key: string]: JSONValue;
}

let cached: CompiledPolicy | null = null;

export async function finishPolicy(): Promise<CompiledPolicy> {
  if (cached) return cached;
  const { definePolicy, noul, rule, assign, threshold, fact, all, any, not, eq, compare } = await loadJev();

  const unfinished = noul(
    "unfinished",
    "Does `summary` say that part of `task` was left undone, or announce a next step of `task` instead of reporting it done? Only what `task` asks for counts. Not undone: work that belongs elsewhere, anything `task` did not ask for, caveats about situations the worker could not test, and checks the worker was told not to run itself.",
  );
  const needsOwner = noul(
    "needs-owner",
    "Does `summary` ask a question that only the product's owner could answer, such as a preference or a business decision?",
  );

  cached = definePolicy({
    name: "sgx-finish",
    version: "2",
    owner: "sgx",
    state: {
      task: { maxChars: 2000 },
      summary: { maxChars: 6000 },
      passed: { local: true },
      newDrift: { local: true },
      changed: { local: true },
      attempt: { local: true },
      maxAttempts: { local: true },
      status: { local: true },
    },
    stateOptions: { redact: ["emails", "keys", "cards", "ssn", "phones", "ips"], maxChars: 12_000 },
    questions: [unfinished, needsOwner],
    thresholds: { "unfinished-min": 0.7, "owner-min": 0.7 },
    route: {
      clauses: [
        rule(any(eq(fact<string>("status"), "needs-input"), needsOwner.yes(threshold("owner-min"))), assign("ask-owner", { reason: "the worker needs a decision only a person can make" })),
        rule(
          all(
            fact<boolean>("passed"),
            compare("lte", fact<number>("newDrift"), 0),
            compare("gt", fact<number>("changed"), 0),
            not(eq(fact<string>("status"), "blocked")),
            not(unfinished.yes(threshold("unfinished-min"))),
          ),
          assign("accept"),
        ),
        // Out of attempts with every measured fact in favour: only the judge's reading of the summary
        // stood in the way. Giving up would discard work that may well be done, so a person decides.
        rule(
          all(
            compare("gte", fact<number>("attempt"), fact<number>("maxAttempts")),
            fact<boolean>("passed"),
            compare("lte", fact<number>("newDrift"), 0),
            compare("gt", fact<number>("changed"), 0),
            not(eq(fact<string>("status"), "blocked")),
          ),
          assign("owner-review", { reason: "out of attempts; the checks pass, but the summary reads as part of the task left undone" }),
        ),
        rule(compare("gte", fact<number>("attempt"), fact<number>("maxAttempts")), assign("give-up", { reason: "out of attempts" })),
        rule(not(fact<boolean>("passed")), assign("retry", { reason: "the covering tests still fail" })),
        rule(compare("gt", fact<number>("newDrift"), 0), assign("retry", { reason: "the change left contract drift behind it" })),
        rule(compare("lte", fact<number>("changed"), 0), assign("retry", { reason: "nothing changed" })),
        // Each way past `accept` gets its own reason: "work left undone" for all of them hid which
        // one it was, and a person reading the run could not tell a blocked worker from the judge.
        rule(eq(fact<string>("status"), "blocked"), assign("retry", { reason: "the worker reported itself blocked" })),
        rule(unfinished.yes(threshold("unfinished-min")), assign("retry", { reason: "the checks pass, but the summary reads as part of the task left undone" })),
      ],
      otherwise: assign("retry", { reason: "work left undone" }),
    },
  });
  return cached;
}

export interface Example {
  name: string;
  input: FinishInput;
  answers: Record<string, JSONValue>;
  expect: { action: string; target: string | null };
}

const noulAnswer = (v: number) => ({ type: "noul", noul: v }) as JSONValue;
const answers = (over: { unfinished?: number; owner?: number } = {}) => ({
  unfinished: noulAnswer(over.unfinished ?? 0.05),
  "needs-owner": noulAnswer(over.owner ?? 0.05),
});

const input = (over: Partial<FinishInput> = {}): FinishInput => ({
  task: "make margin return 1 for a lone candidate",
  summary: "changed the guard and the test passes",
  passed: true,
  newDrift: 0,
  changed: 1,
  attempt: 1,
  maxAttempts: 3,
  status: "done",
  ...over,
});

export const EXAMPLES: Example[] = [
  { name: "tests pass, nothing drifted, files changed: accept", input: input(), answers: answers(), expect: { action: "assign", target: "accept" } },
  { name: "failing tests are retried", input: input({ passed: false }), answers: answers(), expect: { action: "assign", target: "retry" } },
  { name: "a fix that leaves contract drift is retried", input: input({ newDrift: 2 }), answers: answers(), expect: { action: "assign", target: "retry" } },
  { name: "a fix that changed nothing is retried", input: input({ changed: 0 }), answers: answers(), expect: { action: "assign", target: "retry" } },
  { name: "out of attempts, give up rather than spend again", input: input({ passed: false, attempt: 3 }), answers: answers(), expect: { action: "assign", target: "give-up" } },
  { name: "a summary that announces the next step is not done", input: input(), answers: answers({ unfinished: 0.9 }), expect: { action: "assign", target: "retry" } },
  { name: "out of attempts with passing checks, a person decides", input: input({ attempt: 3 }), answers: answers({ unfinished: 0.9 }), expect: { action: "assign", target: "owner-review" } },
  { name: "a blocked worker is retried, and says so", input: input({ status: "blocked" }), answers: answers(), expect: { action: "assign", target: "retry" } },
  {
    // The qh0rm give-up: the schema task noted the server had no routes yet — another task's file.
    name: "noting another task's missing piece is not unfinished work",
    input: input({
      task: "the data model: model the data — this task owns only: src/db/schema.ts, src/shared/api.ts; anything outside them belongs to another task",
      summary: "replaced the placeholder table; tsc and bun test pass. src/server.ts still serves only /api/health, so the new routes are not served yet.",
    }),
    answers: answers({ unfinished: 0.1 }),
    expect: { action: "assign", target: "accept" },
  },
  { name: "a question only the owner can answer goes to the owner", input: input(), answers: answers({ owner: 0.85 }), expect: { action: "assign", target: "ask-owner" } },
  { name: "the worker asking for input goes to the owner", input: input({ status: "needs-input" }), answers: answers(), expect: { action: "assign", target: "ask-owner" } },
];
