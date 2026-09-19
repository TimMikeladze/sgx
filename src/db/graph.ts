import { Database, type SQLQueryBindings, type Statement } from "bun:sqlite";
import { mkdirSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MIGRATIONS, SCHEMA_VERSION } from "./migrations.ts";

export const CAIRN_DIR = ".cairn";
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
  const done = new Set(
    db.query<{ id: number }, []>("SELECT id FROM migrations").all().map((r) => r.id),
  );
  const applied: number[] = [];
  for (const m of MIGRATIONS) {
    if (done.has(m.id)) continue;
    db.transaction(() => {
      db.exec(m.sql);
      db.query("INSERT INTO migrations (id, name, applied_ts) VALUES (?, ?, ?)").run(
        m.id,
        m.name,
        Date.now(),
      );
    })();
    applied.push(m.id);
  }
  if (applied.length > 0) {
    db.query("INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', ?)").run(
      String(SCHEMA_VERSION),
    );
  }
  return applied;
}

/** Apply the connection pragmas the spec requires. */
export function applyPragmas(db: Database): void {
  db.run("PRAGMA journal_mode = WAL");
  db.run("PRAGMA foreign_keys = ON");
  db.run("PRAGMA busy_timeout = 5000");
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
        return db.transaction(fn)();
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
 * `<root>/.cairn/graph.db`. `.cairn/` gets its own `.gitignore` containing `*`.
 */
export function openGraph(root: string): Graph {
  const dir = join(root, CAIRN_DIR);
  mkdirSync(dir, { recursive: true });
  const ignore = join(dir, ".gitignore");
  if (!existsSync(ignore)) writeFileSync(ignore, "*\n");
  const dbPath = join(dir, DB_FILE);
  const db = new Database(dbPath, { create: true, strict: true });
  applyPragmas(db);
  migrate(db);
  return wrapGraph(db, root, dbPath);
}
