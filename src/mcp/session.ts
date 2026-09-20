import { realpathSync } from "node:fs";
import pkg from "../../package.json" with { type: "json" };
import { CheckedSources, fileIdentity, LookupStale } from "../lookup/snapshot.ts";
import type { Snapshot } from "../lookup/protocol.ts";
import type { Sources } from "../render/symbols.ts";
import { openGraph, type Graph } from "../db/graph.ts";
import { indexRepo } from "../index/indexer.ts";
import { ChangeCursor } from "../watch/feed.ts";
import { SessionLedger } from "../watch/ledger.ts";
import { startWatcher, type Watcher } from "../watch/watcher.ts";
import { UsageRecorder } from "../telemetry/record.ts";

/**
 * One MCP server process = one agent session (docs/spec.md §8): the opened graph, a watcher that keeps
 * it current, the session ledger and the `changes` cursor. Nothing opens until `start()`, so
 * `--schema-cost` and `tools/list` never touch the repository.
 */
export class McpSession {
  private started?: Promise<{ graph: Graph; watcher: Watcher; ledger: SessionLedger; cursor: ChangeCursor }>;

  private sessionId = crypto.randomUUID();
  /** Stable for the life of the process, unlike `sessionId`, which a stale lookup resets. */
  readonly id = crypto.randomUUID();
  /** Records every tool call this session makes (docs/telemetry.md). */
  readonly usage = new UsageRecorder(this.id, "mcp");
  /** The opened graph, once `start()` has resolved: telemetry writes through it and never waits on it. */
  private live?: Graph;
  private identity = "";
  private lookups: Promise<unknown> = Promise.resolve();
  private closed = false;
  readonly root: string;

  constructor(
    root: string,
    private opts: { watch?: boolean } = {},
  ) { this.root = realpathSync(root); }

  start() {
    if (this.closed) throw new Error("lookup-session-closed");
    this.started ??= (async () => {
      const graph = openGraph(this.root);
      await indexRepo(graph);
      this.identity = fileIdentity(graph.dbPath);
      const watcher = startWatcher(graph);
      this.live = graph;
      return { graph, watcher, ledger: new SessionLedger(graph), cursor: new ChangeCursor(graph) };
    })();
    return this.started;
  }

  /** The graph if it is already open, without waiting for indexing. */
  graphIfOpen(): Graph | undefined {
    return this.closed ? undefined : this.live;
  }

  /** The graph, after the first index and any edit still in the watcher's debounce window. */
  async ready() {
    const s = await this.start();
    if (this.opts.watch !== false) await s.watcher.idle();
    return s;
  }

  /** A serialized refresh followed by synchronous reads under one database transaction. */
  withLookupSnapshot<T>(fn: (graph: Graph, snapshot: Snapshot, sources: Sources) => T): Promise<T> {
    const run = async () => {
      let s = await this.start();
      await s.watcher.stop();
      if (fileIdentity(s.graph.dbPath) !== this.identity) {
        s.graph.close();
        this.live = undefined;
        this.started = undefined;
        this.sessionId = crypto.randomUUID();
        s = await this.start();
        await s.watcher.stop();
      }
      try {
        await indexRepo(s.graph, { verifyHashes: true });
        const snapshot: Snapshot = { root: this.root, epoch: s.graph.epoch(),
          generation: `${this.sessionId}:${s.graph.getMeta("lookup_incarnation")}`,
          sgx_version: pkg.version };
        const result = s.graph.tx(() => fn(s.graph, snapshot, new CheckedSources(s.graph)));
        if (result instanceof Promise) throw new Error("lookup-snapshot-callback-must-be-synchronous");
        if (fileIdentity(s.graph.dbPath) !== this.identity ||
            `${this.sessionId}:${s.graph.getMeta("lookup_incarnation")}` !== snapshot.generation ||
            s.graph.epoch() !== snapshot.epoch) throw new LookupStale();
        return result;
      } finally {
        if (!this.closed) s.watcher = startWatcher(s.graph);
      }
    };
    const result = this.lookups.then(run);
    this.lookups = result.catch(() => {});
    return result;
  }

  async close(): Promise<void> {
    await this.lookups;
    this.closed = true;
    if (!this.started) return;
    const s = await this.started.catch(() => undefined);
    if (!s) return;
    await s.watcher.stop();
    this.live = undefined;
    s.graph.close();
  }
}
