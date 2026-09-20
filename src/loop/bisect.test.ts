import { expect, test } from "bun:test";
import { chooseProbe, DEFAULT_RATES, entropy, expectedGain, failureChance, margin, normalize, ranking, update, type Probe } from "./bisect.ts";

const probe = (id: string, covers: string[], cost = 1): Probe => ({ id, kind: "test", file: id, covers, cost });
const uniform = (...handles: string[]) => normalize(Object.fromEntries(handles.map((h) => [h, 1])));

test("normalize scales weights to a distribution", () => {
  expect(normalize({ a: 3, b: 1 })).toEqual({ a: 0.75, b: 0.25 });
});

test("normalize falls back to uniform when every weight is zero", () => {
  expect(normalize({ a: 0, b: 0 })).toEqual({ a: 0.5, b: 0.5 });
  expect(normalize({})).toEqual({});
});

test("entropy is one bit over two equal candidates and zero over a certainty", () => {
  expect(entropy(uniform("a", "b"))).toBeCloseTo(1, 10);
  expect(entropy({ a: 1 })).toBeCloseTo(0, 10);
});

test("a failing probe raises what it covers and lowers what it does not", () => {
  const after = update(uniform("a", "b"), probe("t", ["a"]), true);
  expect(after.a!).toBeGreaterThan(0.9);
  expect(after.b!).toBeLessThan(0.1);
  expect(after.a! + after.b!).toBeCloseTo(1, 10);
});

test("a passing probe lowers what it covers without ever zeroing it", () => {
  const after = update(uniform("a", "b"), probe("t", ["a"]), false);
  expect(after.a!).toBeGreaterThan(0);
  expect(after.a!).toBeLessThan(0.2);
  expect(after.b!).toBeGreaterThan(0.8);
});

test("the miss rate is what keeps a passing probe from being proof", () => {
  const strict = update(uniform("a", "b"), probe("t", ["a"]), false, { miss: 0, flake: 0 });
  expect(strict.a).toBe(0);
  const lenient = update(uniform("a", "b"), probe("t", ["a"]), false, { miss: 0.5, flake: 0 });
  expect(lenient.a!).toBeCloseTo(1 / 3, 10);
});

test("failure chance follows the mass the probe covers", () => {
  const belief = normalize({ a: 3, b: 1 });
  expect(failureChance(belief, probe("t", ["a"]))).toBeCloseTo(0.75 * (1 - DEFAULT_RATES.miss) + 0.25 * DEFAULT_RATES.flake, 10);
});

test("an even split is worth more than a lopsided one", () => {
  const belief = uniform("a", "b", "c", "d");
  const even = expectedGain(belief, probe("even", ["a", "b"]));
  const lopsided = expectedGain(belief, probe("one", ["a"]));
  expect(even).toBeGreaterThan(lopsided);
  expect(even).toBeLessThanOrEqual(1);
});

test("a probe covering everything teaches nothing, so it is never chosen", () => {
  const belief = uniform("a", "b");
  expect(expectedGain(belief, probe("all", ["a", "b"]))).toBeCloseTo(0, 10);
  expect(chooseProbe(belief, [probe("all", ["a", "b"])])).toBeNull();
});

test("chooseProbe takes the most informative probe, then the cheapest, then the first by name", () => {
  const belief = uniform("a", "b", "c", "d");
  const best = chooseProbe(belief, [probe("one", ["a"]), probe("half-b", ["a", "b"], 3), probe("half-a", ["c", "d"], 3)]);
  expect(best?.probe.id).toBe("half-a");

  const cheaper = chooseProbe(belief, [probe("slow", ["a", "b"], 9), probe("fast", ["c", "d"], 1)]);
  expect(cheaper?.probe.id).toBe("fast");
});

test("probes already run, and probes over candidates the belief ruled out, are skipped", () => {
  const belief = normalize({ a: 1, b: 1, c: 0 });
  expect(chooseProbe(belief, [probe("t", ["a"])], new Set(["t"]))).toBeNull();
  expect(chooseProbe(belief, [probe("only-c", ["c"])])).toBeNull();
});

test("two probes are enough to single out one of four candidates", () => {
  let belief = uniform("a", "b", "c", "d");
  belief = update(belief, probe("ab", ["a", "b"]), true);
  belief = update(belief, probe("a", ["a"]), false);
  expect(ranking(belief)[0]?.handle).toBe("b");
  expect(margin(belief)).toBeGreaterThan(0.5);
});

test("a lone candidate has the whole margin", () => {
  expect(margin({ a: 1 })).toBe(1);
  expect(margin({})).toBe(0);
});
