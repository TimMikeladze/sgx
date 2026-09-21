/**
 * Fill the recall tables (docs/recall.md) from three sources, each incremental through
 * `recall_cursor`: agent transcripts (a file is re-read only when its size or mtime moved), the
 * commit log `sgx index` already mined into `commits`, and local branches. Everything is redacted
 * before it is written.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Graph } from "../db/graph.ts";
import { git } from "../git/git.ts";
import { fxSessionFiles, mentionsRoot, opencodeStore, transcriptFiles } from "../improve/transcripts.ts";
import { envValues, redact } from "./redact.ts";
import { type Turn, readTurnsFx, readTurnsJsonl, readTurnsOpencode } from "./transcripts.ts";

/** Newest sessions read per agent on a run. */
export const RECALL_SESSIONS = 200;
/** Commits whose hunks are mapped to symbols on one run; the rest link by file until the next. */
export const RECALL_COMMITS = 200;
const EXCERPT = 240;

export interface IngestOptions {
  home?: string;
  /** Skip one source, for tests and for a hook that must stay fast. */
  skip?: ("turns" | "commits" | "branches")[];
}

export interface IngestResult {
  turns: number;
  commits: number;
  branches: number;
}

interface Link {
  path: string;
  handle?: string;
}

const oneLine = (s: string): string => s.replace(/\s+/g, " ").trim();
const excerptOf = (s: string): string => {
  const t = oneLine(s);
  return t.length > EXCERPT ? `${t.slice(0, EXCERPT - 1)}…` : t;
};

class Writer {
  private readonly bodyHash = new Map<string, { path: string; hash: string }>();
  constructor(
    private readonly graph: Graph,
    private readonly secrets: string[],
    private readonly head: string,
  ) {
    for (const s of graph
      .stmt<{ handle: string; path: string; body_hash: string }, []>("SELECT s.handle, f.path, s.body_hash FROM symbols s JOIN files f ON f.id = s.file_id")
      .all())
      this.bodyHash.set(`@${s.handle.replace(/^@/, "")}`, { path: s.path, hash: s.body_hash });
  }

  drop(where: string, ...args: string[]): void {
    const ids = this.graph.stmt<{ id: number }, string[]>(`SELECT id FROM recall_docs WHERE ${where}`).all(...args);
    for (const { id } of ids) {
      this.graph.stmt("DELETE FROM recall_fts WHERE rowid = ?").run(id);
      this.graph.stmt("DELETE FROM recall_links WHERE doc = ?").run(id);
      this.graph.stmt("DELETE FROM recall_docs WHERE id = ?").run(id);
    }
  }

  put(doc: { kind: string; ref: string; agent?: string; session?: string; ts: number; body: string; excerpt: string; links: Link[] }): void {
    this.drop("kind = ? AND ref = ?", doc.kind, doc.ref);
    const body = redact(doc.body, this.secrets);
    const excerpt = redact(doc.excerpt, this.secrets);
    const row = this.graph
      .stmt<{ id: number }, [string, string, string, string, number, string, number, string]>(
        "INSERT INTO recall_docs (kind, ref, agent, session, ts, head, epoch, excerpt) VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING id",
      )
      .get(doc.kind, doc.ref, doc.agent ?? "", doc.session ?? "", doc.ts, this.head, this.graph.epoch(), excerpt)!;
    this.graph.stmt("INSERT INTO recall_fts (rowid, body) VALUES (?, ?)").run(row.id, body);
    const ins = this.graph.stmt("INSERT INTO recall_links (doc, path, handle, body_hash) VALUES (?, ?, ?, ?)");
    const seen = new Set<string>();
    for (const l of doc.links) {
      const sym = l.handle ? this.bodyHash.get(l.handle) : undefined;
      if (l.handle && !sym) continue;
      const path = sym?.path ?? l.path;
      const key = `${path}\0${l.handle ?? ""}`;
      if (!path || seen.has(key)) continue;
      seen.add(key);
      ins.run(row.id, path, l.handle ?? "", sym?.hash ?? "");
    }
  }
}

const cursor = (graph: Graph, source: string): string | undefined =>
  graph.stmt<{ position: string }, [string]>("SELECT position FROM recall_cursor WHERE source = ?").get(source)?.position;
const setCursor = (graph: Graph, source: string, position: string): void => {
  graph.stmt("INSERT OR REPLACE INTO recall_cursor (source, position) VALUES (?, ?)").run(source, position);
};

const forgotten = (graph: Graph, session: string): boolean => cursor(graph, `forgot:${session}`) !== undefined;

function putTurns(w: Writer, turns: Turn[]): number {
  for (const t of turns) {
    w.put({
      kind: "turn",
      ref: `${t.session}:${t.index}`,
      agent: t.agent,
      session: t.session,
      ts: t.ts,
      body: [t.prompt, t.text, t.paths.join(" ")].join("\n"),
      excerpt: excerptOf(t.text),
      links: [...t.paths.map((path) => ({ path })), ...t.handles.map((handle) => ({ path: "", handle }))],
    });
  }
  return turns.length;
}

async function ingestTurns(graph: Graph, w: Writer, root: string, home: string): Promise<number> {
  let n = 0;
  const files = transcriptFiles(root, home);
  const sources: { file: string; read: () => Promise<Turn[]> }[] = [
    ...files.claude.slice(0, RECALL_SESSIONS).map((file) => ({ file, read: async () => readTurnsJsonl(file, "claude", root) })),
    ...files.codex.map((file) => ({ file, read: async () => ((await mentionsRoot(file, root)) ? readTurnsJsonl(file, "codex", root) : []) })),
    ...fxSessionFiles(home)
      .slice(0, RECALL_SESSIONS)
      .map((file) => ({ file, read: async () => readTurnsFx(file, root) })),
  ];
  for (const { file, read } of sources) {
    let pos: string;
    try {
      const st = statSync(file);
      pos = `${st.size}:${Math.floor(st.mtimeMs)}`;
    } catch {
      continue;
    }
    if (cursor(graph, file) === pos) continue;
    const turns = (await read()).filter((t) => !forgotten(graph, t.session));
    graph.tx(() => {
      for (const s of new Set(turns.map((t) => t.session))) w.drop("kind = 'turn' AND session = ?", s);
      n += putTurns(w, turns);
      setCursor(graph, file, pos);
    });
  }
  const store = opencodeStore(home, home === homedir() ? process.env : {});
  if (existsSync(store)) {
    const pos = String(Math.floor(statSync(store).mtimeMs));
    if (cursor(graph, store) !== pos) {
      const turns = readTurnsOpencode(store, root, RECALL_SESSIONS).filter((t) => !forgotten(graph, t.session));
      graph.tx(() => {
        for (const s of new Set(turns.map((t) => t.session))) w.drop("kind = 'turn' AND session = ?", s);
        n += putTurns(w, turns);
        setCursor(graph, store, pos);
      });
    }
  }
  return n;
}

/** New-side line ranges of each file each commit touched, from one `git show -U0` over many commits. */
export async function commitHunks(root: string, shas: string[]): Promise<Map<string, Map<string, [number, number][]>>> {
  const out = new Map<string, Map<string, [number, number][]>>();
  if (shas.length === 0) return out;
  const r = await git(root, ["show", "-U0", "--no-color", "--no-renames", "--format=%x00%H", ...shas]);
  if (r.code !== 0) return out;
  let sha = "";
  let path = "";
  for (const line of r.stdout.split("\n")) {
    if (line.startsWith("\0")) {
      sha = line.slice(1).trim();
      out.set(sha, new Map());
    } else if (line.startsWith("+++ ")) {
      path = line.startsWith("+++ b/") ? line.slice(6) : "";
    } else if (line.startsWith("@@") && sha && path) {
      const m = /\+(\d+)(?:,(\d+))?/.exec(line);
      if (!m) continue;
      const start = Number(m[1]);
      const len = m[2] === undefined ? 1 : Number(m[2]);
      const files = out.get(sha)!;
      if (!files.has(path)) files.set(path, []);
      files.get(path)!.push([start, start + Math.max(len, 1) - 1]);
    }
  }
  return out;
}

async function ingestCommits(graph: Graph, w: Writer, root: string): Promise<number> {
  const fresh = graph
    .stmt<{ sha: string; subject: string; body: string; author_ts: number }, []>(
      "SELECT sha, subject, body, author_ts FROM commits WHERE merge = 0 AND sha NOT IN (SELECT ref FROM recall_docs WHERE kind = 'commit') ORDER BY author_ts DESC",
    )
    .all();
  if (fresh.length === 0) return 0;
  const hunks = await commitHunks(root, fresh.slice(0, RECALL_COMMITS).map((c) => c.sha));
  const files = graph.stmt<{ path: string }, [string]>("SELECT path FROM commit_files WHERE sha = ?");
  // The innermost symbols a hunk overlaps; hunk lines are the commit's, the symbols today's.
  const overlap = graph.stmt<{ handle: string }, [string, number, number]>(
    "SELECT s.handle FROM symbols s JOIN files f ON f.id = s.file_id WHERE f.path = ? AND s.start_line <= ? AND s.end_line >= ? ORDER BY (s.end_line - s.start_line) LIMIT 2",
  );
  graph.tx(() => {
    for (const c of fresh) {
      const paths = files.all(c.sha).map((f) => f.path);
      const links: Link[] = paths.map((path) => ({ path }));
      for (const [path, ranges] of hunks.get(c.sha) ?? []) {
        for (const [a, b] of ranges) {
          for (const s of overlap.all(path, b, a)) if (links.length < 200) links.push({ path, handle: `@${s.handle.replace(/^@/, "")}` });
        }
      }
      w.put({
        kind: "commit",
        ref: c.sha,
        // `commits` keeps git's seconds; recall keeps milliseconds like the transcripts.
        ts: c.author_ts * 1000,
        body: [c.subject, c.body, paths.join(" ")].join("\n"),
        excerpt: `${c.sha.slice(0, 7)} ${excerptOf(c.subject)}`,
        links,
      });
    }
  });
  return fresh.length;
}

async function defaultBranch(root: string, names: string[]): Promise<string | undefined> {
  const r = await git(root, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]);
  const remote = r.code === 0 ? r.stdout.trim().replace(/^origin\//, "") : "";
  return [remote, "main", "master", "trunk"].find((n) => n && names.includes(n));
}

async function ingestBranches(graph: Graph, w: Writer, root: string): Promise<number> {
  const r = await git(root, ["for-each-ref", "--format=%(refname:short)%09%(objectname)%09%(committerdate:unix)", "refs/heads"]);
  if (r.code !== 0) return 0;
  const branches = r.stdout
    .split("\n")
    .filter(Boolean)
    .map((l) => {
      const [name = "", sha = "", ts = "0"] = l.split("\t");
      return { name, sha, ts: Number(ts) * 1000 };
    });
  const base = await defaultBranch(root, branches.map((b) => b.name));
  let n = 0;
  const live = new Set<string>();
  for (const b of branches) {
    if (b.name === base) continue;
    live.add(b.name);
    if (cursor(graph, `branch:${b.name}`) === b.sha) continue;
    const log = await git(root, ["log", "--no-merges", "--format=%s", "-n", "50", base ? `${base}..${b.name}` : b.name]);
    const subjects = log.code === 0 ? log.stdout.split("\n").filter(Boolean) : [];
    const diff = base ? await git(root, ["diff", "--name-only", `${base}...${b.name}`]) : undefined;
    const paths = diff?.code === 0 ? diff.stdout.split("\n").filter(Boolean).slice(0, 200) : [];
    graph.tx(() => {
      w.put({
        kind: "branch",
        ref: b.name,
        ts: b.ts,
        body: [b.name.replace(/[/_-]/g, " "), ...subjects, paths.join(" ")].join("\n"),
        excerpt: `${b.name} · ${subjects.length} commit${subjects.length === 1 ? "" : "s"} ahead${subjects[0] ? ` · ${excerptOf(subjects[0])}` : ""}`,
        links: paths.map((path) => ({ path })),
      });
      setCursor(graph, `branch:${b.name}`, b.sha);
    });
    n++;
  }
  // A deleted branch is not in-flight work any more.
  graph.tx(() => {
    for (const { ref } of graph.stmt<{ ref: string }, []>("SELECT ref FROM recall_docs WHERE kind = 'branch'").all()) {
      if (live.has(ref)) continue;
      w.drop("kind = 'branch' AND ref = ?", ref);
      graph.stmt("DELETE FROM recall_cursor WHERE source = ?").run(`branch:${ref}`);
    }
  });
  return n;
}

/** `recall.enabled = false` in `.sgx/config.json` turns recall off. */
export function recallEnabled(root: string): boolean {
  try {
    const cfg = JSON.parse(readFileSync(join(root, ".sgx", "config.json"), "utf8"));
    return cfg?.recall?.enabled !== false;
  } catch {
    return true;
  }
}

export async function ingestRecall(graph: Graph, opts: IngestOptions = {}): Promise<IngestResult> {
  const root = graph.root;
  const result: IngestResult = { turns: 0, commits: 0, branches: 0 };
  if (!recallEnabled(root)) return result;
  const head = (await git(root, ["rev-parse", "HEAD"])).stdout.trim();
  const w = new Writer(graph, await envValues(root), head);
  const skip = new Set(opts.skip ?? []);
  if (!skip.has("turns")) result.turns = await ingestTurns(graph, w, root, opts.home ?? homedir());
  if (!skip.has("commits")) result.commits = await ingestCommits(graph, w, root);
  if (!skip.has("branches")) result.branches = await ingestBranches(graph, w, root);
  return result;
}

/** Delete recall rows: one session, everything since a time, or all of it. */
export function forgetRecall(graph: Graph, what: { session?: string; since?: number; all?: boolean }): number {
  const ids =
    what.all ? graph.stmt<{ id: number }, []>("SELECT id FROM recall_docs").all()
    : what.session ? graph.stmt<{ id: number }, [string, string]>("SELECT id FROM recall_docs WHERE session = ? OR ref LIKE ?").all(what.session, `${what.session}:%`)
    : graph.stmt<{ id: number }, [number]>("SELECT id FROM recall_docs WHERE kind = 'turn' AND ts >= ?").all(what.since ?? Number.MAX_SAFE_INTEGER);
  graph.tx(() => {
    for (const { id } of ids) {
      graph.stmt("DELETE FROM recall_fts WHERE rowid = ?").run(id);
      graph.stmt("DELETE FROM recall_links WHERE doc = ?").run(id);
      graph.stmt("DELETE FROM recall_docs WHERE id = ?").run(id);
    }
    // A forgotten session must not come straight back when its transcript is re-read.
    if (what.session) setCursor(graph, `forgot:${what.session}`, String(Date.now()));
    if (what.all) graph.stmt("DELETE FROM recall_cursor WHERE source LIKE 'branch:%'").run();
  });
  return ids.length;
}

const lastIngest = new Map<string, number>();

/** `ingestRecall` at most once per `everyMs` per graph: a long-lived MCP server calls it per query. */
export async function freshRecall(graph: Graph, everyMs = 30_000, now = Date.now()): Promise<void> {
  const last = lastIngest.get(graph.dbPath) ?? 0;
  if (now - last < everyMs) return;
  lastIngest.set(graph.dbPath, now);
  await ingestRecall(graph);
}
