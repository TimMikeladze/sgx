/**
 * The index worker (docs/v2/responsive-find.md): its own connection to the index, running the jobs
 * src/index/worker-host.ts posts, one at a time, in order.
 */
import { openGraph, type Graph } from "../db/graph.ts";
import { linkCommits } from "../v2/commit-links.ts";
import { indexRepo } from "./indexer.ts";
import type { RemoteOp } from "./remote.ts";

declare const self: Worker;

export type WorkerJob = { id: number } & (RemoteOp | { op: "open"; root: string } | { op: "close" });
export type WorkerReply = { id: number; ok: true; value: unknown } | { id: number; ok: false; error: { message: string; code?: string } };

let graph: Graph | null = null;
let chain: Promise<void> = Promise.resolve();

async function handle(job: WorkerJob): Promise<unknown> {
  if (job.op === "open") {
    graph = openGraph(job.root);
    return true;
  }
  if (job.op === "close") {
    graph?.close();
    graph = null;
    return true;
  }
  if (!graph) throw new Error("index worker: no graph open");
  const g = graph;
  switch (job.op) {
    case "index":
      return indexRepo(g, job.opts);
    case "link":
      return linkCommits(g, job.lockWaitMs);
    case "run":
      return g.tx(() => g.stmt(job.sql).run(...job.params).changes);
  }
}

self.onmessage = (e: MessageEvent<WorkerJob>) => {
  const job = e.data;
  chain = chain.then(async () => {
    try {
      self.postMessage({ id: job.id, ok: true, value: await handle(job) } satisfies WorkerReply);
    } catch (err) {
      const { message, code } = err as { message?: string; code?: string };
      self.postMessage({ id: job.id, ok: false, error: { message: message ?? String(err), ...(code ? { code } : {}) } } satisfies WorkerReply);
    }
  });
};
