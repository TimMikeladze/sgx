/**
 * The exact half of a hunt: a belief over candidates, and which probe to run next.
 *
 * Nothing here calls a model. The model supplies the prior (one batched judgement over the
 * candidate list, `policies/locate.ts`); the search itself is arithmetic, so it is deterministic,
 * replayable and testable offline — the split `docs/jev-harness.md` §5 argues for.
 */

/** A runnable experiment. Running it either reproduces the symptom (`failed`) or does not. */
export interface Probe {
  /** Unique: the test file's path, `path::case name` for one case in it, or `commit:<short sha>`. */
  id: string;
  /**
   * What kind of evidence running it produces. A unit test and a commit checkout are not equally
   * reliable, so each kind carries its own error rates (`RateBook`).
   */
  kind: "test" | "commit";
  /** The test file to run — or, for a commit probe, the commit to check out. */
  file: string;
  /** One case in it, when the runner can select a single case. */
  test?: string;
  /** Candidate handles this probe exercises. */
  covers: string[];
  /** Relative price of running it; only used to break ties between equally informative probes. */
  cost: number;
}

/** A probability per candidate handle. Always sums to 1 when it comes from `normalize`. */
export type Belief = Record<string, number>;

/**
 * How wrong a probe can be about what it exercises.
 * `miss`: the probe covers the culprit and still passes (partial coverage, a path not taken).
 * `flake`: the probe fails although it does not cover the culprit (shared setup, a flaky test).
 * Conservative defaults: a probe moves the belief, it never settles it alone. `sgx loop calibrate`
 * (M4) replaces these with rates measured from recorded hunts.
 */
export interface Rates {
  miss: number;
  flake: number;
}

export const DEFAULT_RATES: Rates = { miss: 0.15, flake: 0.02 };

/**
 * Rates with a per-kind override. A unit test that passes says something quite different from a
 * screenshot a model judged, so the day a second kind of probe exists it must not inherit the
 * first one's error rate. Until then `byKind` is simply empty.
 */
export interface RateBook extends Rates {
  byKind?: Record<string, Rates>;
}

export const ratesFor = (book: RateBook, kind: string): Rates => book.byKind?.[kind] ?? { miss: book.miss, flake: book.flake };

/** Scale weights to a distribution. All-zero (or empty) weights fall back to uniform. */
export function normalize(weights: Belief): Belief {
  const keys = Object.keys(weights);
  if (keys.length === 0) return {};
  let total = 0;
  for (const k of keys) total += Math.max(0, weights[k] ?? 0);
  if (total <= 0) return Object.fromEntries(keys.map((k) => [k, 1 / keys.length]));
  return Object.fromEntries(keys.map((k) => [k, Math.max(0, weights[k] ?? 0) / total]));
}

/** Shannon entropy in bits: how much the belief still does not know. */
export function entropy(belief: Belief): number {
  let h = 0;
  for (const p of Object.values(belief)) if (p > 0) h -= p * Math.log2(p);
  return h;
}

/** P(the probe reproduces the symptom | this candidate is the culprit). */
export function failureLikelihood(covered: boolean, rates: Rates = DEFAULT_RATES): number {
  return covered ? 1 - rates.miss : rates.flake;
}

/** P(the probe reproduces the symptom) under the current belief. */
export function failureChance(belief: Belief, probe: Probe, rates: RateBook = DEFAULT_RATES): number {
  const covers = new Set(probe.covers);
  const r = ratesFor(rates, probe.kind);
  let p = 0;
  for (const [handle, weight] of Object.entries(belief)) p += weight * failureLikelihood(covers.has(handle), r);
  return p;
}

/** Bayes. A probe that passes does not zero its candidates — it only multiplies them by `miss`. */
export function update(belief: Belief, probe: Probe, failed: boolean, rates: RateBook = DEFAULT_RATES): Belief {
  const covers = new Set(probe.covers);
  const r = ratesFor(rates, probe.kind);
  const next: Belief = {};
  for (const [handle, weight] of Object.entries(belief)) {
    const fail = failureLikelihood(covers.has(handle), r);
    next[handle] = weight * (failed ? fail : 1 - fail);
  }
  return normalize(next);
}

/** Bits of entropy the probe is expected to remove. */
export function expectedGain(belief: Belief, probe: Probe, rates: RateBook = DEFAULT_RATES): number {
  const before = entropy(belief);
  const pFail = failureChance(belief, probe, rates);
  const after = pFail * entropy(update(belief, probe, true, rates)) + (1 - pFail) * entropy(update(belief, probe, false, rates));
  return before - after;
}

/**
 * The most informative probe not yet run. Ties break on cost, then on id, so a hunt over the same
 * facts always runs the same probes in the same order.
 */
export function chooseProbe(
  belief: Belief,
  probes: readonly Probe[],
  done: ReadonlySet<string> = new Set(),
  rates: RateBook = DEFAULT_RATES,
): { probe: Probe; gain: number } | null {
  let best: { probe: Probe; gain: number } | null = null;
  for (const probe of probes) {
    if (done.has(probe.id)) continue;
    // A probe that touches nothing in the belief cannot discriminate.
    if (!probe.covers.some((h) => (belief[h] ?? 0) > 0)) continue;
    const gain = expectedGain(belief, probe, rates);
    if (gain <= 1e-9) continue;
    if (
      best === null ||
      gain > best.gain + 1e-9 ||
      (Math.abs(gain - best.gain) <= 1e-9 && (probe.cost < best.probe.cost || (probe.cost === best.probe.cost && probe.id < best.probe.id)))
    ) {
      best = { probe, gain };
    }
  }
  return best;
}

export interface Ranked {
  handle: string;
  p: number;
}

/** Candidates by probability, best first. */
export function ranking(belief: Belief): Ranked[] {
  return Object.entries(belief)
    .map(([handle, p]) => ({ handle, p }))
    .sort((a, b) => b.p - a.p || a.handle.localeCompare(b.handle));
}

/** How far ahead the leader is: the gap to the runner-up (1 when it stands alone). */
export function margin(belief: Belief): number {
  const r = ranking(belief);
  if (r.length === 0) return 0;
  if (r.length === 1) return 1;
  return (r[0]?.p ?? 0) - (r[1]?.p ?? 0);
}
