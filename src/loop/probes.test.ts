import { expect, test } from "bun:test";
import type { Candidate } from "./facts.ts";
import { namedCases } from "./facts.ts";
import { knownFailing } from "./hunt.ts";
import { CASE_COST, FILE_COST, probesForFile, testCases } from "./probes.ts";

const candidate = (qualname: string, handle: string): Candidate =>
  ({ qualname, handle, id: 1, kind: "function", path: "src/a.ts", line: 1, signature: "", origins: ["changed"], drift: [], tests: [], churn: 0, source: "", weight: 1 }) as Candidate;

const TS_FILE = `import { a, b } from "./a.ts";

test("adds two numbers", () => {
  expect(a(1)).toBe(2);
});

test.each([1, 2])("handles %s", (n) => {
  expect(b(n)).toBe(n);
});

describe("a group", () => {
  it("does the other thing", () => {
    expect(a(3)).toBe(3);
  });
});
`;

test("test cases are read out of the file, with the lines each one owns", () => {
  const cases = testCases(TS_FILE, "src/a.test.ts");
  expect(cases.map((c) => c.name)).toEqual(["adds two numbers", "handles %s", "does the other thing"]);
  expect(cases[0]).toMatchObject({ startLine: 3, endLine: 6 });
  // A `describe` is not a case: a probe has to be something a runner can select on its own.
  expect(cases.some((c) => c.name === "a group")).toBe(false);
});

test("python, go and rust cases are recognised; an unknown language has none", () => {
  expect(testCases("def test_login():\n  pass\n", "tests/test_auth.py").map((c) => c.name)).toEqual(["test_login"]);
  expect(testCases("func TestLogin(t *testing.T) {\n}\n", "auth_test.go").map((c) => c.name)).toEqual(["TestLogin"]);
  expect(testCases("fn test_login() {}\n", "src/auth.rs").map((c) => c.name)).toEqual(["test_login"]);
  expect(testCases(TS_FILE, "src/a.test.rb")).toEqual([]);
});

test("a case covers the candidates its own lines reference", () => {
  const refs = [
    { name: "a", line: 4 },
    { name: "b", line: 8 },
    { name: "a", line: 13 },
  ];
  const probes = probesForFile("src/a.test.ts", TS_FILE, refs, ["@a", "@b"], [candidate("a", "@a"), candidate("b", "@b")]);
  expect(probes.map((p) => [p.id, p.covers])).toEqual([
    ["src/a.test.ts::adds two numbers", ["@a"]],
    ["src/a.test.ts::handles %s", ["@b"]],
    ["src/a.test.ts::does the other thing", ["@a"]],
  ]);
  expect(probes[0]?.cost).toBe(CASE_COST);
  // Every candidate is claimed by a case, so the whole file is not also a probe: it would only
  // repeat evidence the cases already give, less precisely.
  expect(probes.some((p) => p.id === "src/a.test.ts")).toBe(false);
});

test("a candidate no case references keeps the whole file as its probe", () => {
  const probes = probesForFile("src/a.test.ts", TS_FILE, [{ name: "a", line: 4 }], ["@a", "@c"], [candidate("a", "@a"), candidate("Config", "@c")]);
  const file = probes.find((p) => p.id === "src/a.test.ts");
  expect(file).toBeDefined();
  expect(file!.covers).toEqual(["@a", "@c"]);
  expect(file!.cost).toBe(FILE_COST);
  expect(file!.test).toBeUndefined();
});

test("a method is referenced by its last segment", () => {
  const probes = probesForFile("src/a.test.ts", TS_FILE, [{ name: "set", line: 4 }], ["@s"], [candidate("SessionStore.set", "@s")]);
  expect(probes[0]?.covers).toEqual(["@s"]);
});

test("a symptom names its failing case, and that is evidence the hunt already has", () => {
  expect(namedCases("bisect.test.ts fails: 'a lone candidate has the whole margin' — expected 1")).toEqual(["a lone candidate has the whole margin"]);
  const probes = probesForFile("src/a.test.ts", TS_FILE, [{ name: "a", line: 4 }, { name: "b", line: 8 }], ["@a", "@b"], [candidate("a", "@a"), candidate("b", "@b")]);
  const known = knownFailing(probes, "it broke: 'adds two numbers' now returns 3");
  expect(known.map((p) => p.id)).toEqual(["src/a.test.ts::adds two numbers"]);
});

test("a whole file is never taken as known-failing: it covers everything and separates nothing", () => {
  const probes = probesForFile("src/a.test.ts", TS_FILE, [{ name: "a", line: 4 }], ["@a", "@c"], [candidate("a", "@a"), candidate("Config", "@c")]);
  expect(knownFailing(probes, "src/a.test.ts is failing").map((p) => p.id)).toEqual([]);
});
