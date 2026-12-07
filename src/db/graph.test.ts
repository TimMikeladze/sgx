import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync, existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyPragmas, migrate, openGraph, sharedDir, type Graph } from "./graph.ts";
import { MIGRATIONS, SCHEMA_VERSION } from "./migrations.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "sgx-db-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const TABLES = [
  "files", "symbols", "refs", "edges", "cochange", "churn", "changes",
  "notes", "ledger", "ledger_resets", "meta", "symbols_fts", "migrations", "imports", "exports",
  "packages", "flavors", "flavor_evidence", "map_nodes", "map_anchors", "map_events", "map_inbox", "agent_state", "agent_feed",
];

test("migration applies to an empty db and creates every table", () => {
  const db = new Database(":memory:");
  applyPragmas(db);
  expect(migrate(db)).toEqual(MIGRATIONS.map((m) => m.id));
  const names = db
    .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type IN ('table')")
    .all()
    .map((r) => r.name);
  for (const t of TABLES) expect(names).toContain(t);
  const version = db.query<{ value: string }, []>("SELECT value FROM meta WHERE key='schema_version'").get();
  expect(version?.value).toBe(String(SCHEMA_VERSION));
  db.close();
});

test("migration is idempotent", () => {
  const db = new Database(":memory:");
  migrate(db);
  expect(migrate(db)).toEqual([]);
  const rows = db.query<{ n: number }, []>("SELECT count(*) AS n FROM migrations").get();
  expect(rows?.n).toBe(MIGRATIONS.length);
  db.close();
});

test("openGraph creates .sgx/graph.db with WAL, pragmas and a self-ignoring .gitignore", () => {
  const root = tempDir();
  const g = openGraph(root);
  cleanups.push(() => g.close());
  expect(g.dbPath).toBe(join(root, ".sgx", "graph.db"));
  expect(readFileSync(join(root, ".sgx", ".gitignore"), "utf8")).toBe("*\n");
  expect(g.db.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get()?.journal_mode).toBe("wal");
  expect(g.db.query<{ foreign_keys: number }, []>("PRAGMA foreign_keys").get()?.foreign_keys).toBe(1);
  expect(g.db.query<{ timeout: number }, []>("PRAGMA busy_timeout").get()?.timeout).toBe(5000);
  expect(g.db.query<{ synchronous: number }, []>("PRAGMA synchronous").get()?.synchronous).toBe(1);
  expect(g.epoch()).toBe(0);
});

test("in a git checkout the index lives in the git directory, and one left in .sgx/ is moved there", () => {
  const root = tempDir();
  mkdirSync(join(root, ".git"));
  // An index an earlier version wrote.
  const old = new Database(join((mkdirSync(join(root, ".sgx"), { recursive: true }), root), ".sgx", "graph.db"), { create: true });
  old.run("CREATE TABLE kept (x TEXT)");
  old.run("INSERT INTO kept VALUES ('from .sgx')");
  old.close();
  const g = openGraph(root);
  cleanups.push(() => g.close());
  expect(g.dbPath).toBe(join(root, ".git", "sgx", "graph.db"));
  expect(existsSync(join(root, ".sgx", "graph.db"))).toBe(false);
  expect(g.db.query<{ x: string }, []>("SELECT x FROM kept").get()?.x).toBe("from .sgx");
  expect(readFileSync(join(root, ".sgx", ".gitignore"), "utf8")).toBe("*\n");

  // A linked worktree: `.git` is a file naming its own git directory.
  const wt = tempDir();
  const gitdir = join(root, ".git", "worktrees", "wt");
  mkdirSync(gitdir, { recursive: true });
  writeFileSync(join(wt, ".git"), `gitdir: ${gitdir}\n`);
  writeFileSync(join(gitdir, "commondir"), "../..\n");
  const w = openGraph(wt);
  cleanups.push(() => w.close());
  expect(w.dbPath).toBe(join(gitdir, "sgx", "graph.db"));
  // What checkouts share lives in the common git directory, reached through commondir.
  expect(sharedDir(wt)).toBe(join(realpathSync(root), ".git", "sgx"));
  expect(sharedDir(root)).toBe(join(realpathSync(root), ".git", "sgx"));
});

test("reopening an existing graph keeps data and applies nothing", () => {
  const root = tempDir();
  let g: Graph = openGraph(root);
  g.setMeta("hello", "world");
  g.close();
  g = openGraph(root);
  cleanups.push(() => g.close());
  expect(g.getMeta("hello")).toBe("world");
  expect(existsSync(g.dbPath)).toBe(true);
});

test("prepared statements are cached and tx nests and rolls back", () => {
  const root = tempDir();
  const g = openGraph(root);
  cleanups.push(() => g.close());
  expect(g.stmt("SELECT 1")).toBe(g.stmt("SELECT 1"));
  const insert = () =>
    g.stmt("INSERT INTO files (path, lang) VALUES (?, ?)").run("a.ts", "ts");
  expect(() =>
    g.tx(() => {
      insert();
      g.tx(() => g.stmt("INSERT INTO files (path, lang) VALUES (?, ?)").run("b.ts", "ts"));
      throw new Error("boom");
    }),
  ).toThrow("boom");
  expect(g.stmt<{ n: number }, []>("SELECT count(*) AS n FROM files").get()?.n).toBe(0);
});

test("FTS5 trigram finds substrings; cascade deletes edges with symbols", () => {
  const root = tempDir();
  const g = openGraph(root);
  cleanups.push(() => g.close());
  g.db.run("INSERT INTO files (id, path) VALUES (1, 'src/a.ts')");
  const sym = g.stmt(
    "INSERT INTO symbols (id, file_id, handle, name, qualname, kind, start_line, end_line, start_byte, end_byte) VALUES (?, 1, ?, ?, ?, 'function', 1, 2, 0, 10)",
  );
  sym.run(1, "@aaaaa", "loginUser", "loginUser");
  sym.run(2, "@bbbbb", "logout", "logout");
  g.stmt("INSERT INTO symbols_fts (rowid, name, qualname, path, doc) VALUES (?, ?, ?, ?, ?)").run(1, "loginUser", "loginUser", "src/a.ts", "");
  const hit = g
    .stmt<{ rowid: number }, [string]>("SELECT rowid FROM symbols_fts WHERE symbols_fts MATCH ?")
    .all("ginU");
  expect(hit.map((r) => r.rowid)).toEqual([1]);
  g.db.run("INSERT INTO edges (src, dst, kind, confidence) VALUES (1, 2, 'calls', 1.0)");
  g.db.run("DELETE FROM symbols WHERE id = 2");
  expect(g.stmt<{ n: number }, []>("SELECT count(*) AS n FROM edges").get()?.n).toBe(0);
  expect(() => g.db.run("INSERT INTO edges (src, dst, kind) VALUES (1, 1, 'bogus')")).toThrow();
});
