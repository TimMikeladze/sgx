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

/** The text hashes the store has a vector for, under `model`; re-read only after the store changed. */
function storedHashes(s: Store, model: string): Set<string> {
  const key = `${model}\0${storeVersion(s)}`;
  if (s.hashes?.key === key) return s.hashes.set;
  const set = new Set(s.db.query<{ hash: string }, [string]>("SELECT hash FROM vectors WHERE model = ?").all(model).map((r) => r.hash));
  s.hashes = { key, set };
  return set;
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
function importOwnVectors(graph: Graph, s: Store, model: string | undefined, day: number): number {
  if (!graph.stmt<{ n: number }, []>("SELECT count(*) AS n FROM (SELECT 1 FROM search_vectors LIMIT 1)").get()!.n) return 0;
  let moved = 0;
  if (model) moved = copyVectors(s, model, day, graph.stmt<{ text_hash: string; vec: Uint8Array }, []>("SELECT text_hash, vec FROM search_vectors").iterate());
  graph.tx(() => graph.stmt("DELETE FROM search_vectors").run());
  return moved;
}

/**
 * Embed the search texts the repository's store has no vector for. The store is keyed by model and
 * the hash of the text embedded, so a text embedded in any checkout of the repository is not embedded
 * again in another, and an edit re-embeds only the symbols whose text changed. One process embeds
 * at a time (`vectors.lock` beside the store); one that waited re-reads the store and embeds what is
 * still missing. `waitMs` 0 gives up at once with an SGX_INDEX_BUSY error.
 */
export async function refreshVectors(graph: Graph, embedder: Embedder, opts: { batch?: number; waitMs?: number } = {}): Promise<{ embedded: number; pruned: number }> {
  const s = openStore(graph.root)!;
  const lock = join(dirname(s.path), "vectors.lock");
  return withFileLock(lock, async () => {
    const day = today();
    const model = embedder.model;
    importOwnVectors(graph, s, graph.getMeta("vectors_model"), day);
    if (graph.getMeta("vectors_model") !== model) graph.setMeta("vectors_model", model);
    const have = storedHashes(s, model);
    const hashes = graph.stmt<{ hash: string }, []>("SELECT DISTINCT vtext_hash AS hash FROM search_docs").all().map((r) => r.hash);
    const todo = textsFor(graph, new Set(hashes.filter((h) => !have.has(h))));
    const put = s.db.query("INSERT INTO vectors (model, hash, vec, seen) VALUES (?, ?, ?, ?) ON CONFLICT(model, hash) DO UPDATE SET vec = excluded.vec, seen = excluded.seen");
    const size = opts.batch ?? 256;
    for (let i = 0; i < todo.length; i += size) {
      const chunk = todo.slice(i, i + size);
      const vecs = await embedder.embed(chunk.map((r) => r.vtext), "doc");
      s.db.transaction(() => chunk.forEach((r, k) => put.run(model, r.hash, blob(vecs[k]!), day))).immediate();
      s.wrote++;
      if ((i / size) % 20 === 19) checkpoint(s);
    }
    // Once a day per checkout: mark the rows it uses, then drop what nothing used for PRUNE_DAYS.
    let pruned = 0;
    const mark = `${model}:${day}`;
    if (graph.getMeta("vectors_seen") !== mark) {
      const seen = s.db.query("UPDATE vectors SET seen = ? WHERE model = ? AND hash = ? AND seen < ?");
      s.db.transaction(() => {
        for (const h of hashes) seen.run(day, model, h, day);
        pruned = s.db.query("DELETE FROM vectors WHERE seen < ?").run(day - PRUNE_DAYS).changes;
      }).immediate();
      s.wrote++;
      graph.setMeta("vectors_seen", mark);
    }
    if (todo.length || pruned) checkpoint(s);
    return { embedded: todo.length, pruned };
  }, opts.waitMs ?? 3_600_000, (waited) => new IndexBusyError(dirname(s.path), waited));
}

interface Matrix {
  epoch: number;
  model: string;
  store: string;
  /** Text hashes of this checkout's rows the store had no vector for when the matrix was built. */
  missing: Set<string>;
  ids: number[];
  dims: number;
  data: Float32Array;
}
const matrices = new Map<string, Matrix>();

/**
 * All of this checkout's vectors as one matrix, cached per database. Rebuilt when the epoch changes,
 * or when the store, written by any process, now has a vector this matrix was missing.
 */
function matrix(graph: Graph): Matrix | null {
  const s = openStore(graph.root, false);
  if (!s) return null;
  const epoch = graph.epoch();
  const model = searchModel(graph);
  const version = storeVersion(s);
  const hit = matrices.get(graph.dbPath);
  if (hit && hit.epoch === epoch && hit.model === model) {
    if (hit.store === version) return hit.ids.length ? hit : null;
    const have = storedHashes(s, model);
    if (![...hit.missing].some((h) => have.has(h))) {
      hit.store = version;
      return hit.ids.length ? hit : null;
    }
  }
  const docs = graph.stmt<{ id: number; hash: string }, []>("SELECT id, vtext_hash AS hash FROM search_docs").all();
  const byHash = new Map<string, Uint8Array>();
  const wanted = [...new Set(docs.map((d) => d.hash))];
  for (let i = 0; i < wanted.length; i += 500) {
    const part = wanted.slice(i, i + 500);
    const rows = s.db
      .query<{ hash: string; vec: Uint8Array }, string[]>(`SELECT hash, vec FROM vectors WHERE model = ? AND hash IN (${part.map(() => "?").join(",")})`)
      .all(model, ...part);
    for (const r of rows) byHash.set(r.hash, r.vec);
  }
  const found = docs.filter((d) => byHash.has(d.hash));
  const dims = found.length ? byHash.get(found[0]!.hash)!.byteLength / 4 : 0;
  const data = new Float32Array(found.length * dims);
  found.forEach((d, i) => {
    const v = byHash.get(d.hash)!;
    data.set(new Float32Array(v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength)), i * dims);
  });
  const m: Matrix = { epoch, model, store: version, missing: new Set(wanted.filter((h) => !byHash.has(h))), ids: found.map((d) => d.id), dims, data };
  matrices.set(graph.dbPath, m);
  return m.ids.length ? m : null;
}

/** search_docs ids by cosine similarity to `query` (unit length), best first. Brute force over every vector. */
export function vectorSearch(graph: Graph, query: Float32Array, limit = 100): number[] {
  const m = matrix(graph);
  if (!m || m.dims !== query.length) return [];
  const scores = new Float32Array(m.ids.length);
  for (let i = 0; i < m.ids.length; i++) {
    let s = 0;
    const off = i * m.dims;
    for (let d = 0; d < m.dims; d++) s += m.data[off + d]! * query[d]!;
    scores[i] = s;
  }
  return [...scores.keys()].sort((a, b) => scores[b]! - scores[a]!).slice(0, limit).map((i) => m.ids[i]!);
}

/**
 * Bring the vectors up to date when vectors are on and the runtime loads. `maxStale` caps the work:
 * a question asked in a checkout nobody embedded yet answers from keywords rather than wait for
 * every symbol, and it doesn't wait for another process that is embedding. Returns null when vectors
 * are off or unavailable.
 */
export async function embedIndex(graph: Graph, opts: { download?: boolean; log?: (msg: string) => void; maxStale?: number } = {}): Promise<{ embedder: Embedder; embedded: number; vectors: number; docs: number } | null> {
  if (!vectorsEnabled(graph.root)) return null;
  const embedder = await loadEmbedder({ download: opts.download, log: opts.log });
  if (!embedder) return null;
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

/** How many search rows have a vector in the store, out of how many rows. */
export function vectorCoverage(graph: Graph, model = searchModel(graph)): { vectors: number; docs: number } {
  const docs = graph.stmt<{ n: number }, []>("SELECT count(DISTINCT key) AS n FROM search_docs").get()!.n;
  const s = openStore(graph.root, false);
  if (!s) return { vectors: 0, docs };
  const have = storedHashes(s, model);
  let vectors = 0;
  for (const r of graph.stmt<{ hash: string; n: number }, []>("SELECT vtext_hash AS hash, count(DISTINCT key) AS n FROM search_docs GROUP BY vtext_hash").all()) {
    if (have.has(r.hash)) vectors += r.n;
  }
  return { vectors, docs };
}

/** Whether the store holds any vector for this checkout's model: the hook's check, one indexed row read. */
export function hasVectors(graph: Graph): boolean {
  if (!graph.stmt("SELECT 1 FROM search_docs LIMIT 1").get()) return false;
  const s = openStore(graph.root, false);
  return !!s?.db.query<{ n: number }, [string]>("SELECT 1 AS n FROM vectors WHERE model = ? LIMIT 1").get(searchModel(graph));
}
