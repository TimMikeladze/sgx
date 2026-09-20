/**
 * Fetching a source into the mirror (docs/remote-sources.md §Refresh, §Trust).
 *
 * Tier 0 is `file://`: a file or a directory of text files outside the repository. Tier 1 is
 * `https://` serving Markdown, plain text or `llms.txt`. HTML is recognised and refused with the
 * reason, rather than half-extracted — tier 2 is a separate change.
 *
 * The trust rules are not optional, and they live here because this is the only code in sgx that
 * talks to the network:
 *
 * - No identifying headers. No repository name, no user, no token, no cookie. `User-Agent: sgx`.
 * - Redirects are followed only within the original host, and at most `MAX_REDIRECTS` of them.
 * - Hard caps on bytes and, for a directory, on file count. A body over the cap is an error, not a
 *   truncation, because half a document is worse than none.
 * - No JavaScript is executed, ever, and nothing fetched is run.
 *
 * Nothing here writes to the graph; `sync.ts` owns that.
 */
import { existsSync, statSync } from "node:fs";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { dirname, extname, join, relative, resolve } from "node:path";
import { prefixOf, SOURCES_DIR } from "./store.ts";

/** A single body over this is refused. */
export const MAX_BYTES = 2 * 1024 * 1024;
/** A `file://` directory contributes at most this many files. */
export const MAX_FILES = 500;
export const MAX_REDIRECTS = 3;
const TIMEOUT_MS = 20_000;

/** Extensions tier 0/1 mirror. Everything else in a directory is skipped, quietly and by design. */
export const TEXT_EXTENSIONS = new Set([".md", ".markdown", ".mdx", ".txt", ".rst", ".sql", ".graphql", ".gql", ".json", ".yaml", ".yml", ".toml", ".csv"]);

export interface FetchedFile {
  /** Path under the source's mirror directory, e.g. `webhooks.md`. */
  path: string;
  text: string;
}

export interface Fetched {
  kind: "markdown" | "text" | "tree";
  files: FetchedFile[];
  etag?: string | null;
  lastModified?: string | null;
  /** True when a conditional request was answered 304: nothing to write. */
  unchanged?: boolean;
}

export class SourceError extends Error {}

const textualContentType = (ct: string): "markdown" | "text" | "html" | "other" => {
  const type = ct.split(";")[0]!.trim().toLowerCase();
  if (type === "text/markdown" || type === "text/x-markdown") return "markdown";
  if (type === "text/html" || type === "application/xhtml+xml") return "html";
  if (type.startsWith("text/") || type === "application/json" || type === "application/yaml" || type.endsWith("+json")) return "text";
  return "other";
};

/** A file name for a URL: its last path segment, with an extension that matches what came back. */
export function fileNameFor(url: URL, kind: "markdown" | "text"): string {
  const last = url.pathname.split("/").filter(Boolean).pop() ?? "index";
  const clean = last.replace(/[^\w.-]/g, "-");
  if (extname(clean) !== "") return clean;
  return `${clean}.${kind === "markdown" ? "md" : "txt"}`;
}

export interface FetchOptions {
  etag?: string | null;
  lastModified?: string | null;
  /** Ignore the cached validators and fetch the body again. */
  force?: boolean;
  /** Injected in tests; defaults to global fetch. */
  fetchImpl?: typeof fetch;
}

/** Fetch one HTTP(S) source. Returns `unchanged` when the server answers 304. */
async function fetchHttp(uri: string, opts: FetchOptions): Promise<Fetched> {
  const url = new URL(uri);
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new SourceError(`unsupported scheme ${url.protocol}`);
  const doFetch = opts.fetchImpl ?? fetch;
  // Deliberately minimal: nothing here identifies the repository, the user or the machine.
  const headers: Record<string, string> = { "user-agent": "sgx", accept: "text/markdown, text/plain;q=0.9, */*;q=0.1" };
  if (!opts.force && opts.etag) headers["if-none-match"] = opts.etag;
  if (!opts.force && opts.lastModified) headers["if-modified-since"] = opts.lastModified;

  let current = url;
  for (let hop = 0; ; hop++) {
    const res = await doFetch(current.toString(), { headers, redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (res.status === 304) return { kind: "text", files: [], unchanged: true };
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      if (!location) throw new SourceError(`redirect without a location (${res.status})`);
      if (hop >= MAX_REDIRECTS) throw new SourceError(`more than ${MAX_REDIRECTS} redirects`);
      const next = new URL(location, current);
      // Pinned to the original host: a redirect is not permission to fetch somewhere else.
      if (next.host !== url.host) throw new SourceError(`redirect leaves ${url.host} for ${next.host}; refused`);
      current = next;
      continue;
    }
    if (!res.ok) throw new SourceError(`${res.status} ${res.statusText}`.trim());

    const declared = Number(res.headers.get("content-length") ?? "0");
    if (declared > MAX_BYTES) throw new SourceError(`body is ${declared} bytes, over the ${MAX_BYTES} cap`);
    const body = new Uint8Array(await res.arrayBuffer());
    if (body.byteLength > MAX_BYTES) throw new SourceError(`body is ${body.byteLength} bytes, over the ${MAX_BYTES} cap`);

    const ct = textualContentType(res.headers.get("content-type") ?? "");
    const looksMarkdown = ct === "markdown" || /\.(md|markdown|mdx)$/i.test(current.pathname);
    if (ct === "html") throw new SourceError("this source serves HTML; tier 2 (HTML extraction) is not implemented yet");
    if (ct === "other") throw new SourceError(`content-type ${res.headers.get("content-type") ?? "unknown"} is not text`);
    const text = new TextDecoder().decode(body);
    if (text.includes("\0")) throw new SourceError("body is not text");
    const kind = looksMarkdown ? "markdown" : "text";
    return {
      kind,
      files: [{ path: fileNameFor(current, kind), text }],
      etag: res.headers.get("etag"),
      lastModified: res.headers.get("last-modified"),
    };
  }
}

/** Mirror a `file://` file or directory of text files. */
async function fetchFile(uri: string, root: string): Promise<Fetched> {
  const abs = uri.startsWith("file://") ? resolve(new URL(uri).pathname) : resolve(root, uri);
  if (!existsSync(abs)) throw new SourceError(`${abs} does not exist`);
  const info = statSync(abs);
  if (info.isFile()) {
    if (info.size > MAX_BYTES) throw new SourceError(`${abs} is ${info.size} bytes, over the ${MAX_BYTES} cap`);
    const text = await readFile(abs, "utf8");
    const name = abs.split("/").pop()!;
    return { kind: /\.(md|markdown|mdx)$/i.test(name) ? "markdown" : "text", files: [{ path: name, text }] };
  }
  const files: FetchedFile[] = [];
  const walk = async (dir: string): Promise<void> => {
    for (const entry of (await readdir(dir, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (files.length >= MAX_FILES) return;
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
      const child = join(dir, entry.name);
      if (entry.isDirectory()) await walk(child);
      else if (entry.isFile() && TEXT_EXTENSIONS.has(extname(entry.name).toLowerCase())) {
        const st = statSync(child);
        if (st.size > MAX_BYTES) continue;
        files.push({ path: relative(abs, child).replaceAll("\\", "/"), text: await readFile(child, "utf8") });
      }
    }
  };
  await walk(abs);
  if (files.length === 0) throw new SourceError(`${abs} holds no text files sgx mirrors (${[...TEXT_EXTENSIONS].join(" ")})`);
  return { kind: "tree", files };
}

/** Fetch a source by URI, without touching the graph. */
export async function fetchSource(root: string, uri: string, opts: FetchOptions = {}): Promise<Fetched> {
  if (uri.startsWith("git+")) throw new SourceError("git sources are tier 4; not implemented yet");
  if (uri.startsWith("http://") || uri.startsWith("https://")) return fetchHttp(uri, opts);
  return fetchFile(uri, root);
}

export interface Mirrored {
  /** Repo-relative paths written, e.g. `.sgx/sources/fx-docs/mcp.md`. */
  paths: string[];
  bytes: number;
  /** Hash over every mirrored path and body: the source's content identity. */
  sha: string;
}

/**
 * Replace a source's mirror with what was fetched. The directory is cleared first, so a file that
 * disappeared upstream disappears here, and its graph rows go with it on the next index.
 */
export async function writeMirror(root: string, name: string, files: FetchedFile[]): Promise<Mirrored> {
  const dir = join(root, SOURCES_DIR, name);
  await rm(dir, { recursive: true, force: true });
  const paths: string[] = [];
  let bytes = 0;
  const hasher = new Bun.CryptoHasher("sha256");
  for (const file of [...files].sort((a, b) => (a.path < b.path ? -1 : 1))) {
    const safe = file.path.split("/").filter((s) => s !== "" && s !== "." && s !== "..").join("/");
    if (safe === "") continue;
    const abs = join(dir, safe);
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, file.text);
    hasher.update(`${safe}\0${file.text}\0`);
    bytes += Buffer.byteLength(file.text);
    paths.push(`${prefixOf(name)}${safe}`);
  }
  return { paths, bytes, sha: hasher.digest("hex") };
}
