import { availableParallelism } from "node:os";
import { parseFile } from "./parse.ts";
import type { WorkerRequest, WorkerResponse } from "./worker.ts";
import type { ParseRequest, ParseResult } from "./types.ts";

/** Batches smaller than this parse inline: worker start-up costs more than it saves. */
export const INLINE_BELOW = 64;
const BATCH = 16;

/**
 * Where the worker module lives. From source it sits next to this file. In the compiled binary
 * Bun embeds it under the entrypoints' common directory (src/), so scripts/build.ts, which lists
 * src/cli.ts and src/parse/worker.ts, puts it at /$bunfs/root/parse/worker.js.
 */
export function workerLocation(): string | URL {
  return import.meta.url.includes("/$bunfs/") ? "/$bunfs/root/parse/worker.js" : new URL("./worker.ts", import.meta.url);
}

export const defaultWorkerCount = (): number => Math.max(1, Math.min(4, availableParallelism() - 1));

interface Job {
  requests: ParseRequest[];
  resolve(results: ParseResult[]): void;
}

/** A pool of Bun Workers running src/parse/worker.ts. Results keep request order. */
export class ParsePool {
  private readonly workers: Worker[] = [];
  private readonly queue: Job[] = [];
  private readonly idle: Worker[] = [];
  private readonly running = new Map<Worker, { id: number; job: Job }>();
  private nextId = 1;
  private closed = false;
  /** Set while the queue is being parsed inline because no worker is left. */
  private draining = false;
  /** Workers that crashed; their batches were parsed inline instead. */
  failures = 0;

  /** `location` is the worker module; tests pass one that crashes. */
  constructor(readonly size = defaultWorkerCount(), location: string | URL = workerLocation()) {
    for (let i = 0; i < size; i++) {
      const w = new Worker(location);
      w.onmessage = (e: MessageEvent<WorkerResponse>) => this.done(w, e.data);
      w.onerror = (e) => {
        if (process.env.SGX_DEBUG) console.error("worker error:", (e as ErrorEvent).message);
        e.preventDefault?.();
        void this.failed(w);
      };
      this.workers.push(w);
      this.idle.push(w);
    }
  }

  /** Parse every request; never rejects. */
  async parse(requests: ParseRequest[]): Promise<ParseResult[]> {
    const batches: ParseRequest[][] = [];
    for (let i = 0; i < requests.length; i += BATCH) batches.push(requests.slice(i, i + BATCH));
    const parts = await Promise.all(batches.map((batch) => new Promise<ParseResult[]>((resolve) => {
      this.queue.push({ requests: batch, resolve });
      this.pump();
    })));
    return parts.flat();
  }

  private pump(): void {
    if (!this.closed && this.workers.length === 0) {
      void this.drainInline();
      return;
    }
    while (!this.closed && this.queue.length > 0 && this.idle.length > 0) {
      const w = this.idle.pop()!;
      const job = this.queue.shift()!;
      const id = this.nextId++;
      this.running.set(w, { id, job });
      w.postMessage({ id, requests: job.requests } satisfies WorkerRequest);
    }
  }

  private done(w: Worker, res: WorkerResponse): void {
    const r = this.running.get(w);
    if (!r || r.id !== res.id) return;
    this.running.delete(w);
    this.idle.push(w);
    r.job.resolve(res.results);
    this.pump();
  }

  /**
   * A crashed worker is dropped and its batch re-parsed inline. A worker can also die while idle,
   * such as when its module fails to load (a checkout without node_modules: the main thread falls
   * back to Bun's auto-install, workers don't), so it leaves the idle list too or pump() would post
   * batches to it that never come back. Once no worker is left, the queue is parsed inline.
   */
  private async failed(w: Worker): Promise<void> {
    if (!this.workers.includes(w)) return;
    this.failures++;
    this.workers.splice(this.workers.indexOf(w), 1);
    const at = this.idle.indexOf(w);
    if (at >= 0) this.idle.splice(at, 1);
    const r = this.running.get(w);
    this.running.delete(w);
    w.terminate();
    if (r) r.job.resolve(await inline(r.job.requests));
    this.pump();
  }

  private async drainInline(): Promise<void> {
    if (this.draining) return;
    this.draining = true;
    try {
      while (this.queue.length > 0) {
        const job = this.queue.shift()!;
        job.resolve(await inline(job.requests));
      }
    } finally {
      this.draining = false;
    }
  }

  close(): void {
    this.closed = true;
    for (const w of this.workers) w.terminate();
  }
}

export interface ParseFilesOptions {
  /** Use the pool even for small batches. */
  forcePool?: boolean;
  workers?: number;
  /** Reuse an existing pool (the caller closes it). */
  pool?: ParsePool;
}

/** One at a time: each thread has one parser per language. */
async function inline(requests: ParseRequest[]): Promise<ParseResult[]> {
  const out: ParseResult[] = [];
  for (const r of requests) out.push(await parseFile(r));
  return out;
}

/** Parse many files: inline under 64, else across a worker pool. Results keep request order. */
export async function parseFiles(requests: ParseRequest[], opts: ParseFilesOptions = {}): Promise<ParseResult[]> {
  if (!opts.pool && !opts.forcePool && requests.length < INLINE_BELOW) return inline(requests);
  const pool = opts.pool ?? new ParsePool(opts.workers ?? defaultWorkerCount());
  try {
    return await pool.parse(requests);
  } finally {
    if (!opts.pool) pool.close();
  }
}
