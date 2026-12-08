/**
 * One index refresh at a time per repository. Two refreshes that start together both see the same
 * stale rows and then race to insert them, so the second waits for the first and then refreshes
 * incrementally, which by then costs a stat pass. Across processes the lock is `.sgx/index.lock`
 * holding the owner's pid; a lock whose pid is gone is stale and taken over.
 */
import { mkdirSync, openSync, readFileSync, unlinkSync, writeSync, closeSync } from "node:fs";
import { dirname, join } from "node:path";

export class IndexBusyError extends Error {
  readonly code = "SGX_INDEX_BUSY";
  constructor(root: string, waited: number) {
    super(`another process has been indexing ${root} for over ${Math.round(waited / 1000)}s`);
  }
}

const inProcess = new Map<string, Promise<unknown>>();

const lockPath = (root: string): string => join(root, ".sgx", "index.lock");

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM: the process exists but belongs to someone else.
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

function tryAcquire(path: string): boolean {
  try {
    const fd = openSync(path, "wx");
    writeSync(fd, String(process.pid));
    closeSync(fd);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
  }
  let owner = NaN;
  try {
    owner = Number(readFileSync(path, "utf8").trim());
  } catch {
    // released between our open and read; try again on the next poll
    return false;
  }
  // An empty file is a lock being written right now, not a stale one.
  if (Number.isInteger(owner) && owner > 0 && owner !== process.pid && !alive(owner)) {
    try {
      unlinkSync(path);
    } catch {
      // another waiter took it over first
    }
  }
  return false;
}

function release(path: string): void {
  try {
    if (readFileSync(path, "utf8").trim() === String(process.pid)) unlinkSync(path);
  } catch {
    // already gone
  }
}

/**
 * Remove the index lock file when it names this process but no thread here holds it: a worker that
 * died or was terminated mid-job. Other processes treat a lock under a live pid as held, so it would
 * otherwise outlive the worker until this process exits.
 */
export function releaseOwnIndexLock(root: string): void {
  const path = lockPath(root);
  if (inProcess.has(path)) return;
  release(path);
}

/**
 * Run `fn` holding the repository's index lock. Waits up to `waitMs` for another holder (0 means
 * don't wait), then throws IndexBusyError so the caller can answer from the index as it is.
 */
export function withIndexLock<T>(root: string, fn: () => Promise<T>, waitMs = 120_000): Promise<T> {
  return withFileLock(lockPath(root), fn, waitMs, (waited) => new IndexBusyError(root, waited));
}

/** The same lock on any file: the pid in `path`, one holder across processes and in this one. */
export async function withFileLock<T>(path: string, fn: () => Promise<T>, waitMs: number, busy: (waitedMs: number) => Error): Promise<T> {
  const prev = inProcess.get(path) ?? Promise.resolve();
  let done!: () => void;
  const mine = new Promise<void>((r) => (done = r));
  const chain = prev.then(() => mine);
  inProcess.set(path, chain);
  try {
    await prev;
    mkdirSync(dirname(path), { recursive: true });
    const start = Date.now();
    let delay = 10;
    while (!tryAcquire(path)) {
      const waited = Date.now() - start;
      if (waited >= waitMs) throw busy(waited);
      await Bun.sleep(Math.min(delay, Math.max(1, waitMs - waited)));
      delay = Math.min(delay * 2, 200);
    }
    try {
      return await fn();
    } finally {
      release(path);
    }
  } finally {
    done();
    if (inProcess.get(path) === chain) inProcess.delete(path);
  }
}
