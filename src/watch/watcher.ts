import { existsSync, statSync, watch } from "node:fs";
import { join } from "node:path";
import type { Graph } from "../db/graph.ts";
import { loadConfig } from "../index/config.ts";
import { listFiles } from "../index/files.ts";
import { indexRepo, type IndexResult } from "../index/indexer.ts";
import { gitHeadFast } from "../git/git.ts";
import type { ParsePool } from "../parse/pool.ts";
import { syncAll, type SyncResult } from "../sources/sync.ts";
import { ChangeFeed, changeBatch } from "./feed.ts";

const SKIP_SEGMENTS = new Set(["node_modules", ".git", "dist", "build", ".sgx", "vendor", "target"]);
/** Files whose change alters the file set itself: the next batch is a full pass. */
const RESCAN_FILES = new Set([".gitignore", "sgx.json"]);

/**
 * How often HEAD is read. `.git` is skipped by the file watch, and a partial index never mines
 * history, so without this a commit made while watching never reaches the graph.
 */
export const HEAD_POLL_MS = 2000;
/** How often `syncSources` looks for a source past its TTL. Nothing is fetched until one is. */
export const DEFAULT_SYNC_EVERY_MS = 15 * 60 * 1000;
/** One tick may spend this long fetching; what it does not reach waits for the next one. */
export const SYNC_DEADLINE_MS = 60 * 1000;

export interface WatchOptions {
  /** Quiet time before a batch is indexed. Default 30 ms (docs/spec.md §7). */
  debounceMs?: number;
  pool?: ParsePool;
  /** Called after every batch that committed an epoch. */
  onIndexed?: (result: IndexResult) => void;
  /** Called when a batch fails; default logs to stderr. */
  onError?: (err: unknown) => void;
  /**
   * Refresh sources that are past their TTL, on a timer (docs/remote-sources.md). Off by default:
   * the watcher is a filesystem watcher, and reaching the network is a thing you ask for.
   */
  syncSources?: boolean;
  /** How often to look for a due source. Default `DEFAULT_SYNC_EVERY_MS`. */
  syncEveryMs?: number;
  /** Called after a tick that fetched or failed; a tick with nothing due is silent. */
  onSourceSync?: (results: SyncResult[]) => void;
  /** How often HEAD is read for new commits. Default `HEAD_POLL_MS`. */
  headPollMs?: number;
}

export interface Watcher {
  feed: ChangeFeed;
  /** Resolves once nothing is pending or running. */
  idle(): Promise<void>;
  stop(): Promise<void>;
}

/**
 * `fs.watch(root, { recursive: true })` filtered by the file-set rules, debounced, batched into one
 * incremental index pass (one transaction, one epoch). Each committed epoch is published on `feed`.
 * Re-indexing is idempotent (hash check), so two watchers on one repo never double-apply.
 */
export function startWatcher(graph: Graph, opts: WatchOptions = {}): Watcher {
  const root = graph.root;
  const debounce = opts.debounceMs ?? 30;
  const feed = new ChangeFeed();
  const pending = new Set<string>();
  let rescan = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running: Promise<void> | undefined;
  let stopped = false;
  let failures = 0;
  let known = new Set<string>();
  /** Paths seen on disk that the file-set rules exclude: not re-listed on every event. */
  const excluded = new Set<string>();
  const listNow = async () => {
    known = new Set(await listFiles(root, loadConfig(root)));
    excluded.clear();
  };
  const primed = listNow().catch(() => {});

  const onError = opts.onError ?? ((err: unknown) => console.error("sgx watch:", err));

  const schedule = () => {
    if (stopped) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      if (!running) running = flush().finally(() => (running = undefined));
    }, failures ? Math.min(1000, debounce * 2 ** Math.min(failures, 6)) : debounce);
  };

  const childStmt = graph.stmt<{ n: number }, [string, string]>("SELECT count(*) AS n FROM files WHERE path >= ? AND path < ?");
  const hasIndexedChildren = (dir: string) => (childStmt.get(`${dir}/`, `${dir}0`)?.n ?? 0) > 0; // '0' follows '/'

  const accept = async (paths: string[]): Promise<string[]> => {
    await primed;
    const onDisk = (p: string) => existsSync(join(root, p));
    if (paths.some((p) => !known.has(p) && !excluded.has(p) && onDisk(p))) await listNow();
    const out: string[] = [];
    for (const p of paths) {
      if (known.has(p)) out.push(p);
      else if (!onDisk(p)) {
        // Deleted: the indexer drops it if it was indexed. A deleted or moved directory has no
        // per-file events on every platform, so a path with indexed children needs a full pass.
        out.push(p);
        if (hasIndexedChildren(p)) rescan = true;
      }
      else excluded.add(p);
    }
    return out;
  };

  const flush = async (): Promise<void> => {
    while ((pending.size > 0 || rescan) && !stopped) {
      const paths = [...pending];
      pending.clear();
      const full = rescan;
      rescan = false;
      try {
        let files: string[] | undefined;
        if (full) await listNow();
        else {
          files = await accept(paths);
          if (files.length === 0) continue;
        }
        const result = await indexRepo(graph, { ...(files ? { files } : {}), ...(opts.pool ? { pool: opts.pool } : {}) });
        failures = 0;
        if (!result.changed) continue;
        opts.onIndexed?.(result);
        const batch = changeBatch(graph, result.epoch - 1);
        feed.publish({ epoch: result.epoch, changed: result.added + result.updated + result.removed, changes: batch.rows, omitted: batch.omitted });
      } catch (err) {
        onError(err);
        // Retry with capped backoff until recovery or stop; never silently discard an edit.
        failures++;
        for (const p of paths) pending.add(p);
        if (full) rescan = true;
        schedule();
        return;
      }
      failures = 0;
    }
  };

  // ---- sources: a timer, and only when asked ----------------------------------------------------
  let syncTimer: ReturnType<typeof setInterval> | undefined;
  let syncing: Promise<void> | undefined;
  if (opts.syncSources) {
    const every = opts.syncEveryMs ?? DEFAULT_SYNC_EVERY_MS;
    const tick = async () => {
      if (stopped || syncing) return;
      syncing = (async () => {
        try {
          const results = await syncAll(graph, { stale: true, deadlineMs: SYNC_DEADLINE_MS });
          // A tick with nothing due says nothing: the point is to be unnoticeable until it matters.
          if (results.some((r) => r.status !== "unchanged")) opts.onSourceSync?.(results);
        } catch (err) {
          onError(err);
        } finally {
          syncing = undefined;
        }
      })();
      await syncing;
    };
    syncTimer = setInterval(tick, every);
    // Node keeps the process alive for a timer; a watcher that is otherwise idle should not be
    // held open by this one, so it is unrefed and rides along with the watch itself.
    syncTimer.unref?.();
    void tick();
  }

  // Two file reads per tick; a moved HEAD makes the next batch a full pass, which re-mines history.
  let lastHead = graph.getMeta("git_head") ?? "";
  const headTimer = existsSync(join(root, ".git"))
    ? setInterval(() => {
        if (stopped || running) return;
        void gitHeadFast(root).then((head) => {
          if (!head || head === lastHead) return;
          lastHead = head;
          if (head === graph.getMeta("git_head")) return;
          rescan = true;
          schedule();
        });
      }, opts.headPollMs ?? HEAD_POLL_MS)
    : undefined;
  headTimer?.unref?.();

  const fsw = watch(root, { recursive: true }, (_event, name) => {
    if (!name || stopped) return;
    const rel = String(name).replaceAll("\\", "/");
    if (rel.split("/").some((s) => SKIP_SEGMENTS.has(s))) return;
    if (RESCAN_FILES.has(rel)) rescan = true;
    else {
      let isDir = false;
      try {
        isDir = statSync(join(root, rel)).isDirectory();
      } catch {}
      // A new or moved directory may bring many files at once: one full pass finds them.
      if (isDir) rescan = true;
      else pending.add(rel);
    }
    schedule();
  });
  fsw.on("error", onError);

  return {
    feed,
    async idle() {
      for (;;) {
        if (stopped) return void (await running);
        if (syncing) await syncing;
        if (running) await running;
        else if (timer || pending.size > 0 || rescan) await new Promise((r) => setTimeout(r, debounce + 5));
        else return;
      }
    },
    async stop() {
      stopped = true;
      clearTimeout(timer);
      if (syncTimer) clearInterval(syncTimer);
      if (headTimer) clearInterval(headTimer);
      fsw.close();
      await running;
      await syncing;
    },
  };
}
