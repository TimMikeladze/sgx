import { Database, type SQLQueryBindings, type Statement } from "bun:sqlite";
import { mkdirSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MIGRATIONS, SCHEMA_VERSION } from "./migrations.ts";

export const SGX_DIR = ".sgx";
export const DB_FILE = "graph.db";

/** One opened graph: the database, a prepared-statement cache and helpers. */
export interface Graph {
  readonly root: string;
  readonly dbPath: string;
  readonly db: Database;
  /** Prepared statement cached by SQL text; reused across calls. */
  stmt<R = unknown, P extends SQLQueryBindings[] = any[]>(sql: string): Statement<R, P>;
  /** Run `fn` in one transaction (nested calls join the outer one). */
  tx<T>(fn: () => T): T;
  getMeta(key: string): string | undefined;
  setMeta(key: string, value: string): void;
  /** Current epoch, read from `meta`. */
  epoch(): number;
  close(): void;
}

/** Apply pending migrations in order; idempotent. Returns ids newly applied. */
export function migrate(db: Database): number[] {
  db.run(
    "CREATE TABLE IF NOT EXISTS migrations (id INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_ts INTEGER NOT NULL)",
  );
  const applied: number[] = [];
  // Immediate, and re-read inside: two processes opening a new database must not both apply a migration.
  db.transaction(() => {
    const done = new Set(db.query<{ id: number }, []>("SELECT id FROM migrations").all().map((r) => r.id));
    for (const m of MIGRATIONS) {
      if (done.has(m.id)) continue;
      db.exec(m.sql);
      db.query("INSERT INTO migrations (id, name, applied_ts) VALUES (?, ?, ?)").run(m.id, m.name, Date.now());
      applied.push(m.id);
    }
  }).immediate();
  if (applied.length > 0) {
    db.query("INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', ?)").run(
      String(SCHEMA_VERSION),
    );
  }
  return applied;
}

/** Apply the connection pragmas the spec requires. */
export function applyPragmas(db: Database): void {
  db.run("PRAGMA busy_timeout = 5000");
  // Switching a new database to WAL needs an exclusive lock and SQLite answers SQLITE_BUSY at once,
  // without the busy handler, when another process is opening it at the same time. Retry instead.
  for (let waited = 0; ; waited += 20) {
    try {
      if (db.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get()?.journal_mode !== "wal") db.run("PRAGMA journal_mode = WAL");
      break;
    } catch (e) {
      if ((e as { code?: string }).code !== "SQLITE_BUSY" || waited >= 5000) throw e;
      Bun.sleepSync(20);
    }
  }
  db.run("PRAGMA foreign_keys = ON");
  db.run("PRAGMA synchronous = NORMAL");
}

/** Wrap an open database (pragmas set, migrated) in a Graph handle. */
export function wrapGraph(db: Database, root: string, dbPath: string): Graph {
  const cache = new Map<string, Statement<any, any>>();
  let depth = 0;
  const graph: Graph = {
    root,
    dbPath,
    db,
    stmt(sql) {
      let s = cache.get(sql);
      if (!s) {
        s = db.query(sql);
        cache.set(sql, s);
      }
      return s as Statement<any, any>;
    },
    tx(fn) {
      if (depth > 0) return fn();
      depth++;
      try {
        // Immediate: a deferred transaction that reads, then writes after another process
        // committed fails with SQLITE_BUSY at once, without waiting on busy_timeout.
        return db.transaction(fn).immediate();
      } finally {
        depth--;
      }
    },
    getMeta(key) {
      return graph.stmt<{ value: string }, [string]>("SELECT value FROM meta WHERE key = ?").get(key)?.value;
    },
    setMeta(key, value) {
      graph.stmt("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(key, value);
    },
    epoch() {
      return Number(graph.getMeta("epoch") ?? "0");
    },
    close() {
      cache.clear();
      db.close();
    },
  };
  return graph;
}

/**
 * Open (creating if needed) the graph for a repository root:
 * `<root>/.sgx/graph.db`. `.sgx/` gets its own `.gitignore` containing `*`.
 */
export function openGraph(root: string): Graph {
  const dir = join(root, SGX_DIR);
  mkdirSync(dir, { recursive: true });
  const ignore = join(dir, ".gitignore");
  if (!existsSync(ignore)) writeFileSync(ignore, "*\n");
  const dbPath = join(dir, DB_FILE);
  const db = new Database(dbPath, { create: true, strict: true });
  applyPragmas(db);
  migrate(db);
  return wrapGraph(db, root, dbPath);
}
