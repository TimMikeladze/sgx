import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JSONValue } from "jevlang";
import { DEFAULT_RATES } from "./bisect.ts";
import { calibrationCases, huntStats, labelLast, measureRates, readWork, readHunts, recordHunt, recordWork, spendOf, MIN_OBSERVATIONS, type HuntRecord } from "./record.ts";
import type { HuntResult } from "./hunt.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function tempRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "sgx-record-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  return root;
}

const result = (over: Partial<HuntResult> = {}): HuntResult =>
  ({
    symptom: "login is broken",
    epoch: 3,
    judged: true,
    model: "jev-1",
    provider: "typesafe",
    estimate: null,
    requests: 2,
    candidates: [
      { handle: "@a", qualname: "login", path: "src/a.ts", line: 1 },
      { handle: "@b", qualname: "validate", path: "src/a.ts", line: 9 },
    ],
    dropped: 0,
    drift: [],
    prior: { "@a": 0.8, "@b": 0.2 },
    belief: { "@a": 0.9, "@b": 0.1 },
    locateAnswers: { "suspect--0": { type: "noul", noul: 0.8 } as JSONValue, "suspect--1": { type: "noul", noul: 0.2 } as JSONValue },
    top: [
      { handle: "@a", p: 0.9 },
      { handle: "@b", p: 0.1 },
    ],
    margin: 0.8,
    probes: [{ probe: "t::one", kind: "test", command: "x", source: "run", failed: true, exitCode: 1, ms: 4, covers: ["@a"], detail: "" }],
    available: [],
    locate: { action: "assign", target: "ranked", reason: null },
    decision: { action: "assign", target: "accept", reason: null },
    planned: null,
    skipped: [],
    transcript: "t::one failed",
    ...over,
  }) as HuntResult;

test("a hunt is appended, read back, and labelled once", async () => {
  const root = await tempRoot();
  recordHunt(root, result());
  recordHunt(root, result({ symptom: "logout is broken" }));
  expect(readHunts(root).map((r) => r.symptom)).toEqual(["login is broken", "logout is broken"]);

  // The label lands on the newest unlabelled hunt, then on the one before it.
  expect(labelLast(root, "@a")?.symptom).toBe("logout is broken");
  expect(labelLast(root, null)?.symptom).toBe("login is broken");
  expect(labelLast(root, "@a")).toBeNull();
  expect(readHunts(root).map((r) => r.truth)).toEqual([null, "@a"]);
});

test("a record keeps each probe's kind, which a rate measured later cannot recover", async () => {
  const root = await tempRoot();
  const record = recordHunt(root, result());
  expect(record?.probes[0]?.kind).toBe("test");
  expect(record?.candidates[0]).toEqual({ handle: "@a", qualname: "login", path: "src/a.ts", line: 1, prior: 0.8 });
});

const labelled = (n: number, opts: { covers: string[]; failed: boolean; kind?: string }): HuntRecord[] =>
  Array.from({ length: n }, () => ({
    ts: 1,
    symptom: "s",
    epoch: 1,
    model: null,
    judged: true,
    requests: 1,
    candidates: [{ handle: "@a", qualname: "a", path: "a.ts", line: 1, prior: 0.5 }],
    answers: {},
    probes: [{ probe: "p", kind: opts.kind ?? "test", covers: opts.covers, failed: opts.failed, source: "run" as const }],
    decision: { action: "assign", target: "accept", reason: null },
    top: "@a",
    truth: "@a",
  }));

test("rates stay the documented guesses until there are enough observations of each kind", () => {
  const m = measureRates(labelled(5, { covers: ["@a"], failed: false }));
  expect(m.rates.miss).toBe(DEFAULT_RATES.miss);
  expect(m.enough).toBe(false);
  expect(m.covered).toBe(5);
});

test("with enough observations the measured rates replace them", () => {
  const records = [
    // Every probe that covered the culprit passed: a miss rate of 1, which is what the data says.
    ...labelled(MIN_OBSERVATIONS, { covers: ["@a"], failed: false }),
    ...labelled(MIN_OBSERVATIONS, { covers: ["@b"], failed: false }),
  ];
  const m = measureRates(records);
  expect(m.enough).toBe(true);
  expect(m.rates.miss).toBe(1);
  expect(m.rates.flake).toBe(0);
  expect(m.byKind.test?.enough).toBe(true);
  expect(m.rates.byKind?.test).toEqual({ miss: 1, flake: 0 });
});

test("a probe the symptom reported is not an observation the loop made", () => {
  const records = labelled(3, { covers: ["@a"], failed: true }).map((r) => ({
    ...r,
    probes: r.probes.map((p) => ({ ...p, source: "symptom" as const })),
  }));
  expect(measureRates(records).covered).toBe(0);
});

test("accuracy counts only the hunts whose culprit was on the list", () => {
  const records: HuntRecord[] = [
    ...labelled(1, { covers: ["@a"], failed: true }),
    { ...labelled(1, { covers: ["@a"], failed: true })[0]!, truth: null, decision: { action: "escalate", target: "review", reason: null } },
  ];
  const stats = huntStats(records);
  expect(stats.labelled).toBe(2);
  expect(stats.withCulprit).toBe(1);
  expect(stats.top1).toBe(1);
  expect(stats.namedRight).toBe(1);
  expect(stats.escalatedRightly).toBe(1);
});

test("each judgement about one candidate is one calibration observation", async () => {
  const root = await tempRoot();
  recordHunt(root, result());
  labelLast(root, "@a");
  const cases = calibrationCases(readHunts(root));
  expect(cases).toHaveLength(2);
  expect(cases[0]).toEqual({ answers: { suspect: { type: "noul", noul: 0.8 } }, labels: { suspect: true } });
  expect(cases[1]?.labels).toEqual({ suspect: false });
});

test("worker runs are recorded, and their three cost modes are never added together", async () => {
  const root = await tempRoot();
  const run = (over: Partial<Parameters<typeof recordWork>[1]>) =>
    recordWork(root, { target: "@a", tier: "light", attempt: 1, provider: "claude", model: "m", costMode: "reported-usd", usd: 0.25, status: "done", passed: true, accepted: true, ...over });
  run({});
  run({ usd: 0.75 });
  run({ provider: "codex", costMode: "subscription", usd: null, accepted: false });
  run({ provider: "fx", costMode: "unreported", usd: null, passed: false, accepted: false });

  expect(readWork(root)).toHaveLength(4);
  const spend = spendOf(readWork(root));
  expect(spend.runs).toBe(4);
  expect(spend.accepted).toBe(2);
  // Only the runs that reported a price are priced; the other two are counted, never valued.
  expect(spend.reported).toEqual({ runs: 2, usd: 1 });
  expect(spend.subscription).toBe(1);
  expect(spend.unreported).toBe(1);
  expect(spend.byProvider.find((p) => p.provider === "fx")).toEqual({ provider: "fx", runs: 1, accepted: 0, usd: null, modes: ["unreported"] });
});
