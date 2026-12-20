/**
 * The v2 web UI server (docs/v2/design.md, "People"): a JSON API over notes, sessions, the atlas
 * and the review packet, plus one SSE stream that says "something changed" when the index epoch,
 * the notes directory or an agent transcript moves. Loopback only, like v1.
 */
import { existsSync, readdirSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { openGraph, type Graph } from "../db/graph.ts";
import { indexRepo } from "../index/indexer.ts";
import { SEED_PENDING, seedIndex } from "../index/seed.ts";
import { embedIndex } from "../search/vectors.ts";
import { olderSgxNotice } from "./older.ts";
import { answerMcp, CATCHING_UP, createV2Server, idleServer, noteAuthor } from "./mcp.ts";
import { enabledFor } from "./enabled.ts";
import { startIndexWorker } from "../index/worker-host.ts";
import { startWatcher } from "../watch/watcher.ts";
import { linkCommits } from "./commit-links.ts";
import { promptContext } from "./context.ts";
import { availableUpdate, checkUpdates } from "./updates.ts";
import { runtimeStatus, tryBuild } from "./runtime.ts";
import { doctor, inspectIndex } from "./doctor.ts";
import { renderTrace, trace } from "./trace.ts";
import { learn } from "./learn.ts";
import { metrics } from "./feedback.ts";
import { areaOf, buildAtlas } from "./areas.ts";
import { ask, renderAnswer } from "./ask.ts";
import { briefPaths, noteLine, noteRef, promptBrief, renderBrief, startBrief, touchBrief } from "./brief.ts";
import { areaFiles, fileTree, memoryState, shownCount, shownTo, sourceOf, wiring } from "./explore.ts";
import { author } from "./cli.ts";
import { anchorStates, findNote, freshness, KINDS, NOTES_DIR, readNotes, reanchorNotes, STATUSES, supersedeNote, updateNote, writeNote, writeNotesIndex, type Note, type NoteKind, type NoteStatus } from "./notes.ts";
import { buildDigest, buildHandoff, knowledgeGaps, renderDigest, renderHandoff } from "./handoff.ts";
import { renderMermaid, renderNeighbourhood } from "./graph.ts";
import { buildReview, renderReview } from "./review.ts";
import { GraphView } from "./graph.ts";
import { readReviews, saveReview, VERDICTS, type Verdict } from "./reviews.ts";
import { gitSync } from "../git/git.ts";
import { readSessions, transcriptSources, type SessionView } from "./sessions.ts";
import { readRelayCache, readRelayConfig, relayOverlaps, relayPerson, startRelaySync, teammates, type RelayEntry } from "./relay.ts";
import { repoPath } from "./paths.ts";
import { uiRoutes } from "./web-routes.ts";
import { projectDir, projectId, projectRoot, readProjects, rememberProject, scratchCheckout } from "./projects.ts";
import { offeredTools } from "./tools.ts";
import { folderPicker, listFolders, pickFolder } from "./folders.ts";
import { findRoot } from "../root.ts";
import pkg from "../../package.json" with { type: "json" };

const loadedBuild = tryBuild();
const HOST = "127.0.0.1";
export const V2_PORT = 4827;
const POLL_MS = 1500;
const CODE = /\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|cs|php|rb|lua)$/;
const TESTISH = /(^|\/)(test|tests|__tests__)\/|\.(test|spec)\.[a-z]+$/;

export interface NeedItem {
  kind: "question" | "proposed" | "stale" | "unverified" | "overlap";
  title: string;
  detail: string;
  /** Where the UI should go: a note slug, a session id, or the review. */
  link: { note?: string; session?: string; review?: boolean };
  ts: number;
}

function noteView(graph: Graph, n: Note) {
  const states = n.source === "note" ? anchorStates(graph, n) : n.anchors.map((anchor) => ({ anchor, state: "current" as const }));
  return { ...n, freshness: n.source === "note" ? freshness(states) : "current", anchorStates: states, area: n.anchors[0] ? anchorArea(n.anchors[0].path) : "" };
}

const strip = ({ events: _e, ...s }: SessionView) => s;

/** A directory anchor names its own area (`mod/` is `mod`); a file anchor is in its directory's. */
const anchorArea = (path: string): string => (path.endsWith("/") ? areaOf(`${path}x`) : areaOf(path));

export function needs(graph: Graph, notes: Note[], sessions: SessionView[], now = Date.now(), team: RelayEntry[] = []): NeedItem[] {
  const out: NeedItem[] = [];
  const created = (n: Note): number => Date.parse(n.created) || 0;
  for (const n of notes) {
    if (n.source !== "note" || n.status === "retired") continue;
    if (n.kind === "question") out.push({ kind: "question", title: n.title, detail: `asked by ${n.by || "someone"}; agents won't decide it`, link: { note: n.slug }, ts: created(n) });
    else if (n.status === "proposed") out.push({ kind: "proposed", title: n.title, detail: `${n.kind} proposed by ${n.by || "someone"}`, link: { note: n.slug }, ts: created(n) });
    else {
      const f = freshness(anchorStates(graph, n));
      if (f !== "current") out.push({ kind: "stale", title: n.title, detail: `accepted ${n.kind}; its code ${f === "missing" ? "is gone" : "changed"} since, confirm it still holds`, link: { note: n.slug }, ts: created(n) });
    }
  }
  for (const s of sessions) {
    // Prose and config edits don't call for a test run; code edits do.
    const code = s.edited.filter((e) => CODE.test(e.path) && !TESTISH.test(e.path));
    if (s.state === "working" || now - s.ended > 3 * 86_400_000 || !code.length) continue;
    const lastEdit = Math.max(...code.map((e) => e.ts));
    const tested = s.commands.some((c) => c.kind === "test" && c.ts >= lastEdit && c.ok);
    if (!tested) out.push({ kind: "unverified", title: s.intent.replace(/\s+/g, " ").slice(0, 120) || s.id, detail: `${s.agent} edited ${code.length} code file${code.length === 1 ? "" : "s"} and ended with no passing test run after its last edit`, link: { session: s.id }, ts: s.ended });
  }
  const working = sessions.filter((s) => s.state === "working");
  for (let i = 0; i < working.length; i++)
    for (let j = i + 1; j < working.length; j++) {
      const a = working[i]!;
      const b = working[j]!;
      const shared = a.edited.filter((e) => b.edited.some((x) => x.path === e.path)).map((e) => e.path);
      if (shared.length) out.push({ kind: "overlap", title: `${a.agent} and ${b.agent} are editing the same files`, detail: shared.slice(0, 3).join(", "), link: { session: a.id }, ts: now });
    }
  for (const o of relayOverlaps(sessions, team)) out.push({ kind: "overlap", title: `${o.remote.person}'s ${o.remote.agent} agent and your ${o.local.agent} agent are editing the same files`, detail: `${o.files.slice(0, 3).join(", ")}${o.remote.branch ? ` (theirs on ${o.remote.branch})` : ""}`, link: { session: o.local.id }, ts: now });
  const order = { overlap: 0, question: 1, stale: 2, unverified: 3, proposed: 4 } as const;
  return out.sort((x, y) => order[x.kind] - order[y.kind] || y.ts - x.ts);
}

export interface ActivityItem {
  id: string;
  kind: "session" | "commit";
  lane: string;
  who: "Claude" | "Codex" | "Person";
  start: number;
  end: number;
  label: string;
}

const ACTIVITY_DAYS = 30;

/** Sessions as intervals and commits as points over the last 30 days, for the timeline on Now. */
export function activity(graph: Graph, sessions: SessionView[], now = Date.now()): ActivityItem[] {
  const since = now - ACTIVITY_DAYS * 86_400_000;
  const out: ActivityItem[] = [];
  for (const s of sessions) {
    if (s.ended < since || !s.started) continue;
    const who = s.agent === "codex" ? "Codex" : "Claude";
    // A session shorter than the bar's minimum still has to be visible at a 30-day scale.
    out.push({ id: `session:${s.id}`, kind: "session", lane: `${who === "Codex" ? "Codex" : "Claude Code"} sessions`, who, start: Math.max(since, s.started), end: Math.max(s.ended, s.started + 3 * 3_600_000), label: s.intent.replace(/\s+/g, " ").slice(0, 100) || s.id });
  }
  const commits = graph.stmt<{ sha: string; subject: string; body: string; author_name: string; ts: number }, [number]>("SELECT sha, subject, body, author_name, author_ts AS ts FROM commits WHERE author_ts >= ? ORDER BY author_ts").all(Math.floor(since / 1000));
  for (const c of commits) {
    const who = /co-authored-by:\s*[^\n]*claude/i.test(c.body) ? "Claude" : /co-authored-by:\s*[^\n]*codex/i.test(c.body) ? "Codex" : "Person";
    out.push({ id: `commit:${c.sha}`, kind: "commit", lane: "Commits", who, start: c.ts * 1000, end: c.ts * 1000, label: `${c.subject} (${c.author_name}${who === "Person" ? "" : ` with ${who}`})` });
  }
  return out;
}

/** A cheap fingerprint of everything the UI shows: epoch, notes, transcripts. */
function fingerprint(graph: Graph, root: string): string {
  const dir = join(root, NOTES_DIR);
  let notes = "";
  if (existsSync(dir)) for (const f of readdirSync(dir)) notes += `${f}:${statSync(join(dir, f)).mtimeMs};`;
  const rdir = join(root, ".sgx", "reviews");
  if (existsSync(rdir)) for (const f of readdirSync(rdir)) notes += `r${f};`;
  const t = transcriptSources(root).slice(0, 5).map((s) => `${s.size}`).join(",");
  return `${graph.epoch()}|${notes}|${t}`;
}

export const TOOLS = ["start", "prompt", "open", "ask", "brief", "graph", "trace", "impact", "review"] as const;

const json = (value: unknown, status = 200): Response => Response.json(value, { status, headers: { "cache-control": "no-store" } });
const bad = (message: string, status = 400): Response => json({ error: message }, status);

interface ProjectContext {
  root: string;
  graph: Graph;
  /** Settles when there is an index to answer from: at once for a seeded or existing one. */
  ready: Promise<void>;
  /** Lines MCP answers carry while the index is a sibling's copy or its refresh failed. */
  notice: () => string;
  api: (req: Request, path: string, url: URL) => Promise<Response>;
  events: () => Response;
  stop: () => void;
}

/** One repository's graph, watcher, relay sync, API and event stream. */
async function openProject(root: string): Promise<ProjectContext> {
  const graph = openGraph(root, { seed: seedIndex });
  // Passes run on a worker (docs/v2/responsive-find.md). A seeded copy serves while its first pass
  // runs; an empty index has nothing to serve, so the page waits for it.
  const worker = startIndexWorker(graph);
  let failed = false;
  let refreshing = true;
  const first = indexRepo(graph).catch(() => { failed = true; }).finally(() => { refreshing = false; });
  const ready: Promise<void> = graph.epoch() === 0 ? first.then(() => {}) : Promise.resolve();
  // Vectors follow the index in the background; the first start fetches the model, once per daemon.
  let embedding: Promise<unknown> | null = null;
  // Vectors serve agents' find and explore; a project sgx is off for never loads the model.
  const embed = (): void => {
    if (!embedding && enabledFor(root)) embedding = embedIndex(graph, { download: true, view: true }).catch(() => null).finally(() => (embedding = null));
  };
  // Watch before the first pass completes, so edits during startup are observed.
  // A commit lands as a full index pass (the watcher follows HEAD); link its hunks to symbols then.
  const watcher = startWatcher(graph, {
    debounceMs: 300, reconcileMs: 300_000,
    onReconciled: () => { failed = false; },
    onIndexed: () => {
      void linkCommits(graph).catch(() => {});
      embed();
    },
  });
  void first.then(() => {
    void linkCommits(graph).catch(() => {});
    embed();
    writeNotesIndex(root);
  });
  const notice = (): string => [failed ? "SGX could not refresh the index. Run sgx doctor before relying on these results." : "", graph.getMeta(SEED_PENDING) === "1" ? CATCHING_UP : "", olderSgxNotice(graph)].filter(Boolean).join("\n");
  // Whoever clicks in the page is a person, even when an agent started the server: attribute to git's user.
  const person = (): string => author(root, {});
  const load = () => {
    const notes = readNotes(root, graph);
    const sessions = readSessions(root);
    return { notes, sessions };
  };

  const stopRelay = startRelaySync(graph, () => readSessions(root), () => relayPerson(root));
  const relayStatus = () => {
    const c = readRelayConfig(root);
    const cache = readRelayCache(root);
    return c ? { url: c.url, fetched: cache?.fetched ?? 0, ...(cache?.error ? { error: cache.error } : {}) } : null;
  };

  const api = async (req: Request, path: string, url: URL): Promise<Response> => {
    const q = (k: string) => url.searchParams.get(k) ?? "";
    if (req.method === "GET") {
      switch (path) {
        case "metrics": return json(metrics(root));
        case "doctor": return json(doctor(root));
        case "health": {
          void checkUpdates();
          const disk = tryBuild();
          const { warnings } = runtimeStatus(root, disk);
          const update = availableUpdate();
          if (update) warnings.push(update);
          if (disk && loadedBuild && loadedBuild.id !== disk.id) warnings.push("SGX changed on disk. The daemon reloads within 20 seconds; refresh the page after that.");
          const index = inspectIndex(root);
          if (failed) warnings.push("Index refresh failed. Run sgx doctor to check this checkout.");
          else if (index.status !== "current") {
            if (refreshing) warnings.push("Refreshing the index. Search results may be incomplete.");
            else if (index.status === "stale") warnings.push("The index is stale. SGX will retry automatically. Run sgx index to refresh now.");
            else warnings.push(`Index ${index.status}. Run sgx doctor to check this checkout.`);
          }
          return json({ warnings });
        }
        case "learning": return json(learn(graph, [], { dryRun: true }));
        case "overview": {
          const { notes, sessions } = load();
          const atlas = buildAtlas(graph, notes, sessions);
          return json({ atlas, sessions: sessions.slice(0, 40).map(strip), needs: needs(graph, notes, sessions, Date.now(), teammates(root)), team: teammates(root), relay: relayStatus(), notes: notes.filter((n) => n.source === "note" && n.status !== "retired").length, memory: memoryState(root, notes, atlas.areas), author: person(), activity: activity(graph, sessions), gaps: knowledgeGaps(atlas, notes), digest: buildDigest(graph, atlas, notes, sessions, readReviews(root), 7) });
        }
        case "area": {
          const { notes, sessions } = load();
          const atlas = buildAtlas(graph, notes, sessions);
          const area = atlas.areas.find((a) => a.key === q("key"));
          if (!area) return bad(`no area ${q("key")}`, 404);
          const inArea = (p: string) => areaOf(p.replace(/\/+$/, "")) === area.key || p.replace(/\/+$/, "") === area.key;
          return json({
            area,
            incoming: atlas.edges.filter((e) => e.to === area.key).sort((a, b) => b.count - a.count),
            outgoing: atlas.edges.filter((e) => e.from === area.key).sort((a, b) => b.count - a.count),
            notes: notes.filter((n) => n.status !== "retired" && n.anchors.some((a) => inArea(a.path))).map((n) => noteView(graph, n)),
            sessions: sessions.filter((s) => s.edited.some((e) => inArea(e.path))).slice(0, 12).map(strip),
            ...areaFiles(graph, notes, area.key),
          });
        }
        case "sessions":
          return json(load().sessions.map(strip));
        case "session": {
          const { notes, sessions } = load();
          const s = sessions.find((x) => x.id === q("id"));
          if (!s) return bad(`no session ${q("id")}`, 404);
          const lastEdit = s.edited.length ? Math.max(...s.edited.map((e) => e.ts)) : 0;
          const written = notes.filter((n) => s.edited.some((e) => e.path === n.file) || n.by.includes(s.id.slice(0, 8)));
          return json({ session: s, areas: [...new Set(s.edited.map((e) => areaOf(e.path)))], lastEdit, testedAfter: s.commands.some((c) => c.kind === "test" && c.ok && c.ts >= lastEdit), notes: written.map((n) => noteView(graph, n)), shown: shownTo(root, notes, s.id) });
        }
        case "notes":
          return json(load().notes.map((n) => noteView(graph, n)));
        case "note": {
          const n = findNote(readNotes(root, graph), q("slug"));
          if (!n) return bad(`no note ${q("slug")}`, 404);
          const { notes, sessions } = load();
          const paths = [...new Set(n.anchors.map((a) => a.path).filter((p) => existsSync(join(root, p)) && statSync(join(root, p)).isFile()))].slice(0, 3);
          // What touched the note's code after it was written: the evidence for "still holds".
          const since = (Date.parse(n.created) || 0) / 1000;
          const view = new GraphView({ graph, notes, reviews: [], sessions, atlas: { project: { name: "", summary: "" }, areas: [], edges: [] } });
          const commits = [...new Map(paths.flatMap((p) => view.commitsOf(p)).filter((c) => c.author_ts >= since).map((c) => [c.sha, { sha: c.sha, subject: c.subject, author: c.author_name, ts: c.author_ts * 1000, insertions: c.insertions, deletions: c.deletions }])).values()].sort((a, b) => b.ts - a.ts).slice(0, 12);
          return json({ note: noteView(graph, n), brief: briefPaths(graph, [], sessions, paths), commitsSince: commits, supersededBy: notes.filter((x) => x.supersedes === n.slug).map((x) => x.slug), delivered: n.source === "note" ? noteLine(noteRef(graph, n), true) : "", shownTo: shownCount(root, n.slug) });
        }
        case "session/handoff": {
          const { notes, sessions } = load();
          const sess = sessions.find((x) => x.id === q("id"));
          if (!sess) return bad(`no session ${q("id")}`, 404);
          return new Response(renderHandoff(buildHandoff(graph, sess, notes)), { headers: { "content-type": "text/markdown; charset=utf-8" } });
        }
        case "digest": {
          const { notes, sessions } = load();
          const days = Number(q("days") || 7);
          const d = buildDigest(graph, buildAtlas(graph, notes, sessions), notes, sessions, readReviews(root), Number.isInteger(days) && days > 0 ? days : 7);
          if (q("format") === "md") return new Response(renderDigest(d), { headers: { "content-type": "text/markdown; charset=utf-8" } });
          return json(d);
        }
        case "review": {
          const { notes, sessions } = load();
          const base = q("base");
          const r = await buildReview(graph, notes, sessions, base ? { base } : {});
          if (q("format") === "pr") return new Response(renderReview(r, { markdown: true }), { headers: { "content-type": "text/markdown; charset=utf-8" } });
          return json(r);
        }
        case "graph": {
          const { notes, sessions } = load();
          const view = new GraphView({ graph, notes, reviews: readReviews(root), sessions, atlas: buildAtlas(graph, notes, sessions) });
          const id = view.resolve(q("id"));
          const hood = id ? view.neighbourhood(id, { full: q("all") === "1" }) : null;
          if (!hood) return bad(`nothing in the graph matches "${q("id")}"`, 404);
          if (q("format") === "mermaid") return new Response(renderMermaid(hood), { headers: { "content-type": "text/plain; charset=utf-8" } });
          return json(hood);
        }
        case "graph/search": {
          const { notes, sessions } = load();
          const view = new GraphView({ graph, notes, reviews: readReviews(root), sessions, atlas: buildAtlas(graph, notes, sessions) });
          return json(view.search(q("q"), 24));
        }
        case "reviews":
          return json(readReviews(root).map(({ body: _b, ...r }) => r));
        case "tree": {
          const { notes, sessions } = load();
          return json(fileTree(graph, notes, sessions));
        }
        case "source": {
          const src = sourceOf(graph, readNotes(root, graph), q("path"));
          if (!src) return bad(`${q("path") || "that path"} is not in the index`, 404);
          return json(src);
        }
        case "wiring":
          return json(await wiring(root));
        case "tool": {
          try {
            const text = await tool(q("name"), q("input").trim());
            return text === null ? bad(`tool must be one of ${TOOLS.join(", ")}`) : json({ name: q("name"), text });
          } catch (e) {
            return bad((e as Error).message);
          }
        }
        case "ask": {
          const question = q("q").trim();
          if (!question) return bad("ask needs ?q=");
          const { notes, sessions } = load();
          return json(await ask(graph, buildAtlas(graph, notes, sessions), notes, sessions, question, readReviews(root)));
        }
      }
    }
    if (req.method === "POST") {
      let body: Record<string, unknown>;
      try {
        body = (await req.json()) as Record<string, unknown>;
      } catch {
        return bad("the body must be JSON");
      }
      const slug = String(body.slug ?? "");
      try {
        switch (path) {
          case "learning": {
            if (req.headers.get("origin") && req.headers.get("origin") !== url.origin) return bad("local requests only", 403);
            if (body.action === "scan") return json(learn(graph, readSessions(root)));
            if (!slug || (body.action !== "promote" && body.action !== "dismiss")) return bad("choose a draft and action");
            return json(learn(graph, [], { [body.action]: slug }));
          }
          case "note/status": {
            const status = String(body.status) as NoteStatus;
            if (!STATUSES.includes(status)) return bad(`status must be one of ${STATUSES.join(", ")}`);
            return json(updateNote(root, graph, slug, { status }));
          }
          case "note/answer": {
            const choice = String(body.choice ?? "").trim();
            const n = findNote(readNotes(root), slug);
            if (!n || n.kind !== "question") return bad("answer needs the slug of a question");
            if (!choice) return bad("answer needs the choice");
            return json(updateNote(root, graph, n.slug, { kind: "decision", status: "accepted", body: `${n.body}\n\nDecision: ${choice} (${person()})`.trim() }));
          }
          case "note/edit": {
            const anchors = Array.isArray(body.anchors) ? body.anchors.map(String) : undefined;
            return json(updateNote(root, graph, slug, { ...(body.title !== undefined ? { title: String(body.title) } : {}), ...(body.kind ? { kind: String(body.kind) as NoteKind } : {}), ...(body.body !== undefined ? { body: String(body.body) } : {}), ...(anchors ? { anchors } : {}) }));
          }
          case "note/supersede": {
            const kind = String(body.kind) as NoteKind;
            if (!KINDS.includes(kind)) return bad(`kind must be one of ${KINDS.join(", ")}`);
            return json(supersedeNote(root, graph, slug, { kind, title: String(body.title ?? ""), body: String(body.body ?? ""), anchors: Array.isArray(body.anchors) ? body.anchors.map(String) : [], by: person(), status: "accepted" }));
          }
          case "note/reanchor":
            return json(reanchorNotes(root, graph, { slug }));
          case "ask/explain": {
            const question = String(body.q ?? "").trim();
            if (!question) return bad("explain needs q");
            const { notes, sessions } = load();
            const { explain } = await import("./ask.ts");
            const { ClaudeCli } = await import("./distill.ts");
            return json(await explain(await ask(graph, buildAtlas(graph, notes, sessions), notes, sessions, question, readReviews(root)), new ClaudeCli(String(body.model ?? "sonnet"))));
          }
          case "session/distill": {
            const { notes, sessions } = load();
            const sess = sessions.find((x) => x.id === String(body.id ?? ""));
            if (!sess) return bad(`no session ${String(body.id ?? "")}`, 404);
            const { distill, ClaudeCli } = await import("./distill.ts");
            const r = await distill(graph, sess, notes, new ClaudeCli(String(body.model ?? "sonnet")));
            return json({ written: r.written, rejected: r.rejected, model: r.model });
          }
          case "review/save": {
            const verdict = String(body.verdict) as Verdict;
            if (!VERDICTS.includes(verdict)) return bad(`verdict must be one of ${VERDICTS.join(", ")}`);
            const { notes, sessions } = load();
            const packet = await buildReview(graph, notes, sessions, body.base ? { base: String(body.base) } : {});
            const head = gitSync(root, ["rev-parse", "HEAD"]).stdout.trim();
            return json(saveReview(root, packet, { verdict, comment: String(body.comment ?? ""), by: person(), head }));
          }
          case "note": {
            const kind = String(body.kind) as NoteKind;
            if (!KINDS.includes(kind)) return bad(`kind must be one of ${KINDS.join(", ")}`);
            const anchors = Array.isArray(body.anchors) ? body.anchors.map(String) : [];
            return json(writeNote(root, graph, { kind, title: String(body.title ?? ""), body: String(body.body ?? ""), anchors, by: person(), status: body.status === "accepted" ? "accepted" : "proposed" }));
          }
        }
      } catch (e) {
        return bad((e as Error).message);
      }
    }
    return bad(`no ${req.method} /api/${path}`, 404);
  };

  /** The text an agent receives from a hook (`start`, `prompt`, `open`) or an MCP tool, for the console on Agents. */
  const tool = async (name: string, input: string): Promise<string | null> => {
    const { notes, sessions } = load();
    const need = (what: string): void => {
      if (!input) throw new Error(`${name} needs ${what}`);
    };
    const inRepo = (p: string): string => {
      const rel = repoPath(root, p);
      if (rel === null) throw new Error(`outside the repository: ${p}`);
      return rel;
    };
    switch (name) {
      case "start":
        return startBrief(notes, sessions, "");
      case "prompt":
        need("a prompt");
        return [promptBrief(graph, notes, sessions, input, "", () => true).text, (await promptContext(graph, input, { notes })).text].filter(Boolean).join("\n\n");
      case "open":
        need("a path");
        return touchBrief(graph, notes, inRepo(input), () => true).text;
      case "ask":
        need("a question");
        return renderAnswer(await ask(graph, buildAtlas(graph, notes, sessions), notes, sessions, input, readReviews(root)));
      case "brief":
        need("one or more paths");
        return renderBrief(briefPaths(graph, notes, sessions, input.split(/[\s,]+/).filter(Boolean).map(inRepo)));
      case "trace":
      case "impact":
        need("a question, symbol or path");
        return renderTrace(await trace(graph, input, { reverse: name === "impact" }));
      case "graph": {
        need("a path, path#symbol, sha, area, note slug or words");
        const view = new GraphView({ graph, notes, reviews: readReviews(root), sessions, atlas: buildAtlas(graph, notes, sessions) });
        const id = view.resolve(input);
        const hood = id ? view.neighbourhood(id) : null;
        if (!hood) throw new Error(`nothing in the graph matches "${input}"`);
        return renderNeighbourhood(hood);
      }
      case "review":
        return renderReview(await buildReview(graph, notes, sessions, input ? { base: input } : {}));
    }
    return null;
  };

  const events = (): Response => {
    let timer: ReturnType<typeof setInterval> | undefined;
    const stream = new ReadableStream({
      start(ctrl) {
        const enc = new TextEncoder();
        let last = fingerprint(graph, root);
        ctrl.enqueue(enc.encode(`data: ${JSON.stringify({ at: Date.now() })}\n\n`));
        timer = setInterval(() => {
          try {
            const fp = fingerprint(graph, root);
            if (fp !== last) {
              last = fp;
              ctrl.enqueue(enc.encode(`data: ${JSON.stringify({ at: Date.now() })}\n\n`));
            } else ctrl.enqueue(enc.encode(": keep-alive\n\n"));
          } catch {
            clearInterval(timer);
          }
        }, POLL_MS);
      },
      cancel() {
        clearInterval(timer);
      },
    });
    return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" } });
  };

  return {
    root,
    graph,
    ready,
    notice,
    api,
    events,
    stop: () => {
      stopRelay();
      void watcher.stop().then(() => worker.stop());
      graph.close();
    },
  };
}

export interface ServeOptions {
  /** Ports to try in order; 0 lets the OS pick. Default: `port`, the next two, then 0. */
  ports?: number[];
  port?: number;
  /** Bind beside a predecessor daemon so the handoff drops nothing (docs/v2/shared-mcp.md). */
  reusePort?: boolean;
  /** A daemon-level warning, added to MCP answers. */
  warning?: () => string;
  quiet?: boolean;
}

/** Projects opened by MCP or the switcher close after this long without a request or an open page. */
const IDLE_MS = 30 * 60_000;
const LOOPBACK = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/;

interface Open {
  root: string;
  ctx: Promise<ProjectContext>;
  used: number;
  streams: number;
}

export async function serveV2(root: string, options: number | ServeOptions = {}): Promise<{ url: string; port: number; stop: () => void; drain: () => Promise<void>; close: () => void }> {
  const opts: ServeOptions = typeof options === "number" ? { port: options } : options;
  // Projects other than `root` open on first use (docs/v2/project-switcher.md).
  rememberProject(root);
  const home = projectId(root);
  const open = new Map<string, Open>();
  const openRoot = (target: string): Open => {
    const id = projectId(target);
    let o = open.get(id);
    if (!o) {
      if (target !== root) rememberProject(target);
      const ctx = openProject(target);
      o = { root: target, ctx, used: Date.now(), streams: 0 };
      ctx.catch(() => open.delete(id));
      open.set(id, o);
    }
    o.used = Date.now();
    return o;
  };
  const contextFor = (id: string): Open | undefined => {
    const o = open.get(id);
    if (o) {
      o.used = Date.now();
      return o;
    }
    const target = id === home ? root : readProjects().find((p) => projectId(p.root) === id)?.root;
    return target ? openRoot(target) : undefined;
  };
  const sweep = setInterval(() => {
    for (const [id, o] of open) {
      if (id === home || o.streams > 0 || Date.now() - o.used < IDLE_MS) continue;
      open.delete(id);
      void o.ctx.then((c) => c.stop(), () => {});
    }
  }, 60_000);
  sweep.unref();
  void checkUpdates();
  // Listen before the first index pass: in a big tree it runs for minutes, and a silent terminal reads
  // as a hang. API requests wait on the context, as they do for any project opened on first use.
  const started = Date.now();
  const opening = openRoot(root).ctx.then((c) => c.ready);
  const projects = async (req: Request): Promise<Response> => {
    if (req.method === "POST") {
      const { path } = (await req.json().catch(() => ({}))) as { path?: string };
      let target: string;
      try {
        target = projectRoot(String(path ?? ""));
      } catch (e) {
        return bad((e as Error).message);
      }
      rememberProject(target);
      return json({ id: projectId(target) });
    }
    // Worktrees and temp clones stay in the registry, so `?p=` still opens them, but only show while open.
    const list = readProjects().filter((p) => p.root === root || open.has(projectId(p.root)) || !scratchCheckout(p.root));
    if (!list.some((p) => p.root === root)) list.unshift({ root, name: basename(root), opened: Date.now() });
    return json({ home, picker: !!folderPicker(), projects: list.map((p) => ({ id: projectId(p.root), name: p.name, root: p.root, opened: p.opened, open: open.has(projectId(p.root)) })) });
  };
  // One folder dialog at a time: a second click while one is up would stack another behind it.
  let picking = false;
  const pick = async (req: Request): Promise<Response> => {
    // JSON only, so a page on another origin can't open a dialog without a preflight it won't pass.
    if (req.method !== "POST" || !(req.headers.get("content-type") ?? "").includes("application/json")) return bad("POST JSON", 405);
    const origin = req.headers.get("origin");
    if (origin && !LOOPBACK.test(origin.replace(/^https?:\/\//, ""))) return bad("forbidden origin", 403);
    const picker = folderPicker();
    if (!picker) return bad("no folder dialog on this machine; type the path", 501);
    if (picking) return bad("a folder dialog is already open", 409);
    picking = true;
    try {
      return json({ path: await pickFolder(picker) });
    } catch (e) {
      return bad((e as Error).message, 500);
    } finally {
      picking = false;
    }
  };

  // `x-sgx-root` is resolved with git once per distinct value.
  const roots = new Map<string, string>();
  const resolveRoot = (raw: string): string => {
    let r = roots.get(raw);
    if (!r) {
      r = findRoot(projectDir(raw));
      if (roots.size > 500) roots.clear();
      roots.set(raw, r);
    }
    return r;
  };
  const mcp = async (req: Request, url: URL): Promise<Response> => {
    const headers = { "x-sgx-build": loadedBuild?.id ?? "" };
    const reply = (res: Response): Response => {
      for (const [k, v] of Object.entries(headers)) res.headers.set(k, v);
      return res;
    };
    // Stateless: there is no session to delete, and nothing is ever pushed on a GET stream.
    if (req.method === "DELETE") return reply(new Response(null, { status: 200 }));
    if (req.method !== "POST") return reply(new Response("POST only", { status: 405, headers: { allow: "POST, DELETE" } }));
    const decode = (v: string, f: (s: string) => string) => { try { return f(v); } catch { return v; } };
    const header = req.headers.get("x-sgx-root");
    const raw = header ? decode(header, decodeURI) : url.searchParams.get("root") || "";
    let target: string;
    try {
      if (!raw || raw.includes("${")) throw new Error("say which project: send the x-sgx-root header (or ?root=) with the repository's path");
      target = resolveRoot(raw);
    } catch (e) {
      return reply(Response.json({ jsonrpc: "2.0", id: null, error: { code: -32602, message: `sgx: ${(e as Error).message}` } }, { status: 400 }));
    }
    if (!enabledFor(target)) return reply(await answerMcp(req, idleServer()));
    const o = openRoot(target);
    const ctx = await o.ctx;
    const tools = req.headers.get("x-sgx-tools");
    const server = createV2Server(ctx.graph, {
      tools: offeredTools(target, tools ? { SGX_MCP_TOOLS: tools } : process.env),
      ready: ctx.ready,
      notice: () => [ctx.notice(), opts.warning?.() ?? ""].filter(Boolean).join("\n"),
      author: () => noteAuthor(decode(req.headers.get("x-sgx-client") ?? "", decodeURIComponent) || undefined, req.headers.get("x-sgx-session") ?? ""),
    });
    try {
      return reply(await answerMcp(req, server));
    } finally {
      o.used = Date.now();
    }
  };

  const routes = await uiRoutes();
  let server: ReturnType<typeof Bun.serve> | undefined;
  const wanted = opts.port ?? (process.env.PORT ? Number(process.env.PORT) : V2_PORT);
  // A taken port is someone else's app: try the next ones, then let the OS pick.
  const ports = opts.ports ?? (wanted === 0 ? [0] : [wanted, wanted + 1, wanted + 2, 0]);
  let lastError: unknown;
  for (const p of ports) {
    try {
      server = Bun.serve({
        hostname: HOST,
        port: p,
        reusePort: opts.reusePort ?? false,
        idleTimeout: 120,
        development: { hmr: false, console: true },
        routes,
        async fetch(req) {
          const url = new URL(req.url);
          const host = req.headers.get("host") ?? "";
          if (!LOOPBACK.test(host)) return new Response("loopback only", { status: 403 });
          if (url.pathname === "/mcp") {
            // A page in a browser has no business calling tools.
            const origin = req.headers.get("origin");
            if (origin && !LOOPBACK.test(origin.replace(/^https?:\/\//, ""))) return new Response("forbidden origin", { status: 403 });
            return mcp(req, url);
          }
          if (url.pathname === "/api/daemon") {
            return json({ sgx: true, pid: process.pid, port: server?.port, build: loadedBuild?.id ?? "", version: pkg.version, root, projects: [...open.values()].map((o) => o.root) });
          }
          if (url.pathname === "/api/projects") return projects(req);
          if (url.pathname === "/api/folders") return json(listFolders(url.searchParams.get("path") ?? ""));
          if (url.pathname === "/api/pick-folder") return pick(req);
          if (url.pathname.startsWith("/api/")) {
            const id = url.searchParams.get("p") || home;
            const o = contextFor(id);
            if (!o) return bad(`no project ${id}`, 404);
            try {
              const ctx = await o.ctx;
              await ctx.ready;
              if (url.pathname === "/api/events") {
                o.streams++;
                const res = ctx.events();
                let done = false;
                const release = () => {
                  if (!done) {
                    done = true;
                    o.streams--;
                    o.used = Date.now();
                  }
                };
                req.signal.addEventListener("abort", release);
                return res;
              }
              return await ctx.api(req, url.pathname.slice(5), url);
            } catch (e) {
              return bad((e as Error).message, 500);
            }
          }
          return new Response("not found", { status: 404 });
        },
      });
      break;
    } catch (e) {
      lastError = e;
    }
  }
  if (!server) {
    clearInterval(sweep);
    for (const o of open.values()) void o.ctx.then((ctx) => ctx.stop(), () => {});
    throw lastError instanceof Error ? lastError : new Error("could not listen");
  }
  const url = `http://${HOST}:${server.port}`;
  if (!opts.quiet) {
    console.log(`sgx ui · ${root}\nlistening on ${url}`);
    if (!existsSync(join(root, ".git"))) console.log(`${root} is not a git repository: indexing every file under it`);
  }
  const slow = setTimeout(() => !opts.quiet && console.log("indexing, the page loads when the first pass finishes"), 1000);
  opening.then(
    () => {
      clearTimeout(slow);
      if (!opts.quiet && Date.now() - started > 1000) console.log(`indexed in ${((Date.now() - started) / 1000).toFixed(1)}s`);
    },
    (e) => {
      clearTimeout(slow);
      console.error(`sgx ui: could not open ${root}: ${(e as Error).message}`);
    },
  );
  const close = () => {
    clearInterval(sweep);
    for (const o of open.values()) void o.ctx.then((ctx) => ctx.stop(), () => {});
    open.clear();
  };
  const live = server;
  return {
    url,
    port: live.port ?? 0,
    drain: () => live.stop(false),
    close,
    stop: () => {
      void live.stop(true);
      close();
    },
  };
}
