import { expect, test } from "bun:test";
import type { CompiledPolicy, JSONValue } from "@jev/core";
import { EXAMPLES as LOCATE_EXAMPLES, locatePolicy, priorFrom } from "./policies/locate.ts";
import { EXAMPLES as VERDICT_EXAMPLES, verdictPolicy } from "./policies/verdict.ts";
import type { Candidate } from "./facts.ts";

/** Build the state the way a run does, then decide from recorded answers. No network. */
const decide = (policy: CompiledPolicy, input: JSONValue, answers: Record<string, JSONValue>) => {
  const built = policy.buildState(input);
  return policy.decide(answers, { facts: built.facts, state: built.state });
};

test("sgx-locate compiles without warnings", async () => {
  const policy = await locatePolicy();
  expect(policy.warnings).toEqual([]);
});

test("sgx-verdict compiles without warnings", async () => {
  const policy = await verdictPolicy();
  expect(policy.warnings).toEqual([]);
});

test("sgx-locate asks one question per candidate plus one about the symptom", async () => {
  const policy = await locatePolicy();
  const { state } = policy.buildState(LOCATE_EXAMPLES[0]!.input);
  expect(Object.keys(policy.questions(state)).sort()).toEqual(["suspect--0", "suspect--1", "understood"]);
});

test.each(LOCATE_EXAMPLES.map((e) => [e.name, e] as const))("sgx-locate: %s", async (_name, example) => {
  const decision = decide(await locatePolicy(), example.input, example.answers);
  expect({ action: decision.action, target: decision.target }).toEqual(example.expect);
});

test.each(VERDICT_EXAMPLES.map((e) => [e.name, e] as const))("sgx-verdict: %s", async (_name, example) => {
  const decision = decide(await verdictPolicy(), example.input, example.answers);
  expect({ action: decision.action, target: decision.target }).toEqual(example.expect);
});

test("sgx-verdict keeps its numbers out of what is sent", async () => {
  const policy = await verdictPolicy();
  const { state, facts } = policy.buildState(VERDICT_EXAMPLES[0]!.input);
  expect(Object.keys(state as Record<string, unknown>).sort()).toEqual(["culprit", "symptom", "transcript"]);
  expect(facts.top).toBe(0.9);
});

test("candidate source is redacted before it leaves the process", async () => {
  const policy = await locatePolicy();
  const dirty = 'const KEY = "sk_live_51H8xQ2eZvKYlo2C0"; // ask ada@example.com, 4111 1111 1111 1111';
  const { state, facts } = policy.buildState({
    symptom: "login fails",
    candidates: [{ handle: "@a", name: "login", kind: "function", path: "src/a.ts", signature: "", why: "changed", drift: [], source: dirty }],
  } as unknown as JSONValue);
  const sent = JSON.stringify(state);
  expect(sent).not.toContain("ada@example.com");
  expect(sent).not.toContain("4111 1111 1111 1111");
  expect(sent).toContain("<email>");
  // The facts keep the original: redaction is about what is sent, not about what the loop knows.
  expect(JSON.stringify(facts)).toContain("ada@example.com");
});

test("the prior reads the family's answers in candidate order", () => {
  const candidates = [{ handle: "@a" }, { handle: "@b" }] as Candidate[];
  const prior = priorFrom(candidates, {
    "suspect--0": { type: "noul", noul: 0.8 } as JSONValue,
    "suspect--1": { type: "noul", noul: 0.1 } as JSONValue,
  });
  expect(prior).toEqual({ "@a": 0.8, "@b": 0.1 });
});

test("a candidate the judge did not answer for scores zero, never a guess", () => {
  const candidates = [{ handle: "@a" }, { handle: "@b" }] as Candidate[];
  expect(priorFrom(candidates, { "suspect--0": { type: "noul", noul: 0.4 } as JSONValue })).toEqual({ "@a": 0.4, "@b": 0 });
});
