import { afterEach, expect, test } from "bun:test";
import { copyFileSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { main } from "../cli.ts";
import { openGraph, SGX_DIR, type Graph } from "../db/graph.ts";
import { loadConfig, setEnrichMode } from "../index/config.ts";
import { indexRepo } from "../index/indexer.ts";
import { copyFixture, type TempRepo } from "../../test/helpers/repo.ts";
import { acquireEnrichLock, enrichLockHeld, maybeAutoEnrich, planAutoEnrich, releaseEnrichLock } from "./auto.ts";
import { countPendingSubjects, enrich } from "./enrich.ts";

const RECORDED = join(import.meta.dir, "..", "..", "test", "fixtures", "semantic", "mini.json");

const repos: TempRepo[] = [];
afterEach(async () => {
  while (repos.length) await repos.pop()!.cleanup();
});

/** The mini fixture indexed, with the recorded judgements in place so the judge never reaches out. */
async function indexed(): Promise<{ repo: TempRepo; graph: Graph }> {
  const repo = await copyFixture();
  repos.push(repo);
  const graph = openGraph(repo.root);
  await indexRepo(graph);
  copyFileSync(RECORDED, join(repo.root, SGX_DIR, "semantic.json"));
  return { repo, graph };
}

/** Without a key and offline-clean, so the plan's judge check is about the fixture, not this shell. */
function noKey(): () => void {
  const saved = { a: process.env.SGX_TYPESAFE_API_KEY, b: process.env.TYPESAFE_API_KEY, o: process.env.SGX_OFFLINE };
  delete process.env.SGX_TYPESAFE_API_KEY;
  delete process.env.TYPESAFE_API_KEY;
  delete process.env.SGX_OFFLINE;
  return () => {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k as keyof typeof saved]; else process.env[k as keyof typeof saved] = v;
  };
}

test("the plan names every reason it would not run", async () => {
  const restore = noKey();
  try {
    const { repo, graph } = await indexed();
    expect(planAutoEnrich(repo.root, graph)).toEqual({ run: false, reason: "off" });
    setEnrichMode(repo.root, "auto");
    process.env.SGX_OFFLINE = "1";
    expect(planAutoEnrich(repo.root, graph)).toEqual({ run: false, reason: "offline" });
    delete process.env.SGX_OFFLINE;
    // The fixture judge stands in for the key; without it there is no judge at all.
    const fixture = join(repo.root, SGX_DIR, "semantic.json");
    const recorded = readFileSync(fixture, "utf8");
    rmSync(fixture);
    expect(planAutoEnrich(repo.root, graph)).toEqual({ run: false, reason: "no-judge" });
    writeFileSync(fixture, recorded);
    const decision = planAutoEnrich(repo.root, graph);
    expect(decision).toEqual({ run: true, pending: countPendingSubjects(graph) });
    expect((decision as { pending: number }).pending).toBeGreaterThan(0);
    // Once judged at the current bodies, there is nothing left to do.
    await enrich(graph, { now: 1_700_000_000_000 });
    expect(planAutoEnrich(repo.root, graph)).toEqual({ run: false, reason: "nothing-pending" });
  } finally {
    restore();
  }
});

test("the lock is one holder, and a dead holder is not a holder", async () => {
  const { repo } = await indexed();
  const lock = join(repo.root, SGX_DIR, "enrich.lock");
  expect(acquireEnrichLock(repo.root)).toBeTrue();
  expect(enrichLockHeld(repo.root)).toBeFalse(); // our own pid, excluded
  writeFileSync(lock, `${process.pid + 1}\n`); // a pid this process is not
  expect(acquireEnrichLock(repo.root)).toBeFalse();
  writeFileSync(lock, "41943040\n"); // beyond any live pid
  expect(enrichLockHeld(repo.root)).toBeFalse();
  expect(existsSync(lock)).toBeFalse(); // the stale lock was removed
  expect(acquireEnrichLock(repo.root)).toBeTrue();
  releaseEnrichLock(repo.root);
  expect(existsSync(lock)).toBeFalse();
});

test("maybeAutoEnrich spawns once, with the pending count, and only when there is work", async () => {
  const restore = noKey();
  try {
    const { repo, graph } = await indexed();
    setEnrichMode(repo.root, "auto");
    const spawned: string[] = [];
    const lines: string[] = [];
    const decision = maybeAutoEnrich(repo.root, graph, { spawn: (root) => spawned.push(root), announce: ({ pending }) => lines.push(`auto-enriching ${pending}`) });
    expect(decision).toEqual({ run: true, pending: (decision as { pending: number }).pending });
    expect(spawned).toEqual([repo.root]);
    expect(lines).toHaveLength(1);
    await enrich(graph, { now: 1_700_000_000_000 });
    spawned.length = 0;
    expect(maybeAutoEnrich(repo.root, graph, { spawn: (root) => spawned.push(root) })).toEqual({ run: false, reason: "nothing-pending" });
    expect(spawned).toEqual([]);
  } finally {
    restore();
  }
});

test("sgx enrich --auto writes and clears the setting, preserving the rest of sgx.json", async () => {
  const { repo } = await indexed();
  await repo.write("sgx.json", JSON.stringify({ include: ["src/**"] }));
  const out: string[] = [];
  expect(await main(["enrich", "--auto", "--root", repo.root], (t) => out.push(t))).toBe(0);
  const cfg = JSON.parse(readFileSync(join(repo.root, "sgx.json"), "utf8"));
  expect(cfg.enrich).toBe("auto");
  expect(cfg.include).toEqual(["src/**"]);
  expect(loadConfig(repo.root).enrich).toBe("auto");
  expect(out[0]).toContain("auto-enrichment on");
  out.length = 0;
  expect(await main(["enrich", "--auto", "off", "--root", repo.root], (t) => out.push(t))).toBe(0);
  expect(JSON.parse(readFileSync(join(repo.root, "sgx.json"), "utf8")).enrich).toBeUndefined();
  expect(loadConfig(repo.root).enrich).toBeUndefined();
  expect(out[0]).toBe("auto-enrichment off");
});
