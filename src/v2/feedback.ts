/** Local retrieval feedback. See docs/v2/feedback.md for what the hooks can observe. */
import { Database } from "bun:sqlite";
import { createHmac } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import { indexDir } from "../db/graph.ts";
import { queryTerms } from "../search/terms.ts";
import { repoPath } from "./paths.ts";

const WINDOW = 30 * 60_000;
const MAX_FILES = 32;
const MAX_LOOKUPS = 500;
const MAX_RATINGS = 250;

interface Lookup {
  session: string | null;
  query: string;
  ts: number;
  suggested: string;
  edited: string;
  chars: number;
  firstEdit: number | null;
}

function store<T>(root: string, write: boolean, run: (db: Database, salt: string) => T): T | undefined {
  const dir = indexDir(root);
  const path = join(dir, "feedback.db");
  if (!existsSync(path)) {
    if (!write) return;
    mkdirSync(dir, { recursive: true });
    closeSync(openSync(path, "a", 0o600));
  }
  // A busy feedback writer must never hold up a tool call or contend with the graph writer.
  const db = new Database(path, { readonly: !write, strict: true });
  try {
    db.run("PRAGMA busy_timeout = 0");
    if (write) db.exec(`
      CREATE TABLE IF NOT EXISTS settings (id INTEGER PRIMARY KEY, salt TEXT NOT NULL);
      INSERT OR IGNORE INTO settings VALUES (1, hex(randomblob(32)));
      CREATE TABLE IF NOT EXISTS lookups (
        session TEXT, query TEXT NOT NULL, ts INTEGER NOT NULL, suggested TEXT NOT NULL,
        edited TEXT NOT NULL DEFAULT '[]', chars INTEGER NOT NULL, firstEdit INTEGER
      );
      CREATE TABLE IF NOT EXISTS ratings (
        query TEXT NOT NULL, path TEXT NOT NULL, helpful INTEGER NOT NULL, UNIQUE(query, path)
      );
    `);
    const { salt } = db.query<{ salt: string }, []>("SELECT salt FROM settings WHERE id=1").get()!;
    return write ? db.transaction(() => run(db, salt)).immediate() : run(db, salt);
  } finally {
    db.close();
  }
}

function hash(salt: string, value: string): string {
  return createHmac("sha256", salt).update(value).digest("hex");
}

function queryKey(salt: string, query: string): string {
  const terms = queryTerms(query.slice(0, 8192), 40).sort();
  return hash(salt, terms.length ? JSON.stringify(terms) : query.trim().toLowerCase());
}

function localPaths(root: string, paths: string[]): string[] {
  const result = new Set<string>();
  for (const raw of paths) {
    if (!raw || raw.length > 1024 || /[\x00-\x1f]/.test(raw)) continue;
    const path = repoPath(root, raw);
    if (path && !path.startsWith(".git/")) result.add(path);
    if (result.size === MAX_FILES) break;
  }
  return [...result];
}

export function recordLookup(root: string, session: string, prompt: string, paths: string[], chars: number, now = Date.now()): void {
  if (!prompt.trim()) return;
  try {
    const suggested = localPaths(root, paths);
    store(root, true, (db, salt) => {
      db.query("INSERT INTO lookups(session, query, ts, suggested, chars) VALUES (?, ?, ?, ?, ?)")
        .run(session ? hash(salt, session) : null, queryKey(salt, prompt), now, JSON.stringify(suggested), Math.max(0, Math.round(chars)));
      db.run(`DELETE FROM lookups WHERE rowid IN (SELECT rowid FROM lookups ORDER BY rowid DESC LIMIT -1 OFFSET ${MAX_LOOKUPS})`);
    });
  } catch {
    // A failed observation must not suppress the prompt context.
  }
}

export function recordEdit(root: string, session: string, paths: string[], now = Date.now()): void {
  if (!session || !paths.length || !existsSync(join(indexDir(root), "feedback.db"))) return;
  try {
    const edited = localPaths(root, paths);
    if (!edited.length) return;
    store(root, true, (db, salt) => {
      const row = db.query<Pick<Lookup, "ts" | "edited"> & { rowid: number }, [string]>(
        "SELECT rowid, ts, edited FROM lookups WHERE session=? ORDER BY rowid DESC LIMIT 1",
      ).get(hash(salt, session));
      if (!row || now < row.ts || now - row.ts > WINDOW) return;
      const files = [...new Set<string>([...JSON.parse(row.edited), ...edited])].slice(0, MAX_FILES);
      db.query("UPDATE lookups SET edited=?, firstEdit=coalesce(firstEdit, ?) WHERE rowid=?").run(JSON.stringify(files), now, row.rowid);
    });
  } catch {
    // The host still runs the edit.
  }
}

/** Replace the rating for this file and search. Explicit calls report storage failures. */
export function feedback(root: string, query: string, path: string, helpful: boolean): void {
  const [file] = localPaths(root, [path]);
  if (!file || !query.trim()) throw new Error("feedback requires a repository file path and a query");
  store(root, true, (db, salt) => {
    db.query("INSERT OR REPLACE INTO ratings VALUES (?, ?, ?)").run(queryKey(salt, query), file, Number(helpful));
    db.run(`DELETE FROM ratings WHERE rowid IN (SELECT rowid FROM ratings ORDER BY rowid DESC LIMIT -1 OFFSET ${MAX_RATINGS})`);
  });
}

/** Fractional adjustment to an existing candidate's score. A rating overrides edit history. */
export function boosts(root: string, query: string): Map<string, number> {
  const scores = new Map<string, number>();
  if (process.env.SGX_FEEDBACK === "0") return scores;
  try {
    store(root, false, (db, salt) => {
      const key = queryKey(salt, query);
      for (const row of db.query<{ edited: string }, [string]>("SELECT edited FROM lookups WHERE query=? AND firstEdit IS NOT NULL").all(key)) {
        for (const path of JSON.parse(row.edited) as string[]) scores.set(path, Math.min(0.3, (scores.get(path) ?? 0) + 0.1));
      }
      for (const { path, helpful } of db.query<{ path: string; helpful: number }, [string]>("SELECT path, helpful FROM ratings WHERE query=?").all(key)) {
        scores.set(path, helpful ? 0.45 : -0.45);
      }
    });
  } catch {
    scores.clear();
  }
  return scores;
}

export function metrics(root: string) {
  const result = {
    lookups: 0, repeated: 0, empty: 0, tasksWithEdits: 0, tasksWithHits: 0,
    suggestions: 0, edited: 0, hits: 0, misses: 0,
    chars: 0, matchedChars: 0, missedChars: 0, unassessedChars: 0,
    medianFirstEditMs: null as number | null,
    helpful: 0, irrelevant: 0, mostMissed: [] as { path: string; count: number }[],
  };
  store(root, false, (db) => {
    const last = new Map<string, number>();
    const delays: number[] = [];
    const missed = new Map<string, number>();
    for (const row of db.query<Lookup, []>("SELECT * FROM lookups ORDER BY rowid").all()) {
      const files = new Set<string>(JSON.parse(row.suggested));
      const edits: string[] = JSON.parse(row.edited);
      result.lookups++;
      result.suggestions += files.size;
      result.chars += row.chars;
      if (!files.size) result.empty++;
      if (row.session) {
        const key = row.session + row.query;
        const previous = last.get(key);
        if (previous !== undefined && row.ts >= previous && row.ts - previous <= WINDOW) result.repeated++;
        last.set(key, row.ts);
      }
      if (!edits.length || row.firstEdit === null) {
        result.unassessedChars += row.chars;
        continue;
      }
      result.tasksWithEdits++;
      delays.push(row.firstEdit - row.ts);
      result.edited += edits.length;
      const hits = edits.filter((path) => files.has(path)).length;
      result.hits += hits;
      result.misses += edits.length - hits;
      for (const path of edits) if (!files.has(path)) missed.set(path, (missed.get(path) ?? 0) + 1);
      if (hits) {
        result.tasksWithHits++;
        result.matchedChars += row.chars;
      } else result.missedChars += row.chars;
    }
    result.mostMissed = [...missed].map(([path, count]) => ({ path, count })).sort((a, b) => b.count - a.count || a.path.localeCompare(b.path)).slice(0, 5);
    delays.sort((a, b) => a - b);
    const mid = Math.floor(delays.length / 2);
    if (delays.length) result.medianFirstEditMs = delays.length % 2 ? delays[mid]! : (delays[mid - 1]! + delays[mid]!) / 2;
    for (const row of db.query<{ helpful: number }, []>("SELECT helpful FROM ratings").all()) {
      if (row.helpful) result.helpful++;
      else result.irrelevant++;
    }
  });
  return result;
}

export type Metrics = ReturnType<typeof metrics>;

export function renderMetrics(m: Metrics): string {
  return [
    `Prompt lookups: ${m.lookups} (${m.repeated} repeated, ${m.empty} without file suggestions)`,
    `Prompts with a suggested edit target: ${m.tasksWithHits} of ${m.tasksWithEdits} with edit attempts`,
    `Attempted edit targets: ${m.hits} suggested, ${m.misses} missed. Total file suggestions: ${m.suggestions}`,
    `Median time to first edit attempt: ${m.medianFirstEditMs === null ? "no data" : Math.round(m.medianFirstEditMs / 1000) + "s"}`,
    `Context: ${m.chars} characters (${m.matchedChars} with a matching target, ${m.missedChars} without a match, ${m.unassessedChars} without edit attempts)`,
    `File ratings: ${m.helpful} helpful, ${m.irrelevant} irrelevant`,
    ...m.mostMissed.map((x) => `Missed ${x.count}×  ${x.path}`),
    "Edit attempts measure file overlap. They cannot establish answer correctness or token savings.",
  ].join("\n");
}
