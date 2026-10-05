/**
 * What the map does to the repository around it (docs/companion.md §10 v1): the committed
 * `.sgx/map.json`, decisions written as ADRs that `check` holds the code to, task completion gated on
 * a clean check and passing tests, frozen and ask-first topics, and the digest an agent reads when a
 * session starts. Repository scope only: these need a graph and a working tree.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Graph } from "../db/graph.ts";
import { SGX_DIR } from "../db/graph.ts";
import { check } from "../analysis/check.ts";
import { testFilesFor } from "../analysis/impact.ts";
import { commandFor, detectProbeCommand } from "../analysis/test-command.ts";
import { run as runInRepo } from "../analysis/verify.ts";
import { loadConfig } from "../index/config.ts";
import { exportMap, importMap, parseMap, serializeMap } from "./export.ts";
import { flatten, type Actor, type MapNode, type MapStore, type NodeFields, type Result } from "./map.ts";
import { toOutline } from "./render.ts";
import { staleAnchors } from "./stale.ts";

export const MAP_FILE = "map.json";
const IGNORE = "*\n!.gitignore\n!map.json\n";

// ---- committed map ---------------------------------------------------------------------------

/** `.sgx/.gitignore` written by older versions ignores everything; let the map through. */
function allowMapInGitignore(root: string): void {
  const file = join(root, SGX_DIR, ".gitignore");
  const current = existsSync(file) ? readFileSync(file, "utf8") : "";
  if (current.includes("!map.json")) return;
  if (current.trim() === "" || current.trim() === "*") writeFileSync(file, IGNORE);
}

/** Write `.sgx/map.json` when the repository commits its map; no file for an empty map. */
export function saveMapFile(store: MapStore, root: string): string | null {
  if (store.scope !== "" || !loadConfig(root).map.commit) return null;
  const file = join(root, SGX_DIR, MAP_FILE);
  if (store.count() === 0 && !existsSync(file)) return null;
  allowMapInGitignore(root);
  const text = serializeMap(exportMap(store));
  if (existsSync(file) && readFileSync(file, "utf8") === text) return file;
  writeFileSync(file, text);
  return file;
}

/** Load a committed map into an empty store (fresh clone, or a rebuilt graph). */
export function loadMapFile(store: MapStore, root: string): { nodes: number; skipped: string[] } | null {
  const file = join(root, SGX_DIR, MAP_FILE);
  if (store.count() > 0 || !existsSync(file)) return null;
  return importMap(store, parseMap(readFileSync(file, "utf8")));
}

// ---- decisions as ADRs -----------------------------------------------------------------------

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "decision";

/** Files a node governs: file and document anchors plus the files of its symbol anchors, its subtree included. */
export function governedFiles(graph: Graph, node: MapNode): string[] {
  const files = new Set<string>();
  for (const n of flatten(node)) {
    for (const a of n.anchors) {
      if (a.kind === "file") files.add(a.target);
      if (a.kind === "symbol") {
        const p = graph.stmt<{ path: string }, [string]>("SELECT f.path FROM symbols s JOIN files f ON f.id = s.file_id WHERE s.handle = ?").get(a.target)?.path;
        if (p) files.add(p);
      }
    }
  }
  return [...files].sort();
}

/**
 * Write a decided decision as `<decisionsDir>/<slug>.md` with `covers:` front matter, so the
 * documents layer links it to the code and `check` reports it stale when that code moves on. The
 * parent topic's anchors count when the decision has none of its own.
 */
export function writeDecisionRecord(store: MapStore, graph: Graph, node: MapNode): string | null {
  if (node.kind !== "decision" || node.status !== "decided" || !node.chosen) return null;
  const parent = node.parent ? store.find(node.parent) : undefined;
  let covers = governedFiles(graph, node);
  if (covers.length === 0 && parent) covers = governedFiles(graph, { ...parent, children: [] });
  const dir = loadConfig(graph.root).map.decisionsDir;
  const rel = `${dir}/${slug(node.label)}.md`;
  const options = node.options.map((o) => `- ${o.label === node.chosen ? `**${o.label}** (chosen)` : o.label}${o.note ? ` — ${o.note}` : ""}`);
  const text = [
    "---",
    `title: ${JSON.stringify(node.label)}`,
    "status: current",
    `description: ${JSON.stringify(`Decided: ${node.chosen}`)}`,
    ...(covers.length ? ["covers:", ...covers.map((c) => `  - ${c}`)] : []),
    `map-node: ${node.id}`,
    "---",
    "",
    `# ${node.label}`,
    "",
    `**Decision:** ${node.chosen}`,
    "",
    ...(node.note ? [node.note, ""] : []),
    ...(options.length ? ["## Options", "", ...options, ""] : []),
    ...(parent ? [`Part of: ${parent.label}`, ""] : []),
    `_Recorded from the sgx map on ${new Date().toISOString().slice(0, 10)}. Edit freely; \`sgx check\` flags this record when the covered code changes._`,
    "",
  ].join("\n");
  const full = join(graph.root, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, text);
  return rel;
}

// ---- gated task completion -------------------------------------------------------------------

const TEST_COMMAND = /\b(bun\s+test|(npm|pnpm|yarn)\s+(run\s+)?test|vitest|jest|pytest|go\s+test|cargo\s+test)\b/;

/** The gate runs at most this many covering test files itself. */
export const MAX_GATE_TESTS = 6;
const RUNNABLE_TEST = /[._](test|spec)\.[^/]+$|(^|\/)test_[^/]+\.py$|_test\.(py|go)$|Tests?\.(java|cs|php)$|_(test|spec)\.rb$/;

export const isTestCommand = (command: string): boolean => TEST_COMMAND.test(command);

/** Record a test run the agent made (post-shell hook), so a task can show its tests passed. */
export function recordTestRun(store: MapStore, command: string, passed: boolean, actor: Actor = {}): void {
  store.db
    .query("INSERT INTO map_events (scope, at, session, agent, node, type, payload) VALUES (?, ?, ?, ?, '', 'tests', ?)")
    .run(store.scope, Date.now(), actor.session ?? "", actor.agent ?? "", JSON.stringify({ command, passed }));
}

/**
 * Why a task cannot be marked done yet, or null. An anchored task needs a clean `check` on its files
 * and a passing test run, after its last edit, that ran the whole suite or one of its covering tests.
 * With none recorded, the gate runs the covering tests itself (up to {@link MAX_GATE_TESTS} files).
 */
export async function completionBlocker(store: MapStore, graph: Graph, node: MapNode): Promise<string | null> {
  const files = governedFiles(graph, { ...node, children: [] });
  if (files.length === 0) return null;
  for (const file of files) {
    const errors = (await check(graph, { mode: "diff", file })).findings.filter((f) => f.severity === "error");
    if (errors.length) return `check has ${errors.length} error(s) in ${file}: ${errors[0]!.message}`;
  }
  const ids = graph
    .stmt<{ id: number }, []>(`SELECT s.id FROM symbols s JOIN files f ON f.id = s.file_id WHERE f.path IN (${files.map(() => "?").join(",")})`)
    .all(...(files as []))
    .map((r) => r.id);
  const tests = testFilesFor(graph, ids);
  if (tests.length === 0) return null;
  const lastEdit = store.db.query<{ id: number }, [string, string]>("SELECT COALESCE(MAX(id), 0) AS id FROM map_events WHERE scope = ? AND node = ? AND type = 'edit'").get(store.scope, node.id)!.id;
  const runs = store.db
    .query<{ payload: string }, [string, number]>("SELECT payload FROM map_events WHERE scope = ? AND type = 'tests' AND id > ? ORDER BY id DESC")
    .all(store.scope, lastEdit)
    .map((r) => JSON.parse(r.payload) as { command: string; passed: boolean });
  const relevant = runs.find((r) => tests.some((t) => r.command.includes(t)) || !/\.(test|spec)\.|_test\.|test_/.test(r.command));
  if (relevant?.passed) return null;
  // No passing run since the last edit. Agents without a shell hook (fx, opencode) never record one,
  // and a failed run may have been fixed since, so the gate runs the covering tests itself.
  const probe = detectProbeCommand(graph.root);
  // Only files a runner treats as tests by name: a covering helper (tests/login.ts) reports "no tests".
  const runnable = tests.filter((t) => RUNNABLE_TEST.test(t));
  if (!probe || runnable.length === 0) {
    return relevant ? `the last test run failed (${relevant.command}); fix it and rerun` : `run its covering tests first: ${tests.slice(0, 4).join(" ")}${tests.length > 4 ? " …" : ""}`;
  }
  for (const file of runnable.slice(0, MAX_GATE_TESTS)) {
    const argv = commandFor(probe.file, `./${file}`);
    const r = await runInRepo(graph.root, argv);
    recordTestRun(store, argv.join(" "), r.code === 0, { by: "agent" });
    if (r.code !== 0) return `its covering test ${file} fails (\`${argv.join(" ")}\`):\n${r.out.split("\n").slice(-12).join("\n")}`;
  }
  return null;
}

// ---- frozen and ask-first ----------------------------------------------------------------------

/** Window an approval from the page holds for. */
export const APPROVAL_MS = 60 * 60 * 1000;

export type EditVerdict = { allow: true } | { allow: false; reason: string };

/**
 * May the agent edit `path`? A frozen node anchoring it refuses; an ask-first node refuses until the
 * human approves on the page (the request is queued in the inbox once), or until the configured
 * timeout passes.
 */
export function editVerdict(store: MapStore, graph: Graph, path: string, actor: Actor = {}): EditVerdict {
  const handles = graph
    .stmt<{ handle: string }, [string]>("SELECT s.handle FROM symbols s JOIN files f ON f.id = s.file_id WHERE f.path = ?")
    .all(path)
    .map((r) => r.handle);
  const nodes = store.nodesForFile(path, handles);
  const locked = new Map<string, MapNode>();
  // A flag on a topic covers the files its descendants anchor.
  for (const n of store.all()) {
    if (!n.flags.includes("frozen") && !n.flags.includes("ask-first")) continue;
    if (flatten(n).some((d) => nodes.some((x) => x.id === d.id))) locked.set(n.id, n);
  }
  for (const n of locked.values()) {
    if (n.flags.includes("frozen")) return { allow: false, reason: `"${n.label}" is frozen on the sgx map; ${path} belongs to it. Ask the user to unfreeze it (sgx mindmap unfreeze ${n.id}) or work elsewhere.` };
  }
  const timeout = loadConfig(graph.root).map.askFirstTimeoutMinutes * 60_000;
  for (const n of locked.values()) {
    const approved = store.db
      .query<{ at: number }, [string, string]>("SELECT at FROM map_events WHERE scope = ? AND node = ? AND type = 'approve' ORDER BY id DESC LIMIT 1")
      .get(store.scope, n.id);
    if (approved && Date.now() - approved.at < APPROVAL_MS) continue;
    const pending = store.inbox().find((i) => i.kind === "ask" && i.node === n.id);
    const asked = pending ?? store.post("ask", `Edit ${path} in "${n.label}"?`, n.id);
    if (!pending) store.db.query("INSERT INTO map_events (scope, at, session, agent, node, type, payload) VALUES (?, ?, ?, ?, ?, 'ask', ?)").run(store.scope, Date.now(), actor.session ?? "", actor.agent ?? "", n.id, JSON.stringify({ path }));
    if (timeout > 0 && Date.now() - asked.at >= timeout) continue;
    return { allow: false, reason: `"${n.label}" is ask-first on the sgx map; approval for ${path} is pending on the map page. Continue with other work and retry after the user approves.` };
  }
  return { allow: true };
}

/** The human approves edits under an ask-first node for the next hour. */
export function approve(store: MapStore, ref: string, actor: Actor = { by: "human" }): Result {
  const node = store.find(ref);
  if (!node || node.id === "root") return { ok: false, message: `no node matches "${ref}"` };
  store.db.query("INSERT INTO map_events (scope, at, session, agent, node, type, payload) VALUES (?, ?, ?, ?, ?, 'approve', '{}')").run(store.scope, Date.now(), actor.session ?? "", actor.agent ?? "", node.id);
  for (const i of store.inbox().filter((x) => x.kind === "ask" && x.node === node.id)) store.ack(i.id);
  store.post("approve", `Edits under "${node.label}" approved for the next hour.`, node.id);
  return { ok: true, message: `approved edits under "${node.label}" for an hour`, node };
}

// ---- updates with policy ---------------------------------------------------------------------

/**
 * `store.update` plus the repository policy: completing a task passes its gate (agents only; the
 * human can always mark done), and settling a decision writes its record.
 */
export async function updateWithPolicy(store: MapStore, graph: Graph | null, ref: string, fields: NodeFields, actor: Actor = {}): Promise<Result & { record?: string }> {
  const node = store.find(ref);
  if (graph && node && node.kind === "task" && fields.status === "done" && node.status !== "done" && (actor.by ?? "agent") === "agent") {
    const blocker = await completionBlocker(store, graph, node);
    if (blocker) return { ok: false, message: `"${node.label}" is not done yet: ${blocker}` };
  }
  const r = store.update(ref, fields, actor);
  if (!r.ok || !graph || !r.node) return r;
  const record = r.node.kind === "decision" && r.node.chosen && r.node.chosen !== node?.chosen ? writeDecisionRecord(store, graph, r.node) : null;
  return record ? { ...r, message: `${r.message} · recorded in ${record}`, record } : r;
}

// ---- session digest ----------------------------------------------------------------------------

/**
 * What an agent should know about the map when a session starts or its context compacts: what waits
 * on the human, what the human sent, what it was working on, and the map itself within `budget`
 * characters. Empty for a repository without a map.
 */
export function mapDigest(store: MapStore, opts: { budget?: number; compact?: boolean } = {}): string {
  if (store.count() === 0) return "";
  const lines: string[] = [`sgx mindmap · ${store.count()} node${store.count() === 1 ? "" : "s"} — keep it current with the \`mindmap\` tool (anchor topics to symbols; decisions, ideas, risks, tasks as kinds).`];
  const inbox = store.inbox();
  if (inbox.length) lines.push(`from the user on the map (${inbox.length}; mindmap_inbox to acknowledge):`, ...inbox.map((i) => `- [${i.kind}${i.node ? ` ${i.node}` : ""}] ${i.text}`));
  const waiting = store.needsYou();
  if (waiting.length) lines.push(`waiting on the user: ${waiting.map((n) => `${n.label} [${n.id}]`).join(", ")}`);
  const doing = store.all().filter((n) => n.kind === "task" && (n.status === "doing" || n.status === "blocked"));
  if (doing.length) lines.push(`tasks in progress: ${doing.map((n) => `${n.label} [${n.id}] ${n.status}`).join(", ")}`);
  const focus = store.currentFocus();
  if (focus && opts.compact) lines.push(`you were working in: ${focus.label} [${focus.id}]`);
  const frozen = store.all().filter((n) => n.flags.includes("frozen") || n.flags.includes("ask-first"));
  if (frozen.length) lines.push(`do not edit without approval: ${frozen.map((n) => `${n.label} (${n.flags.filter((f) => f !== "suggested").join(", ")})`).join(", ")}`);
  const stale = staleAnchors(store);
  if (stale.length) lines.push(`stale on the map: ${[...new Set(stale.map((s) => `${s.label} [${s.node}]`))].join(", ")} — re-check their notes`);
  const budget = opts.budget ?? 2400;
  if (budget > 0) lines.push("", toOutline(store.tree(), budget));
  return lines.join("\n");
}
