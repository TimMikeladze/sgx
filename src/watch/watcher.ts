import { existsSync, statSync, watch } from "node:fs";
import { join } from "node:path";
import type { Graph } from "../db/graph.ts";
import { loadConfig } from "../index/config.ts";
import { listFiles } from "../index/files.ts";
import { indexRepo, type IndexResult } from "../index/indexer.ts";
import type { ParsePool } from "../parse/pool.ts";
import { ChangeFeed, changesSince } from "./feed.ts";

const SKIP_SEGMENTS = new Set(["node_modules", ".git", "dist", "build", ".cairn", "vendor", "target"]);
/** Files whose change alters the file set itself: the next batch is a full pass. */
const RESCAN_FILES = new Set([".gitignore", "cairn.json"]);

export interface WatchOptions {
  /** Quiet time before a batch is indexed. Default 30 ms (docs/spec.md §7). */
  debounceMs?: number;
  pool?: ParsePool;
  /** Called after every batch that committed an epoch. */
  onIndexed?: (result: IndexResult) => void;
  /** Called when a batch fails; default logs to stderr. */
  onError?: (err: unknown) => void;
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

  const onError = opts.onError ?? ((err: unknown) => console.error("cairn watch:", err));

  const schedule = () => {
    if (stopped) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      if (!running) running = flush().finally(() => (running = undefined));
    }, debounce);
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
        if (!result.changed) continue;
        opts.onIndexed?.(result);
        feed.publish({ epoch: result.epoch, changed: result.added + result.updated + result.removed, changes: changesSince(graph, result.epoch - 1) });
      } catch (err) {
        onError(err);
        // Keep the edits for a retry instead of dropping them until the file changes again; give up after 3 in a row.
        if (++failures < 3) {
          for (const p of paths) pending.add(p);
          if (full) rescan = true;
          schedule();
        } else failures = 0;
        return;
      }
      failures = 0;
    }
  };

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
        if (running) await running;
        else if (timer || pending.size > 0 || rescan) await new Promise((r) => setTimeout(r, debounce + 5));
        else return;
      }
    },
    async stop() {
      stopped = true;
      clearTimeout(timer);
      fsw.close();
      await running;
    },
  };
}
