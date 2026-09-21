/**
 * What every hunt leaves behind, and what that history is worth.
 *
 * A hunt already produces the two things calibration needs: a probability per candidate, and — once
 * someone says which symbol it actually was — whether that probability was right. Recording them is
 * the difference between thresholds chosen by argument and thresholds chosen by evidence
 * (`docs/jev-harness.md` §7).
 *
 * The file is JSONL under `.sgx/`, not a table, so it survives a re-index and a schema change and
 * can be read by anything.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { JSONValue } from "jevlang";
import { SGX_DIR } from "../db/graph.ts";
import { DEFAULT_RATES, type RateBook, type Rates } from "./bisect.ts";
import type { BlameResult } from "./blame.ts";
import type { HuntResult } from "./hunt.ts";

export const HUNTS_FILE = join(SGX_DIR, "hunts.jsonl");

/**
 * Observations of each kind before measured rates replace the guessed ones. Twenty is not a
 * calibrated number; it is the point at which a measured rate stops being one anecdote.
 */
export const MIN_OBSERVATIONS = 20;

export interface HuntRecord {
  ts: number;
  /** Which loop produced it: a symbol hunt, or a commit bisect. */
  mode?: "hunt" | "blame";
  /**
   * The family whose answers this record carries — `suspect` for a symbol hunt, `introduced` for a
   * commit bisect. Calibration needs to know which, because they are different questions.
   */
  family?: string;
  symptom: string;
  epoch: number;
  model: string | null;
  judged: boolean;
  requests: number;
  candidates: { handle: string; qualname: string; path: string; line: number; prior: number }[];
  /** The judge's raw answers to `sgx-locate`, which is what `calibrate` reads. */
  answers: Record<string, JSONValue>;
  probes: { probe: string; kind: string; covers: string[]; failed: boolean; source: "run" | "symptom" }[];
  decision: { action: string; target: string | null; reason: string | null };
  top: string | null;
  /** The question the hunt asked, when it decided to clarify rather than guess. */
  question?: string;
  /** The last verdict's input and answers, which is what threshold tuning replays. */
  verdict?: { input: Record<string, JSONValue>; answers: Record<string, JSONValue> };
  /** The handle it actually was, `null` for "none of these", absent until someone says. */
  truth?: string | null;
}

const path = (root: string): string => join(root, HUNTS_FILE);

/** Append one hunt. Recording never fails a hunt: a history that cannot be written is not an error. */
export function recordHunt(root: string, result: HuntResult): HuntRecord | null {
  const record: HuntRecord = {
    ts: Date.now(),
    mode: "hunt",
    family: "suspect",
    symptom: result.symptom,
    epoch: result.epoch,
    model: result.model,
    judged: result.judged,
    requests: result.requests,
    candidates: result.candidates.map((c) => ({ handle: c.handle, qualname: c.qualname, path: c.path, line: c.line, prior: result.prior[c.handle] ?? 0 })),
    answers: result.locateAnswers,
    // The kind is recorded now even though every probe is a test today: a rate measured over a
    // mixed history cannot be split apart afterwards.
    probes: result.probes.map((p) => ({ probe: p.probe, kind: p.kind, covers: p.covers, failed: p.failed, source: p.source })),
    decision: result.decision,
    top: result.top[0]?.handle ?? null,
    ...(result.decision.question ? { question: result.decision.question } : {}),
    ...(result.verdict ? { verdict: { input: result.verdict.input as unknown as Record<string, JSONValue>, answers: result.verdict.answers } } : {}),
  };
  try {
    mkdirSync(dirname(path(root)), { recursive: true });
    appendFileSync(path(root), `${JSON.stringify(record)}\n`);
    return record;
  } catch {
    return null;
  }
}

/** Every recorded hunt, oldest first. Unreadable lines are skipped rather than failing the read. */
export function readHunts(root: string): HuntRecord[] {
  if (!existsSync(path(root))) return [];
  const out: HuntRecord[] = [];
  for (const line of readFileSync(path(root), "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line) as HuntRecord);
    } catch {
      // A truncated line is a lost observation, not a broken history.
    }
  }
  return out;
}

/**
 * Say what the last unlabelled hunt actually was. `null` means "none of the candidates", which is
 * as much a label as a handle is: it says the escalation was right.
 */
export function labelLast(root: string, truth: string | null): HuntRecord | null {
  const records = readHunts(root);
  for (let i = records.length - 1; i >= 0; i--) {
    const record = records[i]!;
    if (record.truth !== undefined) continue;
    record.truth = truth;
    writeFileSync(path(root), `${records.map((r) => JSON.stringify(r)).join("\n")}\n`);
    return record;
  }
  return null;
}

export const WORK_FILE = join(SGX_DIR, "work.jsonl");

/** One worker run, as the loop saw it: who ran it, what it cost, and whether the work was taken. */
export interface WorkRecord {
  ts: number;
  target: string;
  tier: string;
  attempt: number;
  provider: string | null;
  model: string | null;
  /**
   * The provider's own cost mode, unchanged: `reported-usd` with a number, `subscription` for a
   * plan that priced nothing, `unreported` for a CLI that said nothing at all. No price is ever
   * invented for a provider that did not give one.
   */
  costMode: string;
  usd: number | null;
  status: string;
  passed: boolean;
  accepted: boolean;
  /** Set when the run failed after it may already have written files (jev's `mutated`). */
  mutated?: boolean;
  failure?: string;
}

const workPath = (root: string): string => join(root, WORK_FILE);

/** Append one worker run. Like `recordHunt`, a history that cannot be written is not an error. */
export function recordWork(root: string, record: Omit<WorkRecord, "ts"> & { ts?: number }): WorkRecord | null {
  const row: WorkRecord = { ts: Date.now(), ...record };
  try {
    mkdirSync(dirname(workPath(root)), { recursive: true });
    appendFileSync(workPath(root), `${JSON.stringify(row)}\n`);
    return row;
  } catch {
    return null;
  }
}

/** Every recorded worker run, oldest first. */
export function readWork(root: string): WorkRecord[] {
  if (!existsSync(workPath(root))) return [];
  const out: WorkRecord[] = [];
  for (const line of readFileSync(workPath(root), "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line) as WorkRecord);
    } catch {
      // A truncated line is a lost observation, not a broken history.
    }
  }
  return out;
}

/** What the loop has spent, in the three buckets a provider can report — never summed together. */
export interface Spend {
  runs: number;
  accepted: number;
  /** Runs that reported a price, and their total in USD. */
  reported: { runs: number; usd: number };
  /** Runs a subscription paid for: counted, never priced. */
  subscription: number;
  /** Runs whose provider reported nothing at all — fx, unless its own auth says subscription. */
  unreported: number;
  byProvider: { provider: string; runs: number; accepted: number; usd: number | null; modes: string[] }[];
}

/**
 * Summarize worker runs. The three modes stay apart on purpose: adding a subscription call to a
 * reported dollar figure invents a price, and the one thing a harness must not do about money is
 * make a number up.
 */
export function spendOf(records: readonly WorkRecord[]): Spend {
  const spend: Spend = { runs: records.length, accepted: 0, reported: { runs: 0, usd: 0 }, subscription: 0, unreported: 0, byProvider: [] };
  const by = new Map<string, { runs: number; accepted: number; usd: number | null; modes: Set<string> }>();
  for (const r of records) {
    if (r.accepted) spend.accepted += 1;
    if (r.costMode === "reported-usd" && typeof r.usd === "number") {
      spend.reported.runs += 1;
      spend.reported.usd += r.usd;
    } else if (r.costMode === "subscription") spend.subscription += 1;
    else spend.unreported += 1;
    const id = r.provider ?? "unknown";
    const row = by.get(id) ?? { runs: 0, accepted: 0, usd: null, modes: new Set<string>() };
    row.runs += 1;
    if (r.accepted) row.accepted += 1;
    if (r.costMode === "reported-usd" && typeof r.usd === "number") row.usd = (row.usd ?? 0) + r.usd;
    row.modes.add(r.costMode);
    by.set(id, row);
  }
  spend.reported.usd = Math.round(spend.reported.usd * 10000) / 10000;
  spend.byProvider = [...by]
    .map(([provider, v]) => ({ provider, runs: v.runs, accepted: v.accepted, usd: v.usd === null ? null : Math.round(v.usd * 10000) / 10000, modes: [...v.modes].sort() }))
    .sort((a, b) => b.runs - a.runs || (a.provider < b.provider ? -1 : 1));
  return spend;
}

export interface Measured {
  rates: RateBook;
  /** Probes that covered the culprit, and probes that did not. */
  covered: number;
  uncovered: number;
  /** Whether both counts cleared `MIN_OBSERVATIONS`; until then `rates` are the defaults. */
  enough: boolean;
  /** The same counts per kind of probe, which is what a second kind of evidence will need. */
  byKind: Record<string, { covered: number; uncovered: number; miss: number; flake: number; enough: boolean }>;
}

/**
 * The rates the recorded probes actually show. A probe the symptom reported is not an observation
 * this loop made, so only probes it ran count.
 */
export function measureRates(records: readonly HuntRecord[]): Measured {
  const tally = new Map<string, { covered: number; missed: number; uncovered: number; flaked: number }>();
  const bump = (kind: string, covers: boolean, failed: boolean) => {
    const t = tally.get(kind) ?? tally.set(kind, { covered: 0, missed: 0, uncovered: 0, flaked: 0 }).get(kind)!;
    if (covers) {
      t.covered += 1;
      if (!failed) t.missed += 1;
    } else {
      t.uncovered += 1;
      if (failed) t.flaked += 1;
    }
  };
  for (const record of records) {
    const truth = record.truth;
    if (!truth) continue;
    for (const probe of record.probes) {
      if (probe.source !== "run") continue;
      const covers = probe.covers.includes(truth);
      bump("all", covers, probe.failed);
      bump(probe.kind || "test", covers, probe.failed);
    }
  }
  const all = tally.get("all") ?? { covered: 0, missed: 0, uncovered: 0, flaked: 0 };
  const ok = (t: { covered: number; uncovered: number }) => t.covered >= MIN_OBSERVATIONS && t.uncovered >= MIN_OBSERVATIONS;
  const byKind: Measured["byKind"] = {};
  const overrides: Record<string, Rates> = {};
  for (const [kind, t] of tally) {
    if (kind === "all") continue;
    const enough = ok(t);
    const miss = t.covered ? t.missed / t.covered : DEFAULT_RATES.miss;
    const flake = t.uncovered ? t.flaked / t.uncovered : DEFAULT_RATES.flake;
    byKind[kind] = { covered: t.covered, uncovered: t.uncovered, miss, flake, enough };
    if (enough) overrides[kind] = { miss, flake };
  }
  const enough = ok(all);
  const rates: RateBook = enough
    ? { miss: all.missed / all.covered, flake: all.flaked / all.uncovered }
    : { ...DEFAULT_RATES };
  if (Object.keys(overrides).length) rates.byKind = overrides;
  return { covered: all.covered, uncovered: all.uncovered, enough, byKind, rates };
}

export interface HuntStats {
  labelled: number;
  unlabelled: number;
  /** Labelled hunts where the culprit was on the list: the denominator for the rank numbers. */
  withCulprit: number;
  /** Labelled hunts whose leader was the culprit, and whose top three contained it. */
  top1: number;
  top3: number;
  /** Named a culprit and was right; named one and was wrong; escalated when it had no answer. */
  namedRight: number;
  namedWrong: number;
  escalated: number;
  /** Escalations where the culprit really was not in the candidate set. */
  escalatedRightly: number;
  measured: Measured;
  requests: { total: number; perHunt: number };
}

const rank = (record: HuntRecord): number => {
  const order = [...record.candidates].sort((a, b) => b.prior - a.prior);
  return order.findIndex((c) => c.handle === record.truth);
};

export function huntStats(records: readonly HuntRecord[]): HuntStats {
  const labelled = records.filter((r) => r.truth !== undefined);
  let top1 = 0;
  let top3 = 0;
  let namedRight = 0;
  let namedWrong = 0;
  let escalated = 0;
  let escalatedRightly = 0;
  for (const record of labelled) {
    const named = record.decision.target === "accept";
    if (record.truth === null) {
      if (!named) {
        escalated += 1;
        escalatedRightly += 1;
      } else namedWrong += 1;
      continue;
    }
    // The leader of the final belief is what the hunt would tell a person.
    if (record.top === record.truth) top1 += 1;
    const r = rank(record);
    if (r >= 0 && r < 3) top3 += 1;
    if (named) (record.top === record.truth ? (namedRight += 1) : (namedWrong += 1));
    else escalated += 1;
  }
  const total = records.reduce((n, r) => n + r.requests, 0);
  return {
    labelled: labelled.length,
    unlabelled: records.length - labelled.length,
    withCulprit: labelled.filter((r) => typeof r.truth === "string").length,
    top1,
    top3,
    namedRight,
    namedWrong,
    escalated,
    escalatedRightly,
    measured: measureRates(labelled),
    requests: { total, perHunt: records.length ? total / records.length : 0 },
  };
}

/**
 * Cases in the shape `jevlang`'s `calibrate` takes.
 *
 * One judgement about one candidate is one observation, so each candidate becomes its own case
 * under the family's own name. Keeping the generated `suspect--3` ids apart would report two dozen
 * questions with one observation each, which is not what was asked twenty-four times.
 */
export function calibrationCases(records: readonly HuntRecord[]): { answers: Record<string, JSONValue>; labels: Record<string, JSONValue> }[] {
  const out: { answers: Record<string, JSONValue>; labels: Record<string, JSONValue> }[] = [];
  for (const record of records) {
    if (record.truth === undefined) continue;
    record.candidates.forEach((c, i) => {
      const answer = record.answers[`${record.family ?? "suspect"}--${i}`];
      if (!answer) return;
      const question = record.family ?? "suspect";
      out.push({ answers: { [question]: answer }, labels: { [question]: c.handle === record.truth } });
    });
  }
  return out;
}

/** One point on the threshold grid, and how the recorded hunts would have gone under it. */
export interface TuneRow {
  overrides: Record<string, number>;
  /** Hunts whose decision under these thresholds matched what the label says it should have been. */
  correct: number;
  total: number;
  accuracy: number;
  /** Named a culprit that was not the one, which is the expensive mistake. */
  wrong: number;
}

/**
 * What the recorded hunts say the verdict's thresholds should be.
 *
 * Nothing is re-asked: each hunt's own answers are re-decided with `overrides`, which is jev's own
 * mechanism for exactly this. The right decision is known from the label — accept when the leader
 * really was the culprit, hand over otherwise — so accuracy here is accuracy against evidence.
 */
export function tuneVerdict(
  policy: { decide(answers: Record<string, JSONValue>, options?: { facts?: Record<string, JSONValue>; overrides?: Record<string, number> }): { action: string; target: string | null }; buildState(input: JSONValue): { state: JSONValue; facts: Record<string, JSONValue> } },
  records: readonly HuntRecord[],
  grid: Record<string, number[]>,
): TuneRow[] {
  const cases = records.filter((r) => r.truth !== undefined && r.verdict);
  const points: Record<string, number>[] = [{}];
  for (const [name, values] of Object.entries(grid)) {
    const next: Record<string, number>[] = [];
    for (const point of points) for (const value of values) next.push({ ...point, [name]: value });
    points.length = 0;
    points.push(...next);
  }
  const rows: TuneRow[] = [];
  for (const overrides of points) {
    let correct = 0;
    let wrong = 0;
    for (const record of cases) {
      const built = policy.buildState(record.verdict!.input as unknown as JSONValue);
      let decision: { action: string; target: string | null };
      try {
        decision = policy.decide(record.verdict!.answers, { facts: built.facts, overrides });
      } catch {
        // A threshold combination the policy refuses (a band that would invert) is not a point.
        continue;
      }
      const named = decision.target === "accept";
      const shouldName = typeof record.truth === "string" && record.top === record.truth;
      if (named === shouldName) correct += 1;
      else if (named) wrong += 1;
    }
    rows.push({ overrides, correct, wrong, total: cases.length, accuracy: cases.length ? correct / cases.length : 0 });
  }
  // Best first; among equals, the one that names a wrong culprit least often.
  return rows.sort((a, b) => b.accuracy - a.accuracy || a.wrong - b.wrong);
}

/** The grid `sgx hunt --tune` searches: the three numbers a verdict actually turns on. */
export const VERDICT_GRID: Record<string, number[]> = {
  "top-min": [0.3, 0.4, 0.5, 0.6, 0.7],
  "margin-min": [0.15, 0.25, 0.35, 0.45, 0.55],
  "consistent-min": [0.5, 0.6, 0.7, 0.8],
};

/** A commit bisect, recorded the same way a symbol hunt is, so its rates can be measured too. */
export function recordBlame(root: string, result: BlameResult): HuntRecord | null {
  const record: HuntRecord = {
    ts: Date.now(),
    mode: "blame",
    family: "introduced",
    symptom: result.symptom,
    epoch: result.epoch,
    model: result.model,
    judged: result.judged,
    requests: result.requests,
    candidates: result.commits.map((c) => ({ handle: c.sha, qualname: c.subject, path: c.short, line: 0, prior: result.prior[c.sha] ?? 0 })),
    answers: result.answers,
    probes: result.probes.map((p) => ({ probe: p.probe, kind: p.kind, covers: p.covers, failed: p.failed, source: p.source })),
    decision: result.decision,
    top: result.top[0]?.handle ?? null,
  };
  try {
    mkdirSync(dirname(path(root)), { recursive: true });
    appendFileSync(path(root), `${JSON.stringify(record)}\n`);
    return record;
  } catch {
    return null;
  }
}
