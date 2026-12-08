import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import type { Graph } from "../db/graph.ts";
import { gitHeadFast } from "../git/git.ts";
import { mineHistory, storeHistory, type GitHistory } from "../git/mine.ts";
import { readRefs, storeRefs, type Refs } from "../git/refs.ts";
import { refreshDocumentEdges } from "../analysis/documents.ts";
import { listFlavors, refreshFlavors } from "../flavors/store.ts";
import { linkFrameworkRoutes } from "../flavors/routes.ts";
import { detectLanguage } from "../parse/lang.ts";
import { languageMeta } from "../parse/language-meta.ts";
import { parseFiles, type ParsePool } from "../parse/pool.ts";
import { MAX_PARSE_BYTES, type ParseResult, type SymbolRecord } from "../parse/types.ts";
import { compileMatchers, loadConfig } from "./config.ts";
import { listFiles } from "./files.ts";
import { freshHandle } from "./handles.ts";
import { Resolver } from "./resolve.ts";
import { IndexBusyError, withIndexLock } from "./lock.ts";
import { refreshSearch } from "../search/index.ts";
import { PASS_INDEXES } from "../db/migrations.ts";
import { remoteFor } from "./remote.ts";

export interface IndexOptions {
  /** Only consider these repo-relative paths (hooks and watchers); default is the whole file set. */
  files?: string[];
  /** Reparse every file even when its hash is unchanged. */
  force?: boolean;
  /** Check every file's content hash even when mtime and size are unchanged. */
  verifyHashes?: boolean;
  /** Reuse a worker pool (the caller closes it). */
  pool?: ParsePool;
  /** Do not mine git history even if HEAD moved. */
  skipGit?: boolean;
  /** How long to wait for another process's refresh of the same repository (default 120s; 0: don't wait). */
  lockWaitMs?: number;
}

export interface IndexResult {
  /** Epoch after this run (unchanged when nothing changed). */
  epoch: number;
  changed: boolean;
  /** Files considered / reparsed. */
  scanned: number;
  parsed: number;
  added: number;
  updated: number;
  removed: number;
  unchanged: number;
  /** Totals in the graph after the run (symbols exclude the per-file module symbols). */
  files: number;
  symbols: number;
  edges: number;
  /** Change-feed rows written. */
  feed: number;
  gitMined: boolean;
  ms: number;
  parseMs: number;
  writeMs: number;
}

interface Work {
  path: string;
  size: number;
  mtime: number;
  hash: string;
  loc: number;
  lang: string;
  /** Present for languages without a parser: a synthetic module-only result. */
  synthetic?: ParseResult;
}

interface FileRow {
  id: number;
  path: string;
  hash: string;
  size: number;
  mtime_ms: number;
}

interface SnapSym {
  handle: string;
  path: string;
  qualname: string;
  kind: string;
  bodyHash: string;
}

interface OldSym {
  id: number;
  handle: string;
  name: string;
  qualname: string;
  kind: string;
  sig_hash: string;
  body_hash: string;
  signature: string;
  doc: string;
  exported: number;
  epoch: number;
}

const SKIP_SEGMENTS = new Set(["node_modules", ".git", "dist", "build", ".sgx", "vendor", "target"]);
const DOC_FTS_MAX = 500;
const TEST_HOPS = 3;
const IN_CHUNK = 400;

function looksBinary(bytes: Uint8Array): boolean {
  const end = Math.min(bytes.length, 8000);
  for (let i = 0; i < end; i++) if (bytes[i] === 0) return true;
  return false;
}

function countLines(bytes: Uint8Array): number {
  if (bytes.length === 0) return 0;
  let n = 1;
  for (let i = 0; i < bytes.length; i++) if (bytes[i] === 10) n++;
  return bytes[bytes.length - 1] === 10 ? n - 1 : n;
}

/** A module-only parse result for files sgx has no parser for (still searchable by path). */
function syntheticResult(path: string, size: number, loc: number, hash: string): ParseResult {
  const base = basename(path);
  const dot = base.lastIndexOf(".");
  const module: SymbolRecord = {
    name: dot > 0 ? base.slice(0, dot) : base,
    qualname: "",
    kind: "module",
    parent: null,
    startLine: 1,
    endLine: Math.max(1, loc),
    startByte: 0,
    endByte: size,
    signature: "",
    doc: "",
    exported: false,
    complexity: 1,
    sigHash: "",
    bodyHash: hash,
  };
  return { path, lang: null, status: "ok", size, loc, hash, symbols: [module], refs: [], imports: [], exports: [], tests: [], locals: [], entry: false };
}

/** `qualname \0 kind \0 overload-index` per symbol, indexes counted in source order. */
function identityKeys(items: { qualname: string; kind: string; startByte: number }[]): string[] {
  const order = items.map((_, i) => i).sort((a, b) => items[a]!.startByte - items[b]!.startByte || a - b);
  const counts = new Map<string, number>();
  const keys: string[] = new Array(items.length);
  for (const i of order) {
    const base = `${items[i]!.qualname}\0${items[i]!.kind}`;
    const n = counts.get(base) ?? 0;
    counts.set(base, n + 1);
    keys[i] = `${base}\0${n}`;
  }
  return keys;
}

/**
 * Index (or refresh) the repository into the graph (docs/spec.md §3): walk the file set, mtime+size
 * then `Bun.hash` freshness, reparse only changed files, replace them in one transaction, re-resolve
 * only the refs a change can affect, bump the epoch once. HEAD moves re-mine git history.
 */
/**
 * Bring the graph up to date with the work tree. One refresh runs at a time per repository
 * (src/index/lock.ts); a caller that waited then refreshes incrementally on top of the other's work.
 */
/**
 * Bump when extractors record something new for unchanged source (Rust locals, `pub use`, struct
 * field types and receiver chains, 2026-12),
 * so the next full index reparses every file once instead of keeping rows from the older extractor.
 */
export const EXTRACTOR_VERSION = "3";
/** Rust kinds whose body holds types a receiver chain reads: struct fields, enum variants. */
const RUST_TYPE_KINDS = new Set(["struct", "enum", "class"]);

/** The refs that name a changed symbol, directly or as a member's receiver. One indexed lookup per name; `+` keeps the planner off `refs_from`, which walks every ref. */
export const REFS_NAMING = `SELECT from_symbol_id, file_id FROM refs WHERE name = ?1 AND +from_symbol_id IS NOT NULL
  UNION SELECT from_symbol_id, file_id FROM refs WHERE member_of IN (?1, ?1 || '::') AND +from_symbol_id IS NOT NULL`;

const indexed = new WeakSet<Graph>();
/**
 * Builds PASS_INDEXES once per index; the first pass after an upgrade pays for it (17 s at 30 million
 * refs). A caller that won't wait for the lock (`lockWaitMs` 0: the hook) won't wait for that either:
 * it gets IndexBusyError and answers from the index as it is.
 */
function ensurePassIndexes(graph: Graph, waitMs: number | undefined): void {
  if (indexed.has(graph)) return;
  const have = graph.stmt<{ n: number }, []>("SELECT count(*) AS n FROM sqlite_master WHERE type = 'index' AND name IN ('refs_member', 'refs_routes', 'symbols_routes')").get()!.n;
  if (have < 3) {
    if (waitMs === 0) throw new IndexBusyError(graph.root, 0);
    graph.db.exec(PASS_INDEXES);
  }
  indexed.add(graph);
}

export async function indexRepo(graph: Graph, opts: IndexOptions = {}): Promise<IndexResult> {
  // A ParsePool can't cross threads: a caller that brings one runs here.
  const remote = opts.pool ? undefined : remoteFor(graph);
  if (remote) return remote.run({ op: "index", opts: { ...opts } }) as Promise<IndexResult>;
  return withIndexLock(graph.root, () => indexUnlocked(graph, opts), opts.lockWaitMs);
}

async function indexUnlocked(graph: Graph, opts: IndexOptions): Promise<IndexResult> {
  const t0 = performance.now();
  const root = graph.root;
  ensurePassIndexes(graph, opts.lockWaitMs);
  const cfg = loadConfig(root);
  const matchers = compileMatchers(cfg);
  const partial = opts.files !== undefined;
  const isGit = existsSync(join(root, ".git"));

  // History is re-mined only when HEAD moves. Refs are re-read then too, and on a first index —
  // adding a remote does not move HEAD, and `sgx github sync` refreshes them itself.
  const gitTask: Promise<{ head: string; history: GitHistory | null; refs: Refs } | null> =
    !isGit || partial || opts.skipGit
      ? Promise.resolve(null)
      : (async () => {
          try {
            const head = await gitHeadFast(root);
            if (!head) return null;
            const moved = head !== graph.getMeta("git_head");
            const noRefs = graph.stmt<{ n: number }, []>("SELECT count(*) AS n FROM branches").get()!.n === 0;
            if (!moved && !noRefs) return null;
            const [history, refs] = await Promise.all([moved ? mineHistory(root) : Promise.resolve(null), readRefs(root)]);
            return { head, history, refs };
          } catch {
            return null;
          }
        })();

  const requested = opts.files?.map((p) => p.replaceAll("\\", "/").replace(/^\.\//, ""));
  const listed = partial
    ? requested!.filter((p) => !p.split("/").some((s) => SKIP_SEGMENTS.has(s)) && matchers.included(p))
    : await listFiles(root, cfg);

  const existing = new Map<string, FileRow>();
  for (const r of graph.stmt<FileRow, []>("SELECT id, path, hash, size, mtime_ms FROM files").all()) existing.set(r.path, r);
  const cold = existing.size === 0;
  const reparse = !!opts.force || (!partial && graph.getMeta("extractor") !== EXTRACTOR_VERSION);
  // A copy of a sibling's index (src/index/seed.ts): until its first full pass, a pass records what
  // differs from the sibling, which is not a change anyone made here, so it writes no change-feed rows.
  const pending = graph.getMeta("seed_pending") === "1";

  // ---- freshness: mtime+size, then content hash ------------------------------------------------
  const seen = new Set<string>();
  const work: Work[] = [];
  const touch: { id: number; mtime: number }[] = [];
  let unchanged = 0;
  for (const path of listed) {
    const abs = join(root, path);
    let st;
    try {
      st = statSync(abs);
    } catch {
      continue;
    }
    if (!st.isFile() || st.size > MAX_PARSE_BYTES) continue;
    const ex = existing.get(path);
    if (!reparse && !opts.verifyHashes && ex && ex.size === st.size && ex.mtime_ms === st.mtimeMs) {
      seen.add(path);
      unchanged++;
      continue;
    }
    let bytes: Uint8Array;
    try {
      bytes = readFileSync(abs);
    } catch {
      continue;
    }
    if (looksBinary(bytes)) continue;
    const hash = Bun.hash(bytes).toString(36);
    seen.add(path);
    if (!reparse && ex && ex.hash === hash) {
      touch.push({ id: ex.id, mtime: st.mtimeMs });
      unchanged++;
      continue;
    }
    const lang = detectLanguage(path);
    const w: Work = { path, size: bytes.length, mtime: st.mtimeMs, hash, loc: 0, lang: lang ?? "" };
    if (!lang) {
      w.loc = countLines(bytes);
      w.synthetic = syntheticResult(path, bytes.length, w.loc, hash);
    }
    work.push(w);
  }
  const removedPaths = partial
    ? requested!.filter((p) => existing.has(p) && !seen.has(p))
    : [...existing.keys()].filter((p) => !seen.has(p));

  // ---- parse -----------------------------------------------------------------------------------
  const tParse = performance.now();
  const toParse = work.filter((w) => !w.synthetic);
  const parsed = toParse.length > 0
    ? await parseFiles(toParse.map((w) => ({ path: w.path, absPath: join(root, w.path) })), opts.pool ? { pool: opts.pool } : {})
    : [];
  const results = new Map<string, ParseResult>();
  for (const w of work) if (w.synthetic) results.set(w.path, w.synthetic);
  for (const r of parsed) if (r.status !== "skipped") results.set(r.path, r);
  const parseMs = performance.now() - tParse;
  // Preserve the last good graph on an engine failure; its old hash ensures the next pass retries.
  const changedWork = work.filter((w) => results.has(w.path));

  // ---- write -----------------------------------------------------------------------------------
  const tWrite = performance.now();
  const cfgText = JSON.stringify(cfg);
  const contextChanged = graph.getMeta("resolve_ctx") !== Bun.hash(`${cfgText}\0${Resolver.contextText(graph)}`).toString(36);
  const anyChange = changedWork.length > 0 || removedPaths.length > 0 || contextChanged;
  const startEpoch = graph.epoch();
  const stats = { added: 0, updated: 0, removed: 0, feed: 0 };
  let nextEpoch = startEpoch;

  let flavorChanged = false;
  graph.tx(() => {
    if (opts.force) graph.setMeta("lookup_incarnation", crypto.randomUUID());
    const beforeFlavors = JSON.stringify(listFlavors(graph, { evidence: true }));
    const upTouch = graph.stmt("UPDATE files SET mtime_ms = ? WHERE id = ?");
    for (const t of touch) upTouch.run(t.mtime, t.id);
    if (anyChange) {
      nextEpoch = startEpoch + 1;
      applyBatch(graph, {
        epoch: nextEpoch,
        feed: startEpoch >= 1 && !pending,
        cold,
        force: !!opts.force,
        existing,
        work: changedWork,
        results,
        removedPaths,
        isTest: matchers.isTest,
        cfgText,
        stats,
      });
    }
    if (pending && !partial) graph.stmt("DELETE FROM meta WHERE key = 'seed_pending'").run();
    const flavors = refreshFlavors(graph);
    flavorChanged = beforeFlavors !== JSON.stringify(flavors);
    if (flavorChanged && !anyChange) {
      nextEpoch = startEpoch + 1;
      const ts = Date.now();
      graph.setMeta("epoch", String(nextEpoch));
      const size = (sql: string) => graph.stmt<{ n: number }, []>(sql).get()!.n;
      graph.stmt("INSERT OR REPLACE INTO history (epoch, ts, files, symbols, edges, cold) VALUES (?, ?, ?, ?, ?, 0)").run(
        nextEpoch,
        ts,
        size("SELECT count(*) AS n FROM files"),
        size("SELECT count(*) AS n FROM symbols WHERE kind != 'module'"),
        size("SELECT count(*) AS n FROM edges"),
      );
      graph.stmt("DELETE FROM history WHERE epoch <= ?").run(nextEpoch - HISTORY_KEEP);
    }
  });

  if (!partial && graph.getMeta("extractor") !== EXTRACTOR_VERSION) graph.setMeta("extractor", EXTRACTOR_VERSION);
  // Rows for files whose hash moved; a pass that changed nothing costs one query.
  refreshSearch(graph);

  // ---- git history -----------------------------------------------------------------------------
  let gitMined = false;
  const mined = await gitTask;
  if (mined) {
    graph.tx(() => {
      if (mined.history) storeHistory(graph, mined.history);
      storeRefs(graph, mined.refs);
      graph.setMeta("git_head", mined.head);
    });
    gitMined = mined.history !== null;
  }

  const writeMs = performance.now() - tWrite;
  const ms = performance.now() - t0;
  const count = (sql: string) => graph.stmt<{ n: number }, []>(sql).get()!.n;
  const result: IndexResult = {
    epoch: nextEpoch,
    changed: anyChange || flavorChanged,
    scanned: listed.length,
    parsed: changedWork.length,
    added: stats.added,
    updated: stats.updated,
    removed: stats.removed,
    unchanged,
    files: count("SELECT count(*) AS n FROM files"),
    symbols: count("SELECT count(*) AS n FROM symbols WHERE kind != 'module'"),
    edges: count("SELECT count(*) AS n FROM edges"),
    feed: stats.feed,
    gitMined,
    ms,
    parseMs,
    writeMs,
  };
  if (anyChange || flavorChanged) {
    graph.setMeta(
      "last_index",
      JSON.stringify({ ms: Math.round(ms), parseMs: Math.round(parseMs), scanned: result.scanned, parsed: result.parsed, added: result.added, updated: result.updated, removed: result.removed, epoch: result.epoch, ts: Date.now() }),
    );
  }
  return result;
}

interface Batch {
  epoch: number;
  feed: boolean;
  cold: boolean;
  force: boolean;
  existing: Map<string, FileRow>;
  work: Work[];
  results: Map<string, ParseResult>;
  removedPaths: string[];
  isTest(path: string): boolean;
  cfgText: string;
  stats: { added: number; updated: number; removed: number; feed: number };
}

const HISTORY_KEEP = 2000;

/** All graph writes of one index batch; runs inside the caller's transaction. */
function applyBatch(graph: Graph, b: Batch): void {
  const { epoch } = b;
  const ts = Date.now();
  const feedRows: { handle: string; path: string; kind: string; detail: string }[] = [];
  const removedSyms: SnapSym[] = [];
  const addedSyms: SnapSym[] = [];
  const dirtyNames = new Set<string>();
  const resolveFiles = new Set<number>();
  const surface = new Set<number>();
  let rustTypesChanged = false;
  const removedIds = new Set<number>();
  const batchHandles = new Set<string>();
  let fileSetChanged = false;
  const changedFileIds = new Set<number>();

  const taken = (h: string) => batchHandles.has(h) || graph.stmt("SELECT 1 FROM symbols WHERE handle = ?").get(h) !== null;
  const ftsInsert = graph.stmt("INSERT INTO symbols_fts (rowid, name, qualname, path, doc) VALUES (?, ?, ?, ?, ?)");
  const ftsDelete = graph.stmt("DELETE FROM symbols_fts WHERE rowid = ?");

  // -- removed files
  for (const path of b.removedPaths) {
    const ex = b.existing.get(path)!;
    fileSetChanged = true;
    b.stats.removed++;
    removedIds.add(ex.id);
    for (const r of graph.stmt<{ file_id: number }, [number]>("SELECT DISTINCT file_id FROM imports WHERE target_file_id = ?").all(ex.id)) resolveFiles.add(r.file_id);
    for (const s of graph.stmt<{ handle: string; name: string; qualname: string; kind: string; body_hash: string }, [number]>("SELECT handle, name, qualname, kind, body_hash FROM symbols WHERE file_id = ?").all(ex.id)) {
      if (s.kind === "module") continue;
      dirtyNames.add(s.name);
      removedSyms.push({ handle: s.handle, path, qualname: s.qualname, kind: s.kind, bodyHash: s.body_hash });
    }
    graph.stmt("DELETE FROM symbols_fts WHERE rowid IN (SELECT id FROM symbols WHERE file_id = ?)").run(ex.id);
    graph.stmt("DELETE FROM files WHERE id = ?").run(ex.id);
  }

  // -- new and changed files
  const upInsertFile = graph.stmt("INSERT INTO files (path, lang, hash, size, mtime_ms, loc, epoch, entry, is_test) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
  const upUpdateFile = graph.stmt("UPDATE files SET lang = ?, hash = ?, size = ?, mtime_ms = ?, loc = ?, epoch = ?, entry = ?, is_test = ? WHERE id = ?");
  const insSym = graph.stmt(
    `INSERT INTO symbols (file_id, parent_id, handle, name, qualname, kind, start_line, end_line, start_byte, end_byte, signature, doc, exported, complexity, sig_hash, body_hash, epoch)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const updSym = graph.stmt(
    `UPDATE symbols SET parent_id = ?, start_line = ?, end_line = ?, start_byte = ?, end_byte = ?, signature = ?, doc = ?, exported = ?,
       complexity = ?, sig_hash = ?, body_hash = ?, epoch = ? WHERE id = ?`,
  );
  const insRef = graph.stmt("INSERT INTO refs (file_id, from_symbol_id, name, member_of, kind, line, import_source) VALUES (?, ?, ?, ?, ?, ?, ?)");
  const insLocal = graph.stmt("INSERT INTO locals (file_id, scope_id, name, type_name) VALUES (?, ?, ?, ?)");
  const insImport = graph.stmt("INSERT INTO imports (file_id, source, imported, local, kind, type_only, line) VALUES (?, ?, ?, ?, ?, ?, ?)");
  const insExport = graph.stmt("INSERT INTO exports (file_id, exported, local, line) VALUES (?, ?, ?, ?)");
  const delDocMeta = graph.stmt("DELETE FROM doc_meta WHERE file_id = ?");
  const delDocLinks = graph.stmt("DELETE FROM doc_links WHERE file_id = ?");
  const insDocMeta = graph.stmt("INSERT INTO doc_meta (file_id, title, description, owner, status, covers) VALUES (?, ?, ?, ?, ?, ?)");
  const insDocLink = graph.stmt("INSERT INTO doc_links (file_id, path, symbol, confidence, line) VALUES (?, ?, ?, ?, ?)");
  const oldSyms = graph.stmt<OldSym, [number]>(
    "SELECT id, handle, name, qualname, kind, sig_hash, body_hash, signature, doc, exported, epoch FROM symbols WHERE file_id = ? ORDER BY start_byte, id",
  );
  const oldImports = graph.stmt<{ source: string; imported: string; local: string | null; kind: string }, [number]>("SELECT source, imported, local, kind FROM imports WHERE file_id = ? ORDER BY id");
  const oldExports = graph.stmt<{ exported: string; local: string }, [number]>("SELECT exported, local FROM exports WHERE file_id = ? ORDER BY rowid");

  for (const w of b.work) {
    const r = b.results.get(w.path)!;
    const ex = b.existing.get(w.path);
    const lang = r.lang ?? "";
    let fileId: number;
    if (ex) {
      fileId = ex.id;
      upUpdateFile.run(lang, r.hash || w.hash, w.size, w.mtime, r.loc, epoch, r.entry ? 1 : 0, b.isTest(w.path) ? 1 : 0, fileId);
      b.stats.updated++;
    } else {
      fileId = Number(upInsertFile.run(w.path, lang, r.hash || w.hash, w.size, w.mtime, r.loc, epoch, r.entry ? 1 : 0, b.isTest(w.path) ? 1 : 0).lastInsertRowid);
      fileSetChanged = true;
      b.stats.added++;
    }
    graph.stmt("UPDATE files SET parse_status = ? WHERE id = ?").run(r.status, fileId);
    changedFileIds.add(fileId);
    resolveFiles.add(fileId);

    // What a document claims about itself, and the paths it points at (docs/documents.md).
    delDocMeta.run(fileId);
    delDocLinks.run(fileId);
    if (r.doc) insDocMeta.run(fileId, r.doc.title, r.doc.description, r.doc.owner, r.doc.status, r.doc.covers.join("\n"));
    for (const l of r.docLinks ?? []) insDocLink.run(fileId, l.path, l.symbol, l.confidence, l.line);

    // Symbols: match by identity, update in place (ids and incoming edges survive), insert, delete.
    const olds = ex ? oldSyms.all(fileId) : [];
    const oldKeys = identityKeys(olds.map((o, i) => ({ qualname: o.qualname, kind: o.kind, startByte: i })));
    const oldByKey = new Map<string, OldSym>();
    olds.forEach((o, i) => oldByKey.set(oldKeys[i]!, o));
    const newKeys = identityKeys(r.symbols);
    const ids: number[] = new Array(r.symbols.length);
    for (let i = 0; i < r.symbols.length; i++) {
      const s = r.symbols[i]!;
      const parentId = s.parent !== null && s.parent < i ? ids[s.parent]! : null;
      const old = oldByKey.get(newKeys[i]!);
      if (old) {
        oldByKey.delete(newKeys[i]!);
        ids[i] = old.id;
        const sigChanged = old.sig_hash !== s.sigHash;
        const bodyChanged = old.body_hash !== s.bodyHash;
        const docChanged = old.doc !== s.doc;
        updSym.run(parentId, s.startLine, s.endLine, s.startByte, s.endByte, s.signature, s.doc, s.exported ? 1 : 0, s.complexity, s.sigHash, s.bodyHash, sigChanged || bodyChanged || docChanged ? epoch : old.epoch, old.id);
        if (docChanged) {
          ftsDelete.run(old.id);
          ftsInsert.run(old.id, s.name, s.qualname, w.path, s.doc.slice(0, DOC_FTS_MAX));
        }
        if ((old.exported === 1) !== s.exported) surface.add(fileId);
        // Rust receiver chains read field types (struct bodies) and return types (signatures) across files.
        if (w.path.endsWith(".rs") && (sigChanged || (bodyChanged && RUST_TYPE_KINDS.has(s.kind)))) rustTypesChanged = true;
        if (s.kind !== "module") {
          if (sigChanged) feedRows.push({ handle: old.handle, path: w.path, kind: "signature", detail: `${old.signature} → ${s.signature}` });
          else if (bodyChanged) feedRows.push({ handle: old.handle, path: w.path, kind: "body", detail: "" });
        }
      } else {
        const overload = Number(newKeys[i]!.slice(newKeys[i]!.lastIndexOf("\0") + 1));
        const handle = freshHandle(w.path, s.qualname, s.kind, overload, taken);
        batchHandles.add(handle);
        ids[i] = Number(
          insSym.run(fileId, parentId, handle, s.name, s.qualname, s.kind, s.startLine, s.endLine, s.startByte, s.endByte, s.signature, s.doc, s.exported ? 1 : 0, s.complexity, s.sigHash, s.bodyHash, epoch).lastInsertRowid,
        );
        ftsInsert.run(ids[i]!, s.name, s.qualname, w.path, s.doc.slice(0, DOC_FTS_MAX));
        if (s.kind !== "module") {
          dirtyNames.add(s.name);
          surface.add(fileId);
          if (w.path.endsWith(".rs")) rustTypesChanged = true;
          addedSyms.push({ handle, path: w.path, qualname: s.qualname, kind: s.kind, bodyHash: s.bodyHash });
          feedRows.push({ handle, path: w.path, kind: "added", detail: s.signature });
        }
      }
    }
    for (const gone of oldByKey.values()) {
      ftsDelete.run(gone.id);
      graph.stmt("DELETE FROM symbols WHERE id = ?").run(gone.id);
      if (gone.kind !== "module") {
        dirtyNames.add(gone.name);
        surface.add(fileId);
        if (w.path.endsWith(".rs")) rustTypesChanged = true;
        removedSyms.push({ handle: gone.handle, path: w.path, qualname: gone.qualname, kind: gone.kind, bodyHash: gone.body_hash });
      }
    }

    // Refs, imports and exports are replaced wholesale.
    const flat = (imps: { source: string; imported: string; local: string | null; kind: string }[], exps: { exported: string; local: string }[]) => JSON.stringify([imps, exps]);
    const newImports: { source: string; imported: string; local: string | null; kind: string; typeOnly: boolean; line: number }[] = [];
    for (const imp of r.imports) {
      if (imp.bindings.length === 0) newImports.push({ source: imp.source, imported: "", local: null, kind: imp.kind, typeOnly: imp.typeOnly, line: imp.line });
      for (const bd of imp.bindings) newImports.push({ source: imp.source, imported: bd.imported, local: bd.local, kind: imp.kind, typeOnly: imp.typeOnly, line: imp.line });
    }
    if (ex) {
      const before = flat(oldImports.all(fileId), oldExports.all(fileId));
      const after = flat(newImports.map(({ source, imported, local, kind }) => ({ source, imported, local, kind })), r.exports.map((e) => ({ exported: e.exported, local: e.local })));
      if (before !== after) surface.add(fileId);
    }
    graph.stmt("DELETE FROM refs WHERE file_id = ?").run(fileId);
    graph.stmt("DELETE FROM locals WHERE file_id = ?").run(fileId);
    graph.stmt("DELETE FROM imports WHERE file_id = ?").run(fileId);
    graph.stmt("DELETE FROM exports WHERE file_id = ?").run(fileId);
    for (const ref of r.refs) insRef.run(fileId, ids[ref.from] ?? ids[0]!, ref.name, ref.memberOf, ref.kind, ref.line, ref.importSource);
    for (const l of r.locals) insLocal.run(fileId, ids[l.from] ?? ids[0]!, l.name, l.type);
    for (const i of newImports) insImport.run(fileId, i.source, i.imported, i.local, i.kind, i.typeOnly ? 1 : 0, i.line);
    for (const e of r.exports) insExport.run(fileId, e.exported, e.local, e.line);
  }

  // -- moved: a removed and an added symbol with the same body
  const movedFrom = new Map<string, SnapSym[]>();
  for (const s of removedSyms) {
    if (!s.bodyHash) continue;
    const key = `${s.kind}\0${s.bodyHash}`;
    const list = movedFrom.get(key);
    if (list) list.push(s);
    else movedFrom.set(key, [s]);
  }
  const movedHandles = new Set<string>();
  for (const a of addedSyms) {
    const from = movedFrom.get(`${a.kind}\0${a.bodyHash}`)?.shift();
    if (!from) continue;
    movedHandles.add(a.handle);
    movedHandles.add(from.handle);
    feedRows.push({ handle: a.handle, path: a.path, kind: "moved", detail: `${from.handle} ${from.path}#${from.qualname}` });
  }

  // -- which refs to (re)resolve
  const allFileIds = (): number[] => graph.stmt<{ id: number }, []>("SELECT id FROM files").all().map((r) => r.id);
  const resolver0Ctx = Resolver.contextText(graph);
  const ctxHash = Bun.hash(`${b.cfgText}\0${resolver0Ctx}`).toString(36);
  const ctxChanged = graph.getMeta("resolve_ctx") !== ctxHash;
  graph.setMeta("resolve_ctx", ctxHash);
  const everything = b.cold || b.force || ctxChanged;
  if (ctxChanged && !b.cold) {
    // is_test flags depend on sgx.json: recompute them for every file.
    const upTest = graph.stmt("UPDATE files SET is_test = ? WHERE id = ?");
    for (const f of graph.stmt<{ id: number; path: string }, []>("SELECT id, path FROM files").all()) upTest.run(b.isTest(f.path) ? 1 : 0, f.id);
  }
  if (everything) for (const id of allFileIds()) resolveFiles.add(id);

  const resolver = new Resolver(graph);
  const symbolsToResolve = new Set<number>();
  if (!everything) {
    for (const fileId of surface) {
      for (const r of graph.stmt<{ file_id: number }, [number]>("SELECT DISTINCT file_id FROM imports WHERE target_file_id = ?").all(fileId)) resolveFiles.add(r.file_id);
    }
    if (fileSetChanged) {
      // Imports that resolved to nothing may resolve now that files came or went.
      const rows = graph.stmt<{ file_id: number; lang: string; source: string }, []>(
        "SELECT DISTINCT i.file_id, f.lang, i.source FROM imports i JOIN files f ON f.id = i.file_id WHERE i.target_file_id IS NULL",
      ).all();
      for (const r of rows) {
        if (resolveFiles.has(r.file_id)) continue;
        const family = languageMeta(r.lang)?.resolver ?? "ecma";
        const local = r.source.startsWith(".") || r.source.startsWith("/") || family !== "ecma" || resolver.modules.hasAliases;
        if (local) resolveFiles.add(r.file_id);
      }
    }
    const byName = graph.stmt<{ from_symbol_id: number; file_id: number }, [string]>(REFS_NAMING);
    for (const name of dirtyNames) for (const r of byName.all(name)) if (!resolveFiles.has(r.file_id)) symbolsToResolve.add(r.from_symbol_id);
    if (rustTypesChanged) {
      // A chain (`self.0.data.lake`) never names the struct whose field it reads, so dirtyNames misses it.
      const chains = graph.stmt<{ from_symbol_id: number; file_id: number }, []>(
        `SELECT r.from_symbol_id, r.file_id FROM files f CROSS JOIN refs r ON r.file_id = f.id
         WHERE f.lang = 'rust' AND r.kind = 'call' AND +r.from_symbol_id IS NOT NULL AND r.member_of GLOB '*[.(?]*'
         UNION
         SELECT r.from_symbol_id, r.file_id FROM locals l CROSS JOIN refs r ON r.member_of = l.name AND r.file_id = l.file_id
         WHERE l.type_name GLOB '=*' AND +r.from_symbol_id IS NOT NULL`,
      );
      for (const r of chains.all()) if (!resolveFiles.has(r.file_id)) symbolsToResolve.add(r.from_symbol_id);
    }
  }
  for (const id of removedIds) resolveFiles.delete(id);

  // `tests` and `documents` edges are owned by their own passes, not by ref resolution.
  const delOut = graph.stmt("DELETE FROM edges WHERE src = ? AND kind NOT IN ('tests', 'documents')");
  const delOutFile = graph.stmt("DELETE FROM edges WHERE src IN (SELECT id FROM symbols WHERE file_id = ?) AND kind NOT IN ('tests', 'documents')");
  const insEdge = graph.stmt("INSERT INTO edges (src, dst, kind, confidence, line) VALUES (?, ?, ?, ?, ?)");
  const setTarget = graph.stmt("UPDATE imports SET target_file_id = ? WHERE id = ?");
  const touched = new Set<number>();
  const impRows = graph.stmt<{ id: number; source: string; target_file_id: number | null }, [number]>("SELECT id, source, target_file_id FROM imports WHERE file_id = ?");
  const fileInfo = graph.stmt<{ path: string; lang: string }, [number]>("SELECT path, lang FROM files WHERE id = ?");

  for (const fileId of resolveFiles) {
    const info = fileInfo.get(fileId);
    if (!info) continue;
    for (const im of impRows.all(fileId)) {
      const t = info.lang === "go" ? [] : resolver.modules.resolve(info.path, info.lang, im.source);
      const target = t[0] ?? null;
      if (target !== im.target_file_id) setTarget.run(target, im.id);
    }
    delOutFile.run(fileId);
    const refs = resolver.refsOfFile(fileId);
    for (const e of resolver.resolve(refs)) insEdge.run(e.src, e.dst, e.kind, e.confidence, e.line);
    for (const r of refs) touched.add(r.from_symbol_id);
  }
  for (const symId of symbolsToResolve) {
    delOut.run(symId);
    for (const e of resolver.resolve(resolver.refsOfSymbol(symId))) insEdge.run(e.src, e.dst, e.kind, e.confidence, e.line);
    touched.add(symId);
  }

  // -- tests and documents edges
  refreshTestEdges(graph, everything ? null : { files: changedFileIds, touched });
  refreshDocumentEdges(graph, everything ? null : { files: changedFileIds, fileSetChanged });
  linkFrameworkRoutes(graph, everything ? undefined : changedFileIds);

  // -- change feed, epoch
  if (b.feed) {
    const ins = graph.stmt("INSERT INTO changes (epoch, ts, handle, path, kind, detail) VALUES (?, ?, ?, ?, ?, ?)");
    for (const row of feedRows) {
      // Moved symbols are reported once as `moved`, not as added plus removed.
      if (row.kind === "added" && movedHandles.has(row.handle)) continue;
      ins.run(epoch, ts, row.handle, row.path, row.kind, row.detail);
      b.stats.feed++;
    }
    for (const s of removedSyms) {
      if (movedHandles.has(s.handle)) continue;
      ins.run(epoch, ts, s.handle, s.path, "removed", `${s.qualname}`);
      b.stats.feed++;
    }
  }
  graph.setMeta("epoch", String(epoch));

  // -- history: graph size at this epoch (`cold` marks the initial full index)
  const size = (sql: string) => graph.stmt<{ n: number }, []>(sql).get()!.n;
  graph.stmt("INSERT OR REPLACE INTO history (epoch, ts, files, symbols, edges, cold) VALUES (?, ?, ?, ?, ?, ?)").run(
    epoch,
    ts,
    size("SELECT count(*) AS n FROM files"),
    size("SELECT count(*) AS n FROM symbols WHERE kind != 'module'"),
    size("SELECT count(*) AS n FROM edges"),
    b.cold ? 1 : 0,
  );
  graph.stmt("DELETE FROM history WHERE epoch <= ?").run(epoch - HISTORY_KEEP);
}

/**
 * `tests` edges (docs/spec.md §3): a test file's module symbol -> every non-test symbol reached
 * through calls/references within 3 hops of any symbol in that test file; confidence is the
 * weakest link on the path. `scope` null recomputes every test file; otherwise only the test
 * files that changed or that reach a re-resolved symbol.
 */
function refreshTestEdges(graph: Graph, scope: { files: Set<number>; touched: Set<number> } | null): void {
  const tests = graph.stmt<{ id: number; path: string }, []>("SELECT id, path FROM files WHERE is_test = 1").all();
  const testIds = new Set(tests.map((t) => t.id));
  let dirty: Set<number>;
  if (scope === null) dirty = testIds;
  else {
    dirty = new Set([...scope.files].filter((f) => testIds.has(f)));
    // Reverse BFS from re-resolved symbols to the test files that reach them.
    const rev = graph.stmt<{ src: number; file_id: number }, [number]>(
      "SELECT e.src, s.file_id FROM edges e JOIN symbols s ON s.id = e.src WHERE e.dst = ? AND e.kind IN ('calls', 'references')",
    );
    let frontier = [...scope.touched];
    const seen = new Set(frontier);
    for (let hop = 0; hop < TEST_HOPS && frontier.length > 0; hop++) {
      const next: number[] = [];
      for (const id of frontier) {
        for (const r of rev.all(id)) {
          if (testIds.has(r.file_id)) dirty.add(r.file_id);
          if (!seen.has(r.src)) {
            seen.add(r.src);
            next.push(r.src);
          }
        }
      }
      frontier = next;
    }
    // A touched symbol may itself sit in a test file.
    if (scope.touched.size > 0) {
      const fileOf = graph.stmt<{ file_id: number }, [number]>("SELECT file_id FROM symbols WHERE id = ?");
      for (const id of scope.touched) {
        const f = fileOf.get(id)?.file_id;
        if (f !== undefined && testIds.has(f)) dirty.add(f);
      }
    }
  }
  if (dirty.size === 0) return;

  const del = graph.stmt("DELETE FROM edges WHERE src = ? AND kind = 'tests'");
  const ins = graph.stmt("INSERT INTO edges (src, dst, kind, confidence, line) VALUES (?, ?, 'tests', ?, 0)");
  const symsOf = graph.stmt<{ id: number; kind: string }, [number]>("SELECT id, kind FROM symbols WHERE file_id = ?");
  const out = graph.stmt<{ dst: number; confidence: number }, [number]>("SELECT dst, confidence FROM edges WHERE src = ? AND kind IN ('calls', 'references')");
  const fileOf = graph.stmt<{ file_id: number }, [number]>("SELECT file_id FROM symbols WHERE id = ?");
  const fileCache = new Map<number, number>();
  const fileIdOf = (id: number): number => {
    let f = fileCache.get(id);
    if (f === undefined) {
      f = fileOf.get(id)?.file_id ?? -1;
      fileCache.set(id, f);
    }
    return f;
  };

  for (const fileId of [...dirty].sort((a, b) => a - b)) {
    const syms = symsOf.all(fileId);
    const moduleId = syms.find((s) => s.kind === "module")?.id;
    if (moduleId === undefined) continue;
    del.run(moduleId);
    const best = new Map<number, number>(syms.map((s) => [s.id, 1]));
    let frontier = syms.map((s) => s.id);
    const reached = new Map<number, number>();
    for (let hop = 0; hop < TEST_HOPS && frontier.length > 0; hop++) {
      const next: number[] = [];
      for (const id of frontier) {
        const conf = best.get(id)!;
        for (const e of out.all(id)) {
          const c = Math.min(conf, e.confidence);
          if (c <= (best.get(e.dst) ?? 0)) continue;
          best.set(e.dst, c);
          next.push(e.dst);
          if (!testIds.has(fileIdOf(e.dst))) reached.set(e.dst, c);
        }
      }
      frontier = next;
    }
    for (const [dst, c] of [...reached].sort((a, b) => a[0] - b[0])) ins.run(moduleId, dst, c);
  }
}
