/**
 * Seed a checkout's index from a sibling checkout's (docs/v2/shared-vectors.md, "Seeding a new
 * worktree's index"). A linked worktree holds the same repository as its siblings, so its first index
 * pass, run on a copy, re-hashes files and parses only those that differ.
 */
import { Database } from "bun:sqlite";
import { spawn } from "node:child_process";
import { existsSync, linkSync, mkdirSync, readdirSync, realpathSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { DB_FILE, sharedDir, type Graph } from "../db/graph.ts";
import { SEARCH_VERSION } from "../search/index.ts";
import { storeVectorsFrom } from "../search/vectors.ts";
import { MIGRATIONS } from "../db/migrations.ts";
import { EXTRACTOR_VERSION } from "./indexer.ts";

/** Rows that belong to one checkout, not to the code: deleted from a copy. */
const PER_CHECKOUT = ["ledger", "ledger_resets", "tool_calls", "tool_sessions", "changes", "history", "notes", "search_vectors", "branches"];

/** Set on a copy until its first full index pass: the copy is the sibling's code, not this checkout's. */
export const SEED_PENDING = "seed_pending";

/** Refresh a new checkout, a seeded copy or an older search format on startup. */
export function needsFullPass(graph: Graph): boolean {
  return graph.epoch() === 0 || graph.getMeta(SEED_PENDING) === "1" || graph.getMeta("search_version") !== SEARCH_VERSION;
}

/** Every sibling index of `root`'s repository: the main checkout's, then each linked worktree's. */
export function siblingIndexes(root: string, own: string): string[] {
  const shared = sharedDir(root);
  const common = dirname(shared);
  const found = [join(shared, DB_FILE)];
  try {
    for (const w of readdirSync(join(common, "worktrees"))) found.push(join(common, "worktrees", w, "sgx", DB_FILE));
  } catch {
    // No linked worktrees.
  }
  const real = (p: string): string => {
    try {
      return realpathSync(p);
    } catch {
      return p;
    }
  };
  const self = real(own);
  return found.filter((p) => existsSync(p) && real(p) !== self);
}

const written = (p: string): number => Math.max(...["", "-wal"].map((s) => (existsSync(p + s) ? statSync(p + s).mtimeMs : 0)));

/** Whether this sgx can start from `path`: indexed at least once, no unknown migration, same extractor. */
function usable(path: string): boolean {
  let db: Database | undefined;
  try {
    // `readwrite` spelled out: Bun 1.4.2 rejects `create: false` on its own, and npm runs the bun in node_modules.
    db = new Database(path, { readwrite: true, create: false });
    db.run("PRAGMA busy_timeout = 2000");
    const known = Math.max(...MIGRATIONS.map((m) => m.id));
    if ((db.query<{ id: number | null }, []>("SELECT max(id) AS id FROM migrations").get()?.id ?? Infinity) > known) return false;
    const meta = (k: string) => db!.query<{ value: string }, [string]>("SELECT value FROM meta WHERE key = ?").get(k)?.value;
    return Number(meta("epoch") ?? 0) > 0 && meta("extractor") === EXTRACTOR_VERSION;
  } catch {
    return false;
  } finally {
    db?.close();
  }
}

/**
 * Create `dbPath` as a copy of the most recently written usable sibling index. Returns the source,
 * or null when there is none or another process created `dbPath` first. Never replaces a file.
 */
export function seedIndex(root: string, dbPath: string): string | null {
  if (existsSync(dbPath)) return null;
  const source = siblingIndexes(root, dbPath).sort((a, b) => written(b) - written(a)).find(usable);
  if (!source) return null;
  const tmp = `${dbPath}.seed-${process.pid}`;
  const clean = () => {
    for (const s of ["", "-journal", "-wal", "-shm"]) if (existsSync(tmp + s)) unlinkSync(tmp + s);
  };
  try {
    clean();
    const src = new Database(source, { readwrite: true, create: false });
    try {
      src.run("PRAGMA busy_timeout = 5000");
      // An index from before the shared store still holds its vectors; put them where the copy finds them.
      try {
        storeVectorsFrom(root, src);
      } catch {
        // The copy embeds them instead.
      }
      // A consistent snapshot even while another process writes the source.
      src.query("VACUUM INTO ?").run(tmp);
    } finally {
      src.close();
    }
    const copy = new Database(tmp);
    try {
      const tables = new Set(copy.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name));
      copy.transaction(() => {
        for (const t of PER_CHECKOUT) if (tables.has(t)) copy.run(`DELETE FROM ${t}`);
        copy.run("DELETE FROM meta WHERE key IN ('vectors_seen')");
        copy.query("INSERT OR REPLACE INTO meta (key, value) VALUES ('lookup_incarnation', ?), ('seeded_from', ?), (?, '1')").run(crypto.randomUUID(), source, SEED_PENDING);
      })();
    } finally {
      copy.close();
    }
    try {
      linkSync(tmp, dbPath);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      return null;
    }
    return source;
  } catch {
    return null;
  } finally {
    clean();
  }
}

/**
 * For the hook in a checkout with no index: start `sgx index` in the background when a sibling can
 * seed it, so later hook calls read this checkout's code and keep their seen-ledger. Returns at once,
 * starts at most one a minute, and never builds an index from scratch (no sibling, nothing started).
 * Vectors are off in that process; the store already has the sibling's.
 */
export function startBackgroundSeed(root: string, dbPath: string): boolean {
  if (existsSync(dbPath) || !siblingIndexes(root, dbPath).some(usable)) return false;
  return startBackgroundIndex(root);
}

/** Offline, throttled refresh for a checkout with no active managed writer. */
export function startBackgroundIndex(root: string): boolean {
  const mark = join(root, ".sgx", "seeding");
  try {
    if (Date.now() - statSync(mark).mtimeMs < 60_000) return false;
  } catch {
    // Never started here.
  }
  mkdirSync(dirname(mark), { recursive: true });
  writeFileSync(mark, String(process.pid));
  const exe = process.execPath;
  const args = /^bun(\.exe)?$/i.test(basename(exe)) ? [process.argv[1]!, "index"] : ["index"];
  spawn(exe, args, { cwd: root, detached: true, stdio: "ignore", env: { ...process.env, SGX_VECTORS: "0" } }).unref();
  return true;
}
