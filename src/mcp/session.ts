import { openGraph, type Graph } from "../db/graph.ts";
import { indexRepo } from "../index/indexer.ts";
import { ChangeCursor } from "../watch/feed.ts";
import { SessionLedger } from "../watch/ledger.ts";
import { startWatcher, type Watcher } from "../watch/watcher.ts";

/**
 * One MCP server process = one agent session (docs/spec.md §8): the opened graph, a watcher that keeps
 * it current, the session ledger and the `changes` cursor. Nothing opens until `start()`, so
 * `--schema-cost` and `tools/list` never touch the repository.
 */
export class McpSession {
  private started?: Promise<{ graph: Graph; watcher: Watcher; ledger: SessionLedger; cursor: ChangeCursor }>;

  constructor(
    readonly root: string,
    private opts: { watch?: boolean } = {},
  ) {}

  start() {
    this.started ??= (async () => {
      const graph = openGraph(this.root);
      await indexRepo(graph);
      const watcher = startWatcher(graph);
      return { graph, watcher, ledger: new SessionLedger(graph), cursor: new ChangeCursor(graph) };
    })();
    return this.started;
  }

  /** The graph, after the first index and any edit still in the watcher's debounce window. */
  async ready() {
    const s = await this.start();
    if (this.opts.watch !== false) await s.watcher.idle();
    return s;
  }

  async close(): Promise<void> {
    if (!this.started) return;
    const s = await this.started.catch(() => undefined);
    if (!s) return;
    await s.watcher.stop();
    s.graph.close();
  }
}
