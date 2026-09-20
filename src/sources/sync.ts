/**
 * Adding and syncing sources: fetch, mirror, index, and the bookkeeping that makes a mirrored file
 * behave like a document (docs/remote-sources.md).
 *
 * The indexing step is the ordinary `indexRepo` in partial mode over the mirrored paths, so remote
 * content gets the same symbols, refs, FTS rows and handles as code. Afterwards the files are
 * marked with their `source_id` — which is what keeps the worktree pass from ever deleting them —
 * and given a `doc_meta` row carrying the manifest's `covers:`, so `documents` edges, `sgx docs`
 * and the `stale-doc` finding work on a vendor's reference exactly as they do on `docs/auth.md`.
 */
import { refreshDocumentEdges } from "../analysis/documents.ts";
import type { Graph } from "../db/graph.ts";
import { indexRepo } from "../index/indexer.ts";
import { fetchSource, SourceError, writeMirror, type FetchOptions } from "./fetch.ts";
import {
  attachSourceFiles,
  getSource,
  listSources,
  prefixOf,
  readManifest,
  recordFetch,
  removeSource,
  upsertSource,
  writeManifest,
  type SourceRow,
  type SourceSpec,
  type Trust,
} from "./store.ts";

export interface SyncResult {
  name: string;
  /**
   * `fetched` wrote new content, `unchanged` found none, `failed` kept what was cached, `skipped`
   * ran out of deadline before it started — the caller's clock, not the source's fault.
   */
  status: "fetched" | "unchanged" | "failed" | "skipped";
  files: number;
  bytes: number;
  error?: string;
}

const trustOf = (uri: string): Trust => (uri.startsWith("http://") || uri.startsWith("https://") || uri.startsWith("git+") ? "untrusted" : "trusted");

/** The mirrored paths a source currently holds in the graph. */
const mirroredPaths = (graph: Graph, name: string): string[] =>
  graph.stmt<{ path: string }, [string]>("SELECT path FROM files WHERE path LIKE ? || '%' ORDER BY path").all(prefixOf(name)).map((r) => r.path);

/**
 * Fetch one source and bring the graph in line with it. A failure leaves the previous snapshot in
 * place and records why — a source that is unreachable today still answers from the mirror.
 */
export async function syncSource(graph: Graph, row: SourceRow, opts: { force?: boolean } & FetchOptions = {}): Promise<SyncResult> {
  const now = Date.now();
  const before = mirroredPaths(graph, row.name);
  let fetched;
  try {
    fetched = await fetchSource(graph.root, row.uri, {
      etag: row.etag,
      lastModified: row.lastModified,
      force: opts.force,
      fetchImpl: opts.fetchImpl,
    });
  } catch (err) {
    const message = err instanceof SourceError || err instanceof Error ? err.message : String(err);
    recordFetch(graph, row.id, { fetchedTs: now, status: "failed", error: message });
    return { name: row.name, status: "failed", files: before.length, bytes: row.bytes, error: message };
  }

  if (fetched.unchanged) {
    recordFetch(graph, row.id, { fetchedTs: now, status: "ok", error: "", etag: row.etag, lastModified: row.lastModified });
    return { name: row.name, status: "unchanged", files: before.length, bytes: row.bytes };
  }

  const mirror = await writeMirror(graph.root, row.name, fetched.files);
  const same = mirror.sha === row.contentSha;
  // Index the union: what is there now, plus what used to be, so a file that vanished upstream is
  // removed from the graph rather than left behind.
  const paths = [...new Set([...mirror.paths, ...before])].sort();
  if (paths.length > 0) await indexRepo(graph, { files: paths, force: !same });
  const fresh = getSource(graph, row.name)!;
  const count = graph.tx(() => attachSourceFiles(graph, { ...fresh, covers: row.covers }));
  graph.tx(() => refreshDocumentEdges(graph, null));
  recordFetch(graph, row.id, {
    etag: fetched.etag ?? null,
    lastModified: fetched.lastModified ?? null,
    contentSha: mirror.sha,
    bytes: mirror.bytes,
    files: count,
    fetchedTs: now,
    changedTs: same ? undefined : now,
    status: "ok",
    error: "",
  });
  return { name: row.name, status: same ? "unchanged" : "fetched", files: count, bytes: mirror.bytes };
}

/** Add a source to the manifest and fetch it once. An existing name is updated in place. */
export async function addSource(graph: Graph, spec: SourceSpec, opts: FetchOptions = {}): Promise<SyncResult> {
  const id = upsertSource(graph, spec, "text", trustOf(spec.uri));
  const specs = readManifest(graph.root).filter((s) => s.name !== spec.name);
  await writeManifest(graph.root, [...specs, spec]);
  const row = graph.stmt<{ id: number }, [number]>("SELECT id FROM sources WHERE id = ?").get(id);
  if (!row) throw new Error(`sgx source: '${spec.name}' vanished while being added`);
  return syncSource(graph, getSource(graph, spec.name)!, { force: true, ...opts });
}

/** Drop a source from the graph, the mirror and the manifest. */
export async function dropSource(graph: Graph, name: string): Promise<boolean> {
  const row = getSource(graph, name);
  if (!row) return false;
  await removeSource(graph, row);
  await writeManifest(graph.root, readManifest(graph.root).filter((s) => s.name !== name));
  return true;
}

/**
 * Reconcile the graph with the manifest, then sync. Sources named in the manifest but missing from
 * the graph are added; a source in the graph that the manifest dropped is removed, so a pull that
 * changes `.sgx/sources.toml` is enough.
 */
export async function syncAll(
  graph: Graph,
  opts: { name?: string; force?: boolean; stale?: boolean; deadlineMs?: number } & FetchOptions = {},
): Promise<SyncResult[]> {
  const specs = readManifest(graph.root);
  const byName = new Map(specs.map((s) => [s.name, s]));
  for (const spec of specs) upsertSource(graph, spec, "text", trustOf(spec.uri));
  for (const row of listSources(graph)) if (!byName.has(row.name)) await removeSource(graph, row);

  const now = Date.now();
  const due = (row: SourceRow): boolean => {
    if (!opts.stale) return true;
    if (row.ttl === undefined) return false;
    return now - row.fetchedTs >= row.ttl * 1000;
  };
  const rows = listSources(graph).filter((r) => (opts.name === undefined || r.name === opts.name) && due(r));
  const out: SyncResult[] = [];
  // A deadline bounds the whole run, not each fetch: a source whose turn never came is `skipped`,
  // so a session hook or a watcher tick can never hang on a slow host.
  const until = opts.deadlineMs === undefined ? Infinity : Date.now() + opts.deadlineMs;
  for (const row of rows) {
    if (Date.now() >= until) {
      out.push({ name: row.name, status: "skipped", files: row.files, bytes: row.bytes });
      continue;
    }
    out.push(await syncSource(graph, row, opts));
  }
  return out;
}
