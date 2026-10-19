/**
 * The relay (docs/v2/design.md, "Collaboration"): the one part of v2 that needs a server. Each clone
 * posts summaries of its agent sessions (agent, person, branch, intent, files and symbols edited; no
 * code) and reads back everyone else's, so Now and the hooks can say "a teammate's agent is editing
 * this". Git stays the collaboration layer for notes; the relay only carries what is happening now.
 *
 * A repository is identified by its root commit, so clones of the same repository meet without the
 * remote URL being sent. The server keeps 24 hours of summaries in memory, and in a JSON file when
 * given one.
 */
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Graph } from "../db/graph.ts";
import { changedSymbols, parseDiff } from "../analysis/diff.ts";
import { gitSync } from "../git/git.ts";
import { areaOf } from "./area-key.ts";
import type { SessionView } from "./sessions.ts";

export const RELAY_CONFIG = ".sgx/v2/relay.json";
export const RELAY_CACHE = ".sgx/v2/relay-cache.json";
export const RELAY_PORT = 4830;
const KEEP_MS = 24 * 3_600_000;
/** A summary not refreshed in this long is a session that stopped, whatever it said last. */
export const STALE_MS = 10 * 60_000;
const MAX_SESSIONS = 50;

export interface RelaySession {
  id: string;
  agent: string;
  person: string;
  branch: string;
  intent: string;
  state: "working" | "ended";
  ended: number;
  areas: string[];
  files: string[];
  symbols: string[];
}

export interface RelayEntry extends RelaySession {
  client: string;
  received: number;
}

export interface RelayConfig {
  url: string;
  token?: string;
  name?: string;
  /** Random per clone, so a clone never reads its own summaries back as a teammate's. */
  client: string;
}

export interface RelayCache {
  fetched: number;
  sessions: RelayEntry[];
  error?: string;
}

/** Who this clone's sessions are from: `relay join --name`, else git's user.name. */
export function relayPerson(root: string): string {
  return readRelayConfig(root)?.name ?? (gitSync(root, ["config", "user.name"]).stdout.trim() || "someone");
}

/** The repository's root commit: the same in every clone, and says nothing about where it is hosted. */
export function repoId(root: string): string {
  const r = gitSync(root, ["rev-list", "--max-parents=0", "HEAD"]);
  const roots = r.code === 0 ? r.stdout.trim().split("\n").filter(Boolean).sort() : [];
  return roots[0] ?? "";
}

const clip = (s: unknown, n: number): string => String(s ?? "").slice(0, n);
const list = (v: unknown, n: number, each = 300): string[] => (Array.isArray(v) ? v.slice(0, n).map((x) => clip(x, each)) : []);

function clean(raw: Record<string, unknown>): RelaySession {
  return {
    id: clip(raw.id, 80),
    agent: clip(raw.agent, 40),
    person: clip(raw.person, 80),
    branch: clip(raw.branch, 200),
    intent: clip(raw.intent, 200),
    state: raw.state === "working" ? "working" : "ended",
    ended: Number(raw.ended) || 0,
    areas: list(raw.areas, 20),
    files: list(raw.files, 100),
    symbols: list(raw.symbols, 100),
  };
}

/** The relay's request handler, apart from Bun.serve so a test can call it directly. */
export function relayHandler(opts: { token?: string; data?: string; now?: () => number } = {}): (req: Request) => Promise<Response> {
  const now = opts.now ?? Date.now;
  const store = new Map<string, Map<string, RelayEntry>>();
  if (opts.data && existsSync(opts.data)) {
    try {
      const saved = JSON.parse(readFileSync(opts.data, "utf8")) as Record<string, RelayEntry[]>;
      for (const [repo, rows] of Object.entries(saved)) store.set(repo, new Map(rows.map((r) => [`${r.client}:${r.id}`, r])));
    } catch {
      // a damaged data file starts the relay empty
    }
  }
  const save = () => {
    if (!opts.data) return;
    mkdirSync(dirname(opts.data), { recursive: true });
    writeFileSync(opts.data, JSON.stringify(Object.fromEntries([...store].map(([k, v]) => [k, [...v.values()]]))));
  };
  const prune = (repo: Map<string, RelayEntry>) => {
    for (const [k, e] of repo) if (now() - e.received > KEEP_MS) repo.delete(k);
  };
  return async (req) => {
    const url = new URL(req.url);
    if (opts.token && req.headers.get("authorization") !== `Bearer ${opts.token}`) return Response.json({ error: "this relay needs a token" }, { status: 401 });
    if (url.pathname !== "/v1/sessions") return Response.json({ error: "not found" }, { status: 404 });
    if (req.method === "GET") {
      const repo = store.get(url.searchParams.get("repo") ?? "");
      if (repo) prune(repo);
      return Response.json({ sessions: repo ? [...repo.values()] : [] });
    }
    if (req.method === "POST") {
      let body: { repo?: string; client?: string; sessions?: Record<string, unknown>[] };
      try {
        body = (await req.json()) as typeof body;
      } catch {
        return Response.json({ error: "expected JSON" }, { status: 400 });
      }
      const repoKey = clip(body.repo, 64);
      const client = clip(body.client, 64);
      if (!repoKey || !client || !Array.isArray(body.sessions)) return Response.json({ error: "expected repo, client and sessions" }, { status: 400 });
      const repo = store.get(repoKey) ?? new Map<string, RelayEntry>();
      store.set(repoKey, repo);
      // A post is the client's whole current picture: sessions it no longer reports are gone.
      for (const [k, e] of repo) if (e.client === client) repo.delete(k);
      for (const s of body.sessions.slice(0, MAX_SESSIONS)) {
        const c = clean(s);
        if (c.id) repo.set(`${client}:${c.id}`, { ...c, client, received: now() });
      }
      prune(repo);
      save();
      return Response.json({ ok: true, sessions: repo.size });
    }
    return Response.json({ error: `no ${req.method}` }, { status: 405 });
  };
}

export function serveRelay(opts: { port?: number; token?: string; data?: string; hostname?: string } = {}): { url: string; stop: () => void } {
  const handler = relayHandler(opts);
  const wanted = opts.port ?? RELAY_PORT;
  let server: ReturnType<typeof Bun.serve> | undefined;
  // A taken port belongs to something else: try the next ones, then let the OS pick.
  for (const p of [wanted, wanted + 1, wanted + 2, 0]) {
    try {
      server = Bun.serve({ hostname: opts.hostname ?? "0.0.0.0", port: p, fetch: handler });
      break;
    } catch (e) {
      if (p === 0) throw e;
    }
  }
  return { url: `http://${opts.hostname ?? "0.0.0.0"}:${server!.port}`, stop: () => server!.stop(true) };
}

export function readRelayConfig(root: string): RelayConfig | null {
  try {
    const c = JSON.parse(readFileSync(join(root, RELAY_CONFIG), "utf8")) as RelayConfig;
    return c.url && c.client ? c : null;
  } catch {
    return null;
  }
}

export function joinRelay(root: string, url: string, opts: { token?: string; name?: string } = {}): RelayConfig {
  const parsed = new URL(url);
  const config: RelayConfig = { url: parsed.origin, client: readRelayConfig(root)?.client ?? randomUUID(), ...(opts.token ? { token: opts.token } : {}), ...(opts.name ? { name: opts.name } : {}) };
  mkdirSync(join(root, ".sgx/v2"), { recursive: true });
  writeFileSync(join(root, RELAY_CONFIG), `${JSON.stringify(config, null, 2)}\n`);
  return config;
}

export function leaveRelay(root: string): boolean {
  const p = join(root, RELAY_CONFIG);
  if (!existsSync(p)) return false;
  rmSync(p);
  rmSync(join(root, RELAY_CACHE), { force: true });
  return true;
}

export function readRelayCache(root: string): RelayCache | null {
  try {
    return JSON.parse(readFileSync(join(root, RELAY_CACHE), "utf8")) as RelayCache;
  } catch {
    return null;
  }
}

/** Teammates' sessions from the last sync, with any summary not refreshed lately counted as ended. */
export function teammates(root: string, now = Date.now()): RelayEntry[] {
  const c = readRelayCache(root);
  if (!c) return [];
  return c.sessions.map((s) => (s.state === "working" && now - s.received > STALE_MS ? { ...s, state: "ended" as const } : s));
}

/**
 * What this clone tells the relay: sessions from the last day that edited something or are working.
 * Symbols come from the working tree's diff against HEAD, limited to the files each session edited.
 */
export function localSummaries(graph: Graph, sessions: SessionView[], person: string, now = Date.now()): RelaySession[] {
  const recent = sessions.filter((s) => now - s.ended < KEEP_MS && (s.state === "working" || s.edited.length));
  if (!recent.length) return [];
  const diff = gitSync(graph.root, ["-c", "core.quotepath=false", "diff", "HEAD", "-U0", "--no-renames", "--no-color", "--no-ext-diff"]);
  const changes = diff.code === 0 ? parseDiff(diff.stdout) : [];
  const symbols = changedSymbols(graph, changes).filter((s) => !["module", "section", "key"].includes(s.kind));
  return recent.map((s) => {
    const files = [...new Set(s.edited.map((e) => e.path).filter((p) => !p.startsWith(".sgx/")))];
    return {
      id: s.id,
      agent: s.agent,
      person,
      branch: s.branch,
      intent: (s.intent.split("\n")[0] ?? "").slice(0, 200),
      state: s.state === "working" ? "working" : "ended",
      ended: s.ended,
      areas: [...new Set(files.map(areaOf))],
      files,
      symbols: s.state === "working" ? symbols.filter((x) => files.includes(x.path)).map((x) => `${x.path}#${x.qualname}`).slice(0, 100) : [],
    };
  });
}

/** Post this clone's summaries and read everyone else's into the cache. Never throws; an error is cached. */
export async function syncRelay(graph: Graph, sessions: SessionView[], person: string, opts: { fetch?: typeof fetch; now?: number } = {}): Promise<RelayCache | null> {
  const config = readRelayConfig(graph.root);
  if (!config) return null;
  const f = opts.fetch ?? fetch;
  const now = opts.now ?? Date.now();
  const repo = repoId(graph.root);
  const headers: Record<string, string> = { "content-type": "application/json", ...(config.token ? { authorization: `Bearer ${config.token}` } : {}) };
  const previous = readRelayCache(graph.root);
  let cache: RelayCache;
  try {
    if (!repo) throw new Error("the relay identifies a repository by its first commit, and this one has no commits yet");
    const name = config.name ?? person;
    const post = await f(`${config.url}/v1/sessions`, { method: "POST", headers, body: JSON.stringify({ repo, client: config.client, sessions: localSummaries(graph, sessions, name, now) }), signal: AbortSignal.timeout(3000) });
    if (!post.ok) throw new Error(`relay answered ${post.status}: ${((await post.json().catch(() => ({}))) as { error?: string }).error ?? ""}`.trim());
    const get = await f(`${config.url}/v1/sessions?repo=${encodeURIComponent(repo)}`, { headers, signal: AbortSignal.timeout(3000) });
    if (!get.ok) throw new Error(`relay answered ${get.status}`);
    const rows = ((await get.json()) as { sessions: RelayEntry[] }).sessions;
    cache = { fetched: now, sessions: rows.filter((r) => r.client !== config.client) };
  } catch (e) {
    cache = { fetched: previous?.fetched ?? 0, sessions: previous?.sessions ?? [], error: (e as Error).message };
  }
  mkdirSync(join(graph.root, ".sgx/v2"), { recursive: true });
  writeFileSync(join(graph.root, RELAY_CACHE), JSON.stringify(cache));
  return cache;
}

/** Keep syncing while a long-running process (the UI or the MCP server) is up. */
export function startRelaySync(graph: Graph, load: () => SessionView[], person: () => string, everyMs = 30_000): () => void {
  if (!readRelayConfig(graph.root)) return () => {};
  let busy = false;
  const tick = () => {
    if (busy) return;
    busy = true;
    void syncRelay(graph, load(), person()).finally(() => (busy = false));
  };
  tick();
  const timer = setInterval(tick, everyMs);
  return () => clearInterval(timer);
}

export interface Overlap {
  local: SessionView;
  remote: RelayEntry;
  files: string[];
  symbols: string[];
}

/** A local session and a teammate's working session that edit the same files; same symbols when known. */
export function relayOverlaps(local: SessionView[], remote: RelayEntry[], localSymbols: string[] = []): Overlap[] {
  const out: Overlap[] = [];
  for (const r of remote.filter((x) => x.state === "working")) {
    for (const l of local.filter((x) => x.state === "working")) {
      const files = l.edited.map((e) => e.path).filter((p) => r.files.includes(p));
      if (!files.length) continue;
      out.push({ local: l, remote: r, files, symbols: r.symbols.filter((s) => localSymbols.includes(s)) });
    }
  }
  return out;
}

/** What an agent about to touch `path` should know about teammates' agents working on it. */
export function relayTouch(root: string, path: string, now = Date.now()): string {
  const on = teammates(root, now).filter((s) => s.state === "working" && s.files.includes(path));
  return on
    .map((s) => {
      const syms = s.symbols.filter((x) => x.startsWith(`${path}#`)).map((x) => x.slice(path.length + 1));
      return `- ${s.person}'s ${s.agent} agent is editing ${path} right now${s.branch ? ` on ${s.branch}` : ""} ("${s.intent.slice(0, 100)}")${syms.length ? `; it changed ${syms.slice(0, 5).join(", ")}` : ""}. Avoid changing the same symbols, or tell the person you are working with.`;
    })
    .join("\n");
}

export function relayStart(root: string, now = Date.now()): string {
  const on = teammates(root, now).filter((s) => s.state === "working");
  if (!on.length) return "";
  return `Teammates' agents working in this repository now: ${on
    .slice(0, 5)
    .map((s) => `${s.person} (${s.agent}${s.branch ? `, ${s.branch}` : ""}) in ${s.areas.slice(0, 3).join(", ") || "no files yet"}`)
    .join("; ")}.`;
}
