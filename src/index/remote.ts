/**
 * Where a graph's index jobs run (docs/v2/responsive-find.md). `sgx mcp` and `sgx ui` register an
 * index worker for their graph; `indexRepo`, `linkCommits` and the main thread's few writes to the
 * index then go to that worker, so the JS thread never sits in a long SQLite transaction. Without
 * one (CLI, hook, tests) everything runs inline.
 */
import type { Graph } from "../db/graph.ts";

export type RemoteOp =
  | { op: "index"; opts: Record<string, unknown> }
  | { op: "link"; lockWaitMs?: number }
  | { op: "run"; sql: string; params: (string | number | null)[] };

export interface Remote {
  run(job: RemoteOp): Promise<unknown>;
}

const remotes = new WeakMap<Graph, Remote>();

export const remoteFor = (graph: Graph): Remote | undefined => remotes.get(graph);

export function setRemote(graph: Graph, remote: Remote | null): void {
  if (remote) remotes.set(graph, remote);
  else remotes.delete(graph);
}

/**
 * One write to the index, in its own transaction: on the worker when the graph has one, else here.
 * A write from the main thread while the worker holds a pass's transaction would block the JS
 * thread for the whole busy timeout, then fail.
 */
export async function graphWrite(graph: Graph, sql: string, params: (string | number | null)[] = []): Promise<void> {
  const remote = remoteFor(graph);
  if (remote) await remote.run({ op: "run", sql, params });
  else graph.tx(() => graph.stmt(sql).run(...params));
}
