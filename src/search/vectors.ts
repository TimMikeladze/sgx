/**
 * Local embeddings for search (docs/v2/agent-speed.md). A small ONNX model, run in-process with
 * onnxruntime-node, no service and no API key. The runtime and the tokenizer are optional
 * dependencies, imported only when vectors are built or a question is embedded; without them (or in
 * the compiled binary) search is keywords only. Vectors are made by `sgx index` and the MCP server's
 * background pass, never by a hook; the prompt hook embeds only the request, and only when the model
 * is already on disk.
 */
import { createHash } from "node:crypto";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { applyPragmas, sharedDir, type Graph } from "../db/graph.ts";
import { IndexBusyError, withFileLock } from "../index/lock.ts";
import { graphWrite } from "../index/remote.ts";

export interface Embedder {
  /** Stored with the vectors; a different model embeds every text again (the old model's rows are pruned once unused). */
  readonly model: string;
  embed(texts: string[], as: "query" | "doc"): Promise<Float32Array[]>;
}

/** Snowflake arctic-embed-xs, int8: 23 MB, 384 dimensions, Apache-2.0. Pinned to a revision and checked by hash. */
export const MODEL = {
  repo: "Snowflake/snowflake-arctic-embed-xs",
  revision: "d8c86521100d3556476a063fc2342036d45c106f",
  files: {
    "onnx/model_quantized.onnx": "e6aa5e656466a73d7c3111e9a3378bd13e5b93af30eaac2b3f13fd56692589a1",
    "tokenizer.json": "91f1def9b9391fdabe028cd3f3fcc4efd34e5d1f08c3bf2de513ebb5911a1854",
    "tokenizer_config.json": "9ca59277519f6e3692c8685e26b94d4afca2d5438deff66483db495e48735810",
  } as Record<string, string>,
  /** arctic-embed reads the [CLS] vector and wants this before a query, nothing before a passage. */
  queryPrefix: "Represent this sentence for searching relevant passages: ",
  maxTokens: 192,
  bytes: 23_686_074,
};
export const MODEL_ID = `${MODEL.repo}@${MODEL.revision.slice(0, 7)}`;

/** `$SGX_MODEL_DIR`, else `$XDG_CACHE_HOME/sgx/models`, else `~/.cache/sgx/models`. */
export function modelDir(env: Record<string, string | undefined> = process.env): string {
  if (env.SGX_MODEL_DIR) return env.SGX_MODEL_DIR;
  return join(env.XDG_CACHE_HOME || join(homedir(), ".cache"), "sgx", "models", MODEL.repo);
}

/** Whether vectors are wanted: on unless `SGX_VECTORS=0` or sgx.json says `"vectors": false`. */
export function vectorsEnabled(root: string, env: Record<string, string | undefined> = process.env): boolean {
  if (env.SGX_VECTORS === "0" || env.SGX_VECTORS === "off") return false;
  try {
    return JSON.parse(readFileSync(join(root, "sgx.json"), "utf8"))?.vectors !== false;
  } catch {
    return true;
  }
}

const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

/**
 * The model files, downloaded once from Hugging Face at the pinned revision when `download` is set.
 * Returns the directory, or null when the files are missing and may not be fetched, or a fetch failed.
 */
export async function ensureModel(opts: { download?: boolean; log?: (msg: string) => void } = {}): Promise<string | null> {
  const dir = modelDir();
  const missing = Object.keys(MODEL.files).filter((f) => !existsSync(join(dir, f)));
  if (!missing.length) return dir;
  if (!opts.download) return null;
  opts.log?.(`downloading ${MODEL.repo} (${Math.round(MODEL.bytes / 1e6)} MB) to ${dir}`);
  try {
    for (const f of missing) {
      const res = await fetch(`https://huggingface.co/${MODEL.repo}/resolve/${MODEL.revision}/${f}`, { headers: { "user-agent": "sgx" } });
      if (!res.ok) throw new Error(`${f}: HTTP ${res.status}`);
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (sha256(bytes) !== MODEL.files[f]) throw new Error(`${f}: checksum mismatch`);
      const out = join(dir, f);
      mkdirSync(join(out, ".."), { recursive: true });
      writeFileSync(`${out}.part`, bytes);
      renameSync(`${out}.part`, out);
    }
    return dir;
  } catch (e) {
    opts.log?.(`could not download the model (${(e as Error).message}); search uses keywords only`);
    return null;
  }
}

/** Optional dependencies, by a name the bundler can't follow, so the compiled binary doesn't try to embed them. */
const optional = (name: string): Promise<any> => import(name);

let cached: Promise<Embedder | null> | undefined;
/** onnxruntime-node was imported in this process. */
let runtimeLoaded = false;

/**
 * End the process. With onnxruntime-node loaded, Bun can panic during exit ("panic: A C++ exception
 * occurred") when the addon's native destructors run, which turned a finished `sgx index` into a
 * crash and would make a host ignore a hook's output. So output is flushed and the process leaves
 * through libc's `_exit`, which skips those destructors; SQLite's committed writes are already on disk.
 */
export async function exitProcess(code: number): Promise<never> {
  if (runtimeLoaded && typeof Bun !== "undefined") {
    await Promise.all([process.stdout, process.stderr].map((s) => new Promise<void>((r) => s.write("", () => r()))));
    const libc = process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : process.platform === "linux" ? "libc.so.6" : "";
    if (libc) {
      try {
        const { dlopen, FFIType } = await optional("bun:ffi");
        dlopen(libc, { _exit: { args: [FFIType.i32], returns: FFIType.void } }).symbols._exit(code);
      } catch {
        // No FFI here: the ordinary exit below.
      }
    }
  }
  process.exit(code);
}

/** The ONNX embedder, or null when the runtime, the tokenizer or the model isn't there. Loaded once per process. */
export function loadEmbedder(opts: { download?: boolean; log?: (msg: string) => void } = {}): Promise<Embedder | null> {
  if (cached) return cached;
  const attempt = (async (): Promise<Embedder | null> => {
    let ort: any, Tokenizer: any;
    try {
      [ort, { Tokenizer }] = await Promise.all([optional("onnxruntime-node"), optional("@huggingface/tokenizers")]);
      runtimeLoaded = true;
    } catch {
      opts.log?.("onnxruntime-node or @huggingface/tokenizers isn't installed; search uses keywords only");
      return null;
    }
    const dir = await ensureModel(opts);
    if (!dir) return null;
    const tok = new Tokenizer(JSON.parse(readFileSync(join(dir, "tokenizer.json"), "utf8")), JSON.parse(readFileSync(join(dir, "tokenizer_config.json"), "utf8")));
    const session = await ort.InferenceSession.create(join(dir, "onnx/model_quantized.onnx"), { intraOpNumThreads: 4, interOpNumThreads: 1 });
    const run = async (texts: string[]): Promise<Float32Array[]> => {
      const ids: number[][] = texts.map((t) => tok.encode(t).ids.slice(0, MODEL.maxTokens));
      const L = Math.max(1, ...ids.map((x) => x.length));
      const B = texts.length;
      const input = new BigInt64Array(B * L);
      const mask = new BigInt64Array(B * L);
      ids.forEach((x, i) => x.forEach((v, j) => ((input[i * L + j] = BigInt(v)), (mask[i * L + j] = 1n))));
      const feeds: Record<string, unknown> = { input_ids: new ort.Tensor("int64", input, [B, L]), attention_mask: new ort.Tensor("int64", mask, [B, L]) };
      if (session.inputNames.includes("token_type_ids")) feeds.token_type_ids = new ort.Tensor("int64", new BigInt64Array(B * L), [B, L]);
      const out = await session.run(feeds);
      const hidden = out[session.outputNames[0]].data as Float32Array;
      const D = hidden.length / (B * L);
      // [CLS] pooling, then unit length so a dot product is the cosine.
      return Array.from({ length: B }, (_, i) => normalize(hidden.slice(i * L * D, i * L * D + D)));
    };
    return {
      model: MODEL_ID,
      async embed(texts, as) {
        const prefixed = as === "query" ? texts.map((t) => MODEL.queryPrefix + t) : texts;
        // Similar lengths batched together waste less on padding.
        const order = prefixed.map((_, i) => i).sort((a, b) => prefixed[a]!.length - prefixed[b]!.length);
        const out: Float32Array[] = new Array(texts.length);
        for (let i = 0; i < order.length; i += 32) {
          const batch = order.slice(i, i + 32);
          const vecs = await run(batch.map((j) => prefixed[j]!));
          batch.forEach((j, k) => (out[j] = vecs[k]!));
        }
        return out;
      },
    };
  })().catch((e) => {
    opts.log?.(`the embedding model didn't load (${(e as Error).message}); search uses keywords only`);
    return null;
  });
  cached = attempt;
  return attempt;
}

/** For tests: forget the loaded embedder. */
export function resetEmbedder(): void {
  cached = undefined;
}

export function normalize(v: Float32Array): Float32Array {
  let s = 0;
  for (const x of v) s += x * x;
  const n = Math.sqrt(s) || 1;
  for (let i = 0; i < v.length; i++) v[i]! /= n;
  return v;
}

/** `sgx/vectors.db` in the common git directory: one vector store for every checkout of the repository (docs/v2/shared-vectors.md). */
export function vectorStorePath(root: string): string {
  return join(sharedDir(root), "vectors.db");
}

/** A rowid table, so a 1.5 KB vector stays in its leaf page; keyed `WITHOUT ROWID` it spilled onto a 4 KB overflow page each. */
const STORE_SCHEMA = `
CREATE TABLE IF NOT EXISTS vectors (
  id    INTEGER PRIMARY KEY,
  model TEXT NOT NULL,
  hash  TEXT NOT NULL,
  vec   BLOB NOT NULL,
  seen  INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS vectors_key ON vectors(model, hash);
CREATE INDEX IF NOT EXISTS vectors_seen ON vectors(seen);
`;

/** A row no checkout has used for this many days is deleted: removed worktrees, old models. */
export const PRUNE_DAYS = 30;
const DAY_MS = 86_400_000;

interface Store {
  path: string;
  db: Database;
  /** Commits made through this connection; `data_version` only counts other connections'. */
  wrote: number;
  hashes?: { key: string; set: Set<string> };
}
const stores = new Map<string, Store>();

/**
 * The repository's vector store, one connection per process. Its own connection, not `ATTACH`ed to
 * the graph: `graph.tx` begins immediate, and an attached store would make one worktree's index pass
 * wait on another's. With `create` false, null when no checkout has made it yet (the hook never does).
 */
function openStore(root: string, create = true): Store | null {
  const path = vectorStorePath(root);
  const open = stores.get(path);
  if (open && existsSync(path)) return open;
  if (open) {
    open.db.close();
    stores.delete(path);
  }
  if (!create && !existsSync(path)) return null;
  mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path, { create: true, strict: true });
  applyPragmas(db);
  db.transaction(() => db.exec(STORE_SCHEMA)).immediate();
  const store: Store = { path, db, wrote: 0 };
  stores.set(path, store);
  return store;
}

/** Changes whenever any process commits to the store. */
function storeVersion(s: Store): string {
  return `${s.db.query<{ data_version: number }, []>("PRAGMA data_version").get()!.data_version}:${s.wrote}`;
}

const today = (): number => Math.floor(Date.now() / DAY_MS);
/** The model this checkout's vectors were made with: the last one `refreshVectors` ran. */
const searchModel = (graph: Graph): string => graph.getMeta("vectors_model") ?? MODEL_ID;
const blob = (v: Float32Array): Uint8Array => new Uint8Array(v.buffer, v.byteOffset, v.byteLength);

/**
 * Copy the WAL into the store and truncate it. SQLite's own checkpoint leaves the WAL file at its
 * largest, which for the store is the size of everything one refresh wrote. Skipped while another
 * process is reading.
 */
function checkpoint(s: Store): void {
  try {
    s.db.run("PRAGMA wal_checkpoint(TRUNCATE)");
  } catch {
    // Busy: the next refresh truncates it.
  }
}

/** The text of each hash in `missing`, read from the search rows: by hash for a few, in one pass for many. */
function textsFor(graph: Graph, missing: Set<string>): { hash: string; vtext: string }[] {
  if (!missing.size) return [];
  const out = new Map<string, string>();
  if (missing.size <= 500) {
    const list = [...missing];
    for (const r of graph
      .stmt<{ hash: string; vtext: string }, string[]>(`SELECT vtext_hash AS hash, vtext FROM search_docs WHERE vtext_hash IN (${list.map(() => "?").join(",")})`)
      .all(...list)) out.set(r.hash, r.vtext);
  } else {
    for (const r of graph.stmt<{ hash: string; vtext: string }, []>("SELECT vtext_hash AS hash, vtext FROM search_docs").iterate()) {
      if (missing.has(r.hash) && !out.has(r.hash)) out.set(r.hash, r.vtext);
    }
  }
  return [...out].map(([hash, vtext]) => ({ hash, vtext }));
}

/**
 * Copy the vectors an older index keeps in its own `search_vectors` into the store, leaving that index
 * as it is (it belongs to another checkout). Used when a new worktree is seeded from it, so the copy
 * doesn't have to embed them again.
 */
export function storeVectorsFrom(root: string, source: Database): number {
  const model = source.query<{ value: string }, []>("SELECT value FROM meta WHERE key = 'vectors_model'").get()?.value;
  if (!model || !source.query("SELECT 1 FROM search_vectors LIMIT 1").get()) return 0;
  const s = openStore(root)!;
  return copyVectors(s, model, today(), source.query<{ text_hash: string; vec: Uint8Array }, []>("SELECT text_hash, vec FROM search_vectors").iterate());
}

/** Insert `(text_hash, vec)` rows the store doesn't have, 2,000 to a transaction so its WAL holds one batch. */
function copyVectors(s: Store, model: string, day: number, rows: Iterable<{ text_hash: string; vec: Uint8Array }>): number {
  const put = s.db.query("INSERT INTO vectors (model, hash, vec, seen) VALUES (?, ?, ?, ?) ON CONFLICT(model, hash) DO NOTHING");
  let moved = 0;
  let batch: { text_hash: string; vec: Uint8Array }[] = [];
  const flush = () => {
    s.db.transaction(() => batch.forEach((r) => (moved += put.run(model, r.text_hash, r.vec, day).changes))).immediate();
    batch = [];
    checkpoint(s);
  };
  for (const r of rows) {
    batch.push(r);
    if (batch.length >= 2000) flush();
  }
  if (batch.length) flush();
  s.wrote++;
  return moved;
}

/** Move vectors an older index kept in its own `search_vectors` into the store, so they aren't made again. */
async function importOwnVectors(graph: Graph, s: Store, model: string | undefined, day: number): Promise<number> {
  if (!graph.stmt<{ n: number }, []>("SELECT count(*) AS n FROM (SELECT 1 FROM search_vectors LIMIT 1)").get()!.n) return 0;
  let moved = 0;
  if (model) moved = copyVectors(s, model, day, graph.stmt<{ text_hash: string; vec: Uint8Array }, []>("SELECT text_hash, vec FROM search_vectors").iterate());
  // Not awaited: on a server it queues behind the worker's pass. Until it lands the next refresh
  // copies the same rows again, which the store ignores.
  void graphWrite(graph, "DELETE FROM search_vectors").catch(() => {});
  return moved;
}

/** Store rows for these hashes, read through the `(model, hash)` index, 500 to a query. */
function existing(s: Store, model: string, hashes: string[]): Set<string> {
  const out = new Set<string>();
  for (let i = 0; i < hashes.length; i += 500) {
    const part = hashes.slice(i, i + 500);
    for (const r of s.db.query<{ hash: string }, string[]>(`SELECT hash FROM vectors WHERE model = ? AND hash IN (${part.map(() => "?").join(",")})`).all(model, ...part)) out.add(r.hash);
  }
  return out;
}

/**
 * Embed the search texts the repository's store has no vector for. The store is keyed by model and
 * the hash of the text embedded, so a text embedded in any checkout of the repository is not embedded
 * again in another, and an edit re-embeds only the symbols whose text changed. One process embeds
 * at a time (`vectors.lock` beside the store); one that waited re-reads the store and embeds what is
 * still missing. `waitMs` 0 gives up at once with an SGX_INDEX_BUSY error. With a view in memory
 * (a server that answered `find`), what is missing comes from the view instead of a scan.
 */
export async function refreshVectors(graph: Graph, embedder: Embedder, opts: { batch?: number; waitMs?: number } = {}): Promise<{ embedded: number; pruned: number }> {
  const s = openStore(graph.root)!;
  const lock = join(dirname(s.path), "vectors.lock");
  return withFileLock(lock, async () => {
    const day = today();
    const model = embedder.model;
    await importOwnVectors(graph, s, graph.getMeta("vectors_model"), day);
    // The meta writes aren't awaited: on a server they run on the index worker, behind whatever pass
    // it is running, and a `find` top-up must not wait for that. Until vectors_model lands the view
    // keeps the old model and this refresh takes the scan path below.
    if (graph.getMeta("vectors_model") !== model) void graphWrite(graph, "INSERT OR REPLACE INTO meta (key, value) VALUES ('vectors_model', ?)", [model]).catch(() => {});
    const view = views.has(graph.dbPath) ? syncView(graph) : null;
    // Under the lock the store is current: whatever another embedder stored is read now, not up to
    // a minute later, so it isn't embedded twice.
    if (view && view.missing.size) recheckMissing(view, s);
    let missing: string[];
    let all: () => string[];
    if (view && view.model === model) {
      missing = [...view.missing.keys()];
      all = () => [...new Set(view.hashes.filter((h): h is string => h !== null))];
    } else {
      const hashes = graph.stmt<{ hash: string }, []>("SELECT DISTINCT vtext_hash AS hash FROM search_docs").all().map((r) => r.hash);
      const have = existing(s, model, hashes);
      missing = hashes.filter((h) => !have.has(h));
      all = () => hashes;
    }
    const todo = textsFor(graph, new Set(missing));
    const put = s.db.query("INSERT INTO vectors (model, hash, vec, seen) VALUES (?, ?, ?, ?) ON CONFLICT(model, hash) DO UPDATE SET vec = excluded.vec, seen = excluded.seen");
    const size = opts.batch ?? 256;
    for (let i = 0; i < todo.length; i += size) {
      const chunk = todo.slice(i, i + size);
      const vecs = await embedder.embed(chunk.map((r) => r.vtext), "doc");
      s.db.transaction(() => chunk.forEach((r, k) => put.run(model, r.hash, blob(vecs[k]!), day))).immediate();
      s.wrote++;
      if (view) chunk.forEach((r, k) => fill(view, r.hash, blob(vecs[k]!)));
      if ((i / size) % 20 === 19) checkpoint(s);
    }
    // Once a day per checkout: mark the rows it uses, then drop what nothing used for PRUNE_DAYS.
    // In chunks that yield, so a server's tool calls get the thread between them.
    let pruned = 0;
    const mark = `${model}:${day}`;
    if (graph.getMeta("vectors_seen") !== mark) {
      const hashes = all();
      for (let i = 0; i < hashes.length; i += 10_000) {
        const block = hashes.slice(i, i + 10_000);
        s.db.transaction(() => {
          for (let j = 0; j < block.length; j += 500) {
            const part = block.slice(j, j + 500);
            s.db.query(`UPDATE vectors SET seen = ? WHERE model = ? AND seen < ? AND hash IN (${part.map(() => "?").join(",")})`).run(day, model, day, ...part);
          }
        }).immediate();
        await Bun.sleep(0);
      }
      pruned = s.db.transaction(() => s.db.query("DELETE FROM vectors WHERE seen < ?").run(day - PRUNE_DAYS).changes).immediate();
      s.wrote++;
      void graphWrite(graph, "INSERT OR REPLACE INTO meta (key, value) VALUES ('vectors_seen', ?)", [mark]).catch(() => {});
    }
    if (todo.length || pruned) checkpoint(s);
    return { embedded: todo.length, pruned };
  }, opts.waitMs ?? 3_600_000, (waited) => new IndexBusyError(dirname(s.path), waited));
}

/**
 * One checkout's vectors in memory (docs/v2/responsive-find.md): a slot per search_docs row, int8
 * with one scale per slot, 388 bytes a row at 384 dimensions instead of 1,536. Patched from
 * `search_files.rev` after each search pass instead of rebuilt.
 */
interface View {
  model: string;
  /** `search_rev` as of the last sync. */
  rev: string;
  /** Store version as of the last check of `missing`. */
  store: string;
  checkedAt: number;
  /** `search_files.rev` per path as of the last sync. */
  files: Map<string, number>;
  byPath: Map<string, number[]>;
  /** search_docs id per slot, -1 for a free slot. */
  ids: Int32Array;
  hashes: (string | null)[];
  has: Uint8Array;
  scale: Float32Array;
  q: Int8Array;
  dims: number;
  /** Slots ever used; free ones are reused first. */
  size: number;
  free: number[];
  live: number;
  withVec: number;
  /** Hashes with no vector yet, and the slots waiting on each. */
  missing: Map<string, number[]>;
}
const views = new Map<string, View>();
/** Above this many missing hashes, another process's writes are re-checked at most once a minute. */
const RECHECK_MANY = 5000;
const RECHECK_MS = 60_000;
/** Patching more than this share of the files costs more than one scan of search_docs. */
const FULL_SHARE = 0.2;

function emptyView(model: string): View {
  const cap = 1024;
  return {
    model, rev: "", store: "", checkedAt: 0, files: new Map(), byPath: new Map(),
    ids: new Int32Array(cap).fill(-1), hashes: [], has: new Uint8Array(cap), scale: new Float32Array(cap), q: new Int8Array(0),
    dims: 0, size: 0, free: [], live: 0, withVec: 0, missing: new Map(),
  };
}

function grow(v: View, need: number): void {
  if (need <= v.ids.length) return;
  const cap = Math.max(need, v.ids.length * 2);
  const ids = new Int32Array(cap).fill(-1);
  ids.set(v.ids);
  const has = new Uint8Array(cap);
  has.set(v.has);
  const scale = new Float32Array(cap);
  scale.set(v.scale);
  if (v.dims) {
    const q = new Int8Array(cap * v.dims);
    q.set(v.q);
    v.q = q;
  }
  Object.assign(v, { ids, has, scale });
}

function addRow(v: View, id: number, path: string, hash: string): void {
  const slot = v.free.pop() ?? v.size++;
  grow(v, slot + 1);
  v.ids[slot] = id;
  v.hashes[slot] = hash;
  v.has[slot] = 0;
  (v.byPath.get(path) ?? v.byPath.set(path, []).get(path)!).push(slot);
  (v.missing.get(hash) ?? v.missing.set(hash, []).get(hash)!).push(slot);
  v.live++;
}

function dropPath(v: View, path: string): void {
  for (const slot of v.byPath.get(path) ?? []) {
    const hash = v.hashes[slot]!;
    if (v.has[slot]) v.withVec--;
    else {
      const waiting = v.missing.get(hash)?.filter((x) => x !== slot);
      if (waiting?.length) v.missing.set(hash, waiting);
      else v.missing.delete(hash);
    }
    v.ids[slot] = -1;
    v.hashes[slot] = null;
    v.has[slot] = 0;
    v.free.push(slot);
    v.live--;
  }
  v.byPath.delete(path);
}

/** Quantize one stored vector (float32 bytes) into `slot`: int8 against the row's largest magnitude. */
function setVec(v: View, slot: number, bytes: Uint8Array): void {
  const f = bytes.byteOffset % 4 === 0 ? new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4) : new Float32Array(bytes.slice().buffer);
  if (!v.dims) {
    v.dims = f.length;
    v.q = new Int8Array(v.ids.length * v.dims);
  }
  if (f.length !== v.dims) return;
  let max = 0;
  for (const x of f) max = Math.max(max, Math.abs(x));
  const scale = max / 127;
  const off = slot * v.dims;
  for (let d = 0; d < v.dims; d++) v.q[off + d] = scale ? Math.round(f[d]! / scale) : 0;
  v.scale[slot] = scale;
  if (!v.has[slot]) {
    v.has[slot] = 1;
    v.withVec++;
  }
}

function fill(v: View, hash: string, bytes: Uint8Array): void {
  const slots = v.missing.get(hash);
  if (!slots) return;
  v.missing.delete(hash);
  for (const slot of slots) setVec(v, slot, bytes);
}

function fetchVectors(v: View, s: Store, hashes: string[]): void {
  for (let i = 0; i < hashes.length; i += 500) {
    const part = hashes.slice(i, i + 500);
    const rows = s.db
      .query<{ hash: string; vec: Uint8Array }, string[]>(`SELECT hash, vec FROM vectors WHERE model = ? AND hash IN (${part.map(() => "?").join(",")})`)
      .all(v.model, ...part);
    for (const r of rows) fill(v, r.hash, r.vec);
  }
}

/** Drop this checkout's view; the next search builds it from scratch. */
export function forgetVectorView(graph: Graph): void {
  views.delete(graph.dbPath);
}

function recheckMissing(v: View, s: Store): void {
  fetchVectors(v, s, [...v.missing.keys()]);
  v.checkedAt = Date.now();
  v.store = storeVersion(s);
}

/** This checkout's view, brought up to date: rows of rebuilt files swapped, new vectors read. */
function syncView(graph: Graph): View {
  const model = searchModel(graph);
  let v = views.get(graph.dbPath);
  const added = new Set<string>();
  // One read snapshot, so a pass the worker commits meanwhile is seen whole or not at all.
  graph.db.transaction(() => {
    const rev = graph.getMeta("search_rev") ?? "0";
    if (v && v.model === model && v.rev === rev) {
      // An sgx from before search_files.rev, still running on this checkout, rewrites rows at rev 0
      // without bumping search_rev, and deletes rows the same way. Patch those until a pass here
      // stamps them (src/search/index.ts).
      const older = graph.stmt<{ path: string }, []>("SELECT path FROM search_files WHERE rev = 0").all().map((r) => r.path);
      const count = graph.stmt<{ n: number }, []>("SELECT count(*) AS n FROM search_files").get()!.n;
      if (count === v.files.size) {
        if (!older.length) return;
        const rows = graph.stmt<{ id: number; hash: string }, [string]>("SELECT id, vtext_hash AS hash FROM search_docs WHERE path = ?");
        for (const p of older) dropPath(v, p);
        for (const p of older) {
          for (const r of rows.all(p)) {
            addRow(v, r.id, p, r.hash);
            added.add(r.hash);
          }
          v.files.set(p, 0);
        }
        return;
      }
    }
    const files = new Map(graph.stmt<{ path: string; rev: number }, []>("SELECT path, rev FROM search_files").all().map((r) => [r.path, r.rev]));
    const same = v && v.model === model ? v : null;
    const changed = same ? [...files].filter(([p, r]) => r === 0 || same.files.get(p) !== r).map(([p]) => p) : [];
    if (!same || changed.length > files.size * FULL_SHARE) {
      v = emptyView(model);
      for (const r of graph.stmt<{ id: number; path: string; hash: string }, []>("SELECT id, path, vtext_hash AS hash FROM search_docs").iterate()) {
        addRow(v, r.id, r.path, r.hash);
        added.add(r.hash);
      }
    } else {
      // Every drop before any add: search_docs reuses rowids.
      for (const p of same.files.keys()) if (!files.has(p)) dropPath(same, p);
      for (const p of changed) dropPath(same, p);
      const rows = graph.stmt<{ id: number; hash: string }, [string]>("SELECT id, vtext_hash AS hash FROM search_docs WHERE path = ?");
      for (const p of changed) {
        for (const r of rows.all(p)) {
          addRow(same, r.id, p, r.hash);
          added.add(r.hash);
        }
      }
    }
    v!.files = files;
    v!.rev = rev;
  })();
  views.set(graph.dbPath, v!);
  const view = v!;
  const s = openStore(graph.root, false);
  if (s) {
    if (added.size) fetchVectors(view, s, [...added].filter((h) => view.missing.has(h)));
    const version = storeVersion(s);
    if (version !== view.store) {
      if (!view.missing.size) view.store = version;
      else if (view.missing.size <= RECHECK_MANY || Date.now() - view.checkedAt >= RECHECK_MS) recheckMissing(view, s);
    }
  }
  return view;
}

/** search_docs ids by cosine similarity to `query` (unit length), best first. Brute force over every vector, the best `limit` kept in a heap. */
export function vectorSearch(graph: Graph, query: Float32Array, limit = 100): number[] {
  if (!openStore(graph.root, false)) return [];
  const v = syncView(graph);
  if (!v.withVec || v.dims !== query.length || limit <= 0) return [];
  const dims = v.dims;
  // Min-heap of the best scores so far.
  const hs = new Float32Array(limit);
  const hi = new Int32Array(limit);
  let n = 0;
  const down = (i: number) => {
    for (;;) {
      const l = 2 * i + 1;
      const r = l + 1;
      let m = i;
      if (l < n && hs[l]! < hs[m]!) m = l;
      if (r < n && hs[r]! < hs[m]!) m = r;
      if (m === i) return;
      [hs[i], hs[m]] = [hs[m]!, hs[i]!];
      [hi[i], hi[m]] = [hi[m]!, hi[i]!];
      i = m;
    }
  };
  for (let slot = 0; slot < v.size; slot++) {
    if (!v.has[slot]) continue;
    let s = 0;
    const off = slot * dims;
    for (let d = 0; d < dims; d++) s += v.q[off + d]! * query[d]!;
    s *= v.scale[slot]!;
    if (n < limit) {
      let i = n++;
      hs[i] = s;
      hi[i] = v.ids[slot]!;
      while (i > 0) {
        const p = (i - 1) >> 1;
        if (hs[p]! <= hs[i]!) break;
        [hs[i], hs[p]] = [hs[p]!, hs[i]!];
        [hi[i], hi[p]] = [hi[p]!, hi[i]!];
        i = p;
      }
    } else if (s > hs[0]!) {
      hs[0] = s;
      hi[0] = v.ids[slot]!;
      down(0);
    }
  }
  return [...Array(n).keys()].sort((a, b) => hs[b]! - hs[a]!).map((i) => hi[i]!);
}

/**
 * Bring the vectors up to date when vectors are on and the runtime loads. `maxStale` caps the work:
 * a question asked in a checkout nobody embedded yet answers from keywords rather than wait for
 * every symbol, and it doesn't wait for another process that is embedding. `view` keeps this
 * checkout's vectors in memory (servers), so later calls patch rather than scan. Returns null when
 * vectors are off or unavailable.
 */
export async function embedIndex(graph: Graph, opts: { download?: boolean; log?: (msg: string) => void; maxStale?: number; view?: boolean } = {}): Promise<{ embedder: Embedder; embedded: number; vectors: number; docs: number } | null> {
  if (!vectorsEnabled(graph.root)) return null;
  const embedder = await loadEmbedder({ download: opts.download, log: opts.log });
  if (!embedder) return null;
  if (opts.view && !views.has(graph.dbPath)) syncView(graph);
  let embedded = 0;
  const before = vectorCoverage(graph, embedder.model);
  if (opts.maxStale === undefined || before.docs - before.vectors <= opts.maxStale) {
    try {
      embedded = (await refreshVectors(graph, embedder, opts.maxStale === undefined ? {} : { waitMs: 0 })).embedded;
    } catch (e) {
      if ((e as { code?: string }).code !== "SGX_INDEX_BUSY") throw e;
    }
  }
  return { embedder, embedded, ...vectorCoverage(graph, embedder.model) };
}

/** How many search rows have a vector in the store, out of how many rows. Read from the view when this process keeps one. */
export function vectorCoverage(graph: Graph, model = searchModel(graph)): { vectors: number; docs: number } {
  if (views.has(graph.dbPath) && model === searchModel(graph)) {
    const v = syncView(graph);
    return { vectors: v.withVec, docs: v.live };
  }
  const rows = graph.stmt<{ hash: string; n: number }, []>("SELECT vtext_hash AS hash, count(*) AS n FROM search_docs GROUP BY vtext_hash").all();
  const docs = rows.reduce((t, r) => t + r.n, 0);
  const s = openStore(graph.root, false);
  if (!s) return { vectors: 0, docs };
  const have = existing(s, model, rows.map((r) => r.hash));
  return { vectors: rows.reduce((t, r) => t + (have.has(r.hash) ? r.n : 0), 0), docs };
}

/** Whether the store holds any vector for this checkout's model: the hook's check, one indexed row read. */
export function hasVectors(graph: Graph): boolean {
  if (!graph.stmt("SELECT 1 FROM search_docs LIMIT 1").get()) return false;
  const s = openStore(graph.root, false);
  return !!s?.db.query<{ n: number }, [string]>("SELECT 1 AS n FROM vectors WHERE model = ? LIMIT 1").get(searchModel(graph));
}
