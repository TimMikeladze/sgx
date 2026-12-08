/**
 * Starts the index worker for a graph and routes its jobs there (docs/v2/responsive-find.md).
 */
import type { Graph } from "../db/graph.ts";
import { linkCommits } from "../v2/commit-links.ts";
import { indexRepo } from "./indexer.ts";
import { releaseOwnIndexLock } from "./lock.ts";
import { graphWrite, setRemote, type RemoteOp } from "./remote.ts";
import type { WorkerJob, WorkerReply } from "./worker.ts";

/**
 * Where the worker module lives. In the compiled binary Bun embeds it under the entrypoints' common
 * directory (src/), so scripts/build.ts, which lists src/index/worker.ts, puts it at
 * /$bunfs/root/index/worker.js.
 */
export function indexWorkerLocation(): string | URL {
  return import.meta.url.includes("/$bunfs/") ? "/$bunfs/root/index/worker.js" : new URL("./worker.ts", import.meta.url);
}

export interface IndexWorker {
  /** False once the worker failed; jobs then run inline. */
  readonly alive: boolean;
  /** Close the worker's connection, waiting at most `waitMs` for a running job, then terminate it. */
  stop(waitMs?: number): Promise<void>;
}

interface Pending {
  job: RemoteOp | { op: "open"; root: string } | { op: "close" };
  resolve(value: unknown): void;
  reject(err: unknown): void;
}

const rebuild = (e: { message: string; code?: string }): Error => Object.assign(new Error(e.message), e.code ? { code: e.code } : {});

/** Run a job here, the way it ran before workers. */
function inline(graph: Graph, job: RemoteOp): Promise<unknown> {
  if (job.op === "index") return indexRepo(graph, job.opts);
  if (job.op === "link") return linkCommits(graph, job.lockWaitMs);
  return graphWrite(graph, job.sql, job.params);
}

/**
 * Start a worker for `graph` and register it, so `indexRepo(graph)`, `linkCommits(graph)` and
 * `graphWrite(graph)` run there. A worker that fails to load or dies is dropped: its unfinished
 * jobs and every later one run inline, and the index lock it held under this pid is released.
 */
export function startIndexWorker(graph: Graph, location: string | URL = indexWorkerLocation()): IndexWorker {
  const pending = new Map<number, Pending>();
  let nextId = 1;
  let alive = true;
  const w = new Worker(location);
  // Bun's Worker has unref(); a server's stdin, not this worker, decides when the process ends.
  (w as unknown as { unref(): void }).unref();

  const fail = () => {
    if (!alive) return;
    alive = false;
    setRemote(graph, null);
    w.terminate();
    releaseOwnIndexLock(graph.root);
    const left = [...pending.values()];
    pending.clear();
    for (const p of left) {
      const job = p.job;
      if (job.op === "open" || job.op === "close") p.resolve(false);
      else inline(graph, job).then(p.resolve, p.reject);
    }
  };
  w.onmessage = (e: MessageEvent<WorkerReply>) => {
    const p = pending.get(e.data.id);
    if (!p) return;
    pending.delete(e.data.id);
    if (e.data.ok) p.resolve(e.data.value);
    else p.reject(rebuild(e.data.error));
  };
  w.onerror = (e) => {
    if (process.env.SGX_DEBUG) console.error("sgx index worker:", (e as ErrorEvent).message);
    e.preventDefault?.();
    fail();
  };
  w.addEventListener("close", fail);

  const post = (job: RemoteOp | { op: "open"; root: string } | { op: "close" }): Promise<unknown> =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { job, resolve, reject });
      w.postMessage({ id, ...job } as WorkerJob);
    });

  void post({ op: "open", root: graph.root });
  setRemote(graph, { run: (job) => (alive ? post(job) : inline(graph, job)) });

  return {
    get alive() {
      return alive;
    },
    async stop(waitMs = 2000) {
      if (!alive) return;
      setRemote(graph, null);
      await Promise.race([post({ op: "close" }), new Promise((r) => setTimeout(r, waitMs))]);
      alive = false;
      w.removeEventListener("close", fail);
      w.terminate();
      // A job cut off by terminate leaves its lock file under this pid.
      releaseOwnIndexLock(graph.root);
      for (const p of pending.values()) p.resolve(false);
      pending.clear();
    },
  };
}
