import { Database, type SQLQueryBindings, type Statement } from "bun:sqlite";
import { mkdirSync, existsSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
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
 * Where the index file lives: `sgx/` in the repository's git directory (`.git/sgx/`, or a linked
 * worktree's own git directory), else `<root>/.sgx/`. The index holds every symbol name, and
 * agents rename with `grep -rl name . | xargs sed -i`: a database in the working tree was listed,
 * and sed failed on it. `.git` is the directory they already exclude.
 */
export function indexDir(root: string): string {
  const dir = gitDir(root);
  return dir ? join(dir, "sgx") : join(root, SGX_DIR);
}

/** The checkout's git directory: `.git`, or the one a linked worktree's `.git` file names; null outside git. */
function gitDir(root: string): string | null {
  const dotgit = join(root, ".git");
  try {
    if (statSync(dotgit).isDirectory()) return dotgit;
    const gitdir = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotgit, "utf8"))?.[1]?.trim();
    if (gitdir) return resolve(root, gitdir);
  } catch {
    // Not a git checkout.
  }
  return null;
}

/**
 * Where every checkout of one repository keeps what they share (the vector store): `sgx/` in the
 * common git directory, which a linked worktree's git directory names in its `commondir` file. That
 * is the main checkout's `.git/sgx/`. Outside git, `<root>/.sgx/`.
 */
export function sharedDir(root: string): string {
  const dir = gitDir(root);
  if (!dir) return join(root, SGX_DIR);
  let common = dir;
  try {
    const named = readFileSync(join(dir, "commondir"), "utf8").trim();
    if (named) common = resolve(dir, named);
  } catch {
    // No commondir: this is the common directory.
  }
  // Real path: git writes a worktree's gitdir resolved (/private/var on macOS), and every checkout
  // must name the same store, and the same lock file, the same way.
  try {
    common = realpathSync(common);
  } catch {
    // Missing: use it as named.
  }
  return join(common, "sgx");
}

/**
 * Open (creating if needed) the graph for a repository root, in `indexDir(root)`. `.sgx/`, which
 * holds the notes and local caches, gets its own `.gitignore` containing `*`.
 */
export function openGraph(root: string, opts: { seed?: (root: string, dbPath: string) => unknown } = {}): Graph {
  const sgx = join(root, SGX_DIR);
  mkdirSync(sgx, { recursive: true });
  const ignore = join(sgx, ".gitignore");
  if (!existsSync(ignore)) writeFileSync(ignore, "*\n");
  const dir = indexDir(root);
  mkdirSync(dir, { recursive: true });
  const dbPath = join(dir, DB_FILE);
  // An index an earlier version kept in .sgx/ is moved, not rebuilt. A process an earlier version
  // started (`sgx mcp`, `sgx ui`) loses it: SQLite answers "disk I/O error" once the WAL files move
  // under an open connection, until that process is restarted.
  const old = join(sgx, DB_FILE);
  if (dir !== sgx && existsSync(old) && !existsSync(dbPath)) {
    for (const suffix of ["", "-wal", "-shm"]) if (existsSync(old + suffix)) renameSync(old + suffix, dbPath + suffix);
  }
  if (opts.seed && !existsSync(dbPath)) opts.seed(root, dbPath);
  const db = new Database(dbPath, { create: true, strict: true });
  applyPragmas(db);
  migrate(db);
  return wrapGraph(db, root, dbPath);
}

/** Where `openGraph` keeps the index file for `root`. */
export function graphPath(root: string): string {
  return join(indexDir(root), DB_FILE);
}

/** An empty graph in memory, for a reader that must not create the index (the hook in a new checkout). */
export function memoryGraph(root: string): Graph {
  const db = new Database(":memory:", { strict: true });
  migrate(db);
  return wrapGraph(db, root, ":memory:");
}
