/**
 * Local embeddings for search (docs/v2/agent-speed.md). A small ONNX model, run in-process with
 * onnxruntime-node, no service and no API key. The runtime and the tokenizer are optional
 * dependencies, imported only when vectors are built or a question is embedded; without them (or in
 * the compiled binary) search is keywords only. Vectors are made by `sgx index` and the MCP server's
 * background pass, never by a hook; the prompt hook embeds only the request, and only when the model
 * is already on disk.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Graph } from "../db/graph.ts";

export interface Embedder {
  /** Stored with the vectors; a different model means every vector is rebuilt. */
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

/**
 * Embed the search rows whose text has no vector yet, and drop vectors no row uses. Rows are keyed by
 * symbol handle and the hash of the embedded text, so a file that changed re-embeds only the symbols
 * whose text changed. A different model empties the table first.
 */
export async function refreshVectors(graph: Graph, embedder: Embedder, opts: { batch?: number } = {}): Promise<{ embedded: number; removed: number }> {
  if (graph.getMeta("vectors_model") !== embedder.model) {
    graph.tx(() => {
      graph.stmt("DELETE FROM search_vectors").run();
      graph.setMeta("vectors_model", embedder.model);
    });
  }
  const todo = graph
    .stmt<{ key: string; vtext: string; vtext_hash: string }, []>(
      `SELECT d.key, d.vtext, d.vtext_hash FROM search_docs d LEFT JOIN search_vectors v ON v.key = d.key
       WHERE v.key IS NULL OR v.text_hash != d.vtext_hash GROUP BY d.key`,
    )
    .all();
  const size = opts.batch ?? 256;
  for (let i = 0; i < todo.length; i += size) {
    const chunk = todo.slice(i, i + size);
    const vecs = await embedder.embed(chunk.map((r) => r.vtext), "doc");
    graph.tx(() => {
      const put = graph.stmt("INSERT OR REPLACE INTO search_vectors (key, text_hash, vec) VALUES (?, ?, ?)");
      chunk.forEach((r, k) => put.run(r.key, r.vtext_hash, new Uint8Array(vecs[k]!.buffer, vecs[k]!.byteOffset, vecs[k]!.byteLength)));
    });
  }
  const removed = graph.stmt("DELETE FROM search_vectors WHERE key NOT IN (SELECT key FROM search_docs)").run().changes;
  if (todo.length || removed) graph.setMeta("vectors_version", String(Number(graph.getMeta("vectors_version") ?? 0) + 1));
  return { embedded: todo.length, removed };
}

interface Matrix {
  version: string;
  ids: number[];
  dims: number;
  data: Float32Array;
}
const matrices = new Map<string, Matrix>();

/** All current vectors as one matrix, cached per database until the vectors change. */
function matrix(graph: Graph): Matrix | null {
  const version = `${graph.getMeta("vectors_version") ?? 0}:${graph.epoch()}`;
  const hit = matrices.get(graph.dbPath);
  if (hit && hit.version === version) return hit;
  const rows = graph
    .stmt<{ id: number; vec: Uint8Array }, []>("SELECT d.id, v.vec FROM search_docs d JOIN search_vectors v ON v.key = d.key AND v.text_hash = d.vtext_hash")
    .all();
  if (!rows.length) return null;
  const dims = rows[0]!.vec.byteLength / 4;
  const data = new Float32Array(rows.length * dims);
  rows.forEach((r, i) => data.set(new Float32Array(r.vec.buffer.slice(r.vec.byteOffset, r.vec.byteOffset + r.vec.byteLength)), i * dims));
  const m = { version, ids: rows.map((r) => r.id), dims, data };
  matrices.set(graph.dbPath, m);
  return m;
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
 * every symbol. Returns null when vectors are off or unavailable.
 */
export async function embedIndex(graph: Graph, opts: { download?: boolean; log?: (msg: string) => void; maxStale?: number } = {}): Promise<{ embedder: Embedder; embedded: number; vectors: number; docs: number } | null> {
  if (!vectorsEnabled(graph.root)) return null;
  const embedder = await loadEmbedder({ download: opts.download, log: opts.log });
  if (!embedder) return null;
  let embedded = 0;
  const before = vectorCoverage(graph);
  if (opts.maxStale === undefined || before.docs - before.vectors <= opts.maxStale) embedded = (await refreshVectors(graph, embedder)).embedded;
  return { embedder, embedded, ...vectorCoverage(graph) };
}

/** How many search rows have a current vector, out of how many rows. */
export function vectorCoverage(graph: Graph): { vectors: number; docs: number } {
  const docs = graph.stmt<{ n: number }, []>("SELECT count(DISTINCT key) AS n FROM search_docs").get()!.n;
  const vectors = graph.stmt<{ n: number }, []>("SELECT count(*) AS n FROM search_vectors v JOIN (SELECT DISTINCT key, vtext_hash FROM search_docs) d ON d.key = v.key AND d.vtext_hash = v.text_hash").get()!.n;
  return { vectors, docs };
}
