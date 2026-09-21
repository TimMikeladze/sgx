/**
 * Auto-enrichment (docs/superpowers/plans/2026-09-21-auto-enrich.md): when sgx.json says
 * `"enrich": "auto"`, an index pass or a settled watch spawns the ordinary enrichment pass in a
 * detached child, so concepts exist without anyone remembering `sgx enrich`. Off by default — a
 * first pass on a big repository is millions of input tokens, so it must be asked for.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Graph } from "../db/graph.ts";
import { SGX_DIR } from "../db/graph.ts";
import { loadConfig } from "../index/config.ts";
import { countPendingSubjects, hasApiKey, isOffline } from "./enrich.ts";
import { fixtureJudge } from "./fixture.ts";

export type AutoEnrichDecision =
  | { run: false; reason: "off" | "offline" | "no-judge" | "nothing-pending" | "already-running" }
  | { run: true; pending: number };

const LOCK_FILE = "enrich.lock";
export const LOG_FILE = join(SGX_DIR, "enrich.log");
/** Quiet time after a committed epoch before watch enriches, so a burst of edits is one pass. */
export const ENRICH_DEBOUNCE_MS = 10_000;

const lockPath = (root: string): string => join(root, SGX_DIR, LOCK_FILE);

const pidAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as { code?: string }).code === "EPERM";
  }
};

/** True if a live pid holds the lock. A lock from a dead process is stale and removed. */
export function enrichLockHeld(root: string): boolean {
  try {
    const pid = Number(readFileSync(lockPath(root), "utf8").trim());
    if (Number.isInteger(pid) && pid > 0 && pid !== process.pid && pidAlive(pid)) return true;
    unlinkSync(lockPath(root));
    return false;
  } catch (err) {
    return (err as { code?: string }).code !== "ENOENT";
  }
}

/** Take the lock for this process; false when someone else holds it. Callers release on exit. */
export function acquireEnrichLock(root: string): boolean {
  if (enrichLockHeld(root)) return false;
  try {
    const fd = openSync(lockPath(root), "wx");
    writeFileSync(fd, `${process.pid}\n`);
    closeSync(fd);
    return true;
  } catch {
    return false;
  }
}

export const releaseEnrichLock = (root: string): void => {
  try {
    unlinkSync(lockPath(root));
  } catch {
    // Already gone: the pass is over either way.
  }
};

/** The whole policy, as a pure decision: every "why not" is named so tests and callers agree. */
export function planAutoEnrich(root: string, graph: Graph, opts: { force?: boolean } = {}): AutoEnrichDecision {
  if (!opts.force && loadConfig(root).enrich !== "auto") return { run: false, reason: "off" };
  if (isOffline()) return { run: false, reason: "offline" };
  if (!hasApiKey() && !fixtureJudge(root)) return { run: false, reason: "no-judge" };
  const pending = countPendingSubjects(graph);
  if (pending === 0) return { run: false, reason: "nothing-pending" };
  if (enrichLockHeld(root)) return { run: false, reason: "already-running" };
  return { run: true, pending };
}

/**
 * The `sgx` command that started this process: the bun binary plus the script under `bun
 * src/cli.ts`, or just the executable when running from a compiled bundle.
 */
const selfCommand = (): string[] => (process.argv[1]?.endsWith(".ts") ? [process.execPath, process.argv[1]!] : [process.execPath]);

/** Spawn `sgx enrich --auto-run` detached, appending its output to `.sgx/enrich.log`. */
export function spawnAutoEnrich(root: string): void {
  const log = openSync(join(root, LOG_FILE), "a");
  const [bin, ...prefix] = selfCommand();
  try {
    const child: ChildProcess = spawn(bin as string, [...prefix, "enrich", "--auto-run", "--root", root], {
      cwd: root,
      detached: true,
      stdio: ["ignore", log, log],
    });
    child.unref();
  } finally {
    closeSync(log);
  }
}

/**
 * Plan, spawn, and say one line. Returns the decision so callers can stay silent on the
 * uninteresting reasons and tests can assert without spawning anything.
 */
export function maybeAutoEnrich(
  root: string,
  graph: Graph,
  opts: { force?: boolean; announce?: (info: { pending: number; log: string }) => void; spawn?: (root: string) => void } = {},
): AutoEnrichDecision {
  const decision = planAutoEnrich(root, graph, opts);
  if (!decision.run) return decision;
  (opts.spawn ?? spawnAutoEnrich)(root);
  opts.announce?.({ pending: decision.pending, log: LOG_FILE });
  return decision;
}
