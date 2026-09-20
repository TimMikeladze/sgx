import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JSONValue } from "@jev/core";
import type { Probe } from "./bisect.ts";
import { JOURNAL_FILE, makeProbeDispatcher, runOf } from "./dispatch.ts";
import type { ProbeRun } from "./hunt.ts";
import { verdictPolicy } from "./policies/verdict.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

const probe: Probe = { id: "src/a.test.ts::adds", kind: "test", file: "src/a.test.ts", test: "adds", covers: ["@a"], cost: 1 };

/** The `act probe` decision the verdict policy produces when a probe is still worth running. */
async function probeDecision() {
  const policy = await verdictPolicy();
  const input = {
    symptom: "x", culprit: "a  src/a.ts:1", transcript: "none", top: 0.4, margin: 0.1,
    probes: 0, probesLeft: 1, isolated: false, judged: true,
    probeId: probe.id, probeFile: probe.file, probeTest: probe.test,
  };
  const built = policy.buildState(input as unknown as JSONValue);
  const decision = policy.decide({ consistent: { type: "noul", noul: 0.5 } as JSONValue }, { facts: built.facts, state: built.state });
  return { policy, state: built.state, decision };
}

const run = (n: { count: number }) => async (p: Probe): Promise<ProbeRun> => {
  n.count += 1;
  return { probe: p.id, kind: p.kind, command: "fake", source: "run", failed: true, exitCode: 1, ms: 1, covers: p.covers, detail: "" };
};

async function tempRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "sgx-dispatch-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("the probe action runs, and its result comes back as a probe run", async () => {
  const { policy, state, decision } = await probeDecision();
  const calls = { count: 0 };
  const d = await makeProbeDispatcher(await tempRoot(), policy, run(calls), { memory: true });
  const outcome = await d.run(state, decision, probe, 7);
  d.close();
  expect(outcome.status).toBe("ran");
  expect(runOf(outcome, probe)?.failed).toBe(true);
  expect(calls.count).toBe(1);
});

test("the same probe at the same epoch is never run twice, even in another process", async () => {
  const root = await tempRoot();
  const { policy, state, decision } = await probeDecision();
  const calls = { count: 0 };

  const first = await makeProbeDispatcher(root, policy, run(calls), {});
  expect((await first.run(state, decision, probe, 7)).status).toBe("ran");
  first.close();

  // A second dispatcher over the same journal file is the same situation as a second process.
  const second = await makeProbeDispatcher(root, policy, run(calls), {});
  const again = await second.run(state, decision, probe, 7);
  second.close();
  expect(again.status).toBe("duplicate");
  expect(runOf(again, probe)?.failed).toBe(true);
  expect(calls.count).toBe(1);
  expect(existsSync(join(root, JOURNAL_FILE))).toBe(true);
});

test("a new epoch is a new observation, so the probe runs again", async () => {
  const root = await tempRoot();
  const { policy, state, decision } = await probeDecision();
  const calls = { count: 0 };
  const d = await makeProbeDispatcher(root, policy, run(calls), {});
  await d.run(state, decision, probe, 7);
  expect((await d.run(state, decision, probe, 8)).status).toBe("ran");
  d.close();
  expect(calls.count).toBe(2);
});

test("probing stops at its budget instead of at the repository's patience", async () => {
  const { policy, state, decision } = await probeDecision();
  const calls = { count: 0 };
  const d = await makeProbeDispatcher(await tempRoot(), policy, run(calls), { memory: true, budget: { max: 1, per: 3600 } });
  await d.run(state, decision, probe, 1);
  const second = await d.run(state, decision, { ...probe, id: "src/a.test.ts::other", test: "other" }, 1);
  d.close();
  expect(second.status).toBe("over-budget");
  expect(calls.count).toBe(1);
});

test("a dry run decides everything and runs nothing", async () => {
  const { policy, state, decision } = await probeDecision();
  const calls = { count: 0 };
  const d = await makeProbeDispatcher(await tempRoot(), policy, run(calls), { memory: true, dryRun: true });
  const outcome = await d.run(state, decision, probe, 1);
  d.close();
  expect(outcome.status).toBe("dry-run");
  expect(calls.count).toBe(0);
});
