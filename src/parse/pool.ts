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
  /** Workers that crashed; their batches were parsed inline instead. */
  failures = 0;

  constructor(readonly size = defaultWorkerCount()) {
    for (let i = 0; i < size; i++) {
      const w = new Worker(workerLocation());
      w.onmessage = (e: MessageEvent<WorkerResponse>) => this.done(w, e.data);
      w.onerror = (e) => {
        if (process.env.CAIRN_DEBUG) console.error("worker error:", (e as ErrorEvent).message);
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

  /** A crashed worker's batch is re-parsed inline; the worker is dropped. */
  private async failed(w: Worker): Promise<void> {
    this.failures++;
    const r = this.running.get(w);
    this.running.delete(w);
    w.terminate();
    if (r) r.job.resolve(await Promise.all(r.job.requests.map(parseFile)));
    if (this.workers.every((x) => x === w || this.closed)) {
      // Nothing left to run the queue: drain it inline.
      for (const job of this.queue.splice(0)) job.resolve(await Promise.all(job.requests.map(parseFile)));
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

/** Parse many files: inline under 64, else across a worker pool. Results keep request order. */
export async function parseFiles(requests: ParseRequest[], opts: ParseFilesOptions = {}): Promise<ParseResult[]> {
  if (!opts.pool && !opts.forcePool && requests.length < INLINE_BELOW) {
    const out: ParseResult[] = [];
    for (const r of requests) out.push(await parseFile(r));
    return out;
  }
  const pool = opts.pool ?? new ParsePool(opts.workers ?? defaultWorkerCount());
  try {
    return await pool.parse(requests);
  } finally {
    if (!opts.pool) pool.close();
  }
}
