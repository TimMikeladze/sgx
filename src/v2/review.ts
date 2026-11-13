/**
 * The review packet (docs/v2/design.md): is this change safe, and does it match what we know.
 * The diff is taken against the merge-base with the default branch on a feature branch, and
 * against HEAD otherwise. Checks have three states and they are never collapsed: a change no test
 * ran after its last edit is "not run", whatever the agent said at the end.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Graph } from "../db/graph.ts";
import { impact } from "../analysis/impact.ts";
import { changedSymbols, parseDiff, type ChangedFile } from "../analysis/diff.ts";
import { git } from "../git/git.ts";
import { indexRepo } from "../index/indexer.ts";
import { areaOf } from "./areas.ts";
import { anchorCovers, anchorStates, freshness, NOTES_DIR, parseNote, type Freshness, type Note } from "./notes.ts";
import { testRunAfter, type Command, type SessionView } from "./sessions.ts";

export interface Base {
  ref: string;
  label: string;
  branch: string;
}

export async function chooseBase(root: string, explicit?: string): Promise<Base> {
  const branch = (await git(root, ["rev-parse", "--abbrev-ref", "HEAD"])).stdout.trim();
  if (explicit) {
    const mb = await git(root, ["merge-base", "HEAD", explicit]);
    const ref = mb.code === 0 ? mb.stdout.trim() : explicit;
    return { ref, label: `${explicit} (merge-base ${ref.slice(0, 7)})`, branch };
  }
  const head = (await git(root, ["rev-parse", "HEAD"])).stdout.trim();
  for (const def of ["origin/HEAD", "main", "master", "origin/main", "origin/master"]) {
    if (branch === def.replace(/^origin\//, "")) break;
    const mb = await git(root, ["merge-base", "HEAD", def]);
    if (mb.code === 0 && mb.stdout.trim() && mb.stdout.trim() !== head) return { ref: mb.stdout.trim(), label: `${def} (merge-base ${mb.stdout.trim().slice(0, 7)})`, branch };
  }
  return { ref: head ? "HEAD" : "", label: "HEAD", branch };
}

export async function changesAgainst(root: string, base: string): Promise<ChangedFile[]> {
  const byPath = new Map<string, ChangedFile>();
  const whole: [number, number] = [1, Number.MAX_SAFE_INTEGER];
  if (base) {
    const [d, ns] = await Promise.all([
      git(root, ["-c", "core.quotepath=false", "diff", base, "-U0", "--no-renames", "--no-color", "--no-ext-diff"]),
      git(root, ["-c", "core.quotepath=false", "diff", base, "--name-status", "--no-renames", "-z"]),
    ]);
    if (d.code === 0) for (const f of parseDiff(d.stdout)) byPath.set(f.path, f);
    if (ns.code === 0) {
      const parts = ns.stdout.split("\0");
      for (let i = 0; i + 1 < parts.length; i += 2) {
        const p = parts[i + 1]!;
        const status = parts[i] === "A" ? "added" : parts[i] === "D" ? "deleted" : "modified";
        const cur = byPath.get(p);
        if (cur) cur.status = status;
        else if (p) byPath.set(p, { path: p, status, hunks: [] });
      }
    }
  }
  const un = await git(root, ["ls-files", "-o", "--exclude-standard", "-z"]);
  if (un.code === 0) for (const p of un.stdout.split("\0").filter(Boolean)) if (!byPath.has(p)) byPath.set(p, { path: p, status: "added", hunks: [whole] });
  for (const f of byPath.values()) if (f.status === "added" && !f.hunks.length) f.hunks.push(whole);
  return [...byPath.values()].sort((a, b) => a.path.localeCompare(b.path));
}

export interface ChangedSymbol {
  qualname: string;
  kind: string;
  path: string;
  line: number;
  status: ChangedFile["status"];
  callers: number;
  callerFiles: number;
  callerAreas: string[];
  top: { qualname: string; path: string; line: number }[];
  tests: string[];
}

export interface TestCheck {
  file: string;
  status: "passed" | "failed" | "not run";
  run?: { cmd: string; ts: number; agent: string };
}

export interface GoverningNote {
  slug: string;
  kind: Note["kind"];
  title: string;
  status: Note["status"];
  freshness: Freshness;
  /** Which changed files or symbols the note is anchored to. */
  hits: string[];
}

export interface ReviewPacket {
  base: Base;
  files: { path: string; status: ChangedFile["status"]; area: string }[];
  areas: { key: string; files: number; symbols: number }[];
  symbols: ChangedSymbol[];
  tests: TestCheck[];
  untested: string[];
  lastEdit: number;
  governing: GoverningNote[];
  proposed: { slug: string; kind: Note["kind"]; title: string; status: Note["status"]; file: string; body: string }[];
  sessions: { id: string; agent: string; intent: string; outcome: string; edited: string[]; ended: number; state: string }[];
  /** Callers by area pair: what the atlas draws as the change's reach. */
  reach: { from: string; to: string; callers: number }[];
  missing: string[];
}

// 800 changed symbols cost about 80ms more than 60 did; the cap only bounds a diff full of vendored code.
const MAX_SYMBOLS = 1000;
// 0.9 and up is an import binding or the same scope; 0.5 is "the only symbol with that name", which
// across files without an import is usually a local helper of the same name.
const MIN_CONFIDENCE = 0.9;

/** Test files with a `tests` edge of at least MIN_CONFIDENCE into any of these symbols. */
export function confidentTests(graph: Graph, handles: string[]): string[] {
  if (!handles.length) return [];
  return graph
    .stmt<{ path: string }, [string]>(
      `SELECT DISTINCT f.path FROM edges e JOIN symbols s ON s.id = e.src JOIN files f ON f.id = s.file_id
       WHERE e.kind = 'tests' AND e.confidence >= ${MIN_CONFIDENCE}
         AND e.dst IN (SELECT id FROM symbols WHERE handle IN (SELECT value FROM json_each(?))) ORDER BY f.path`,
    )
    .all(JSON.stringify(handles))
    .map((r) => r.path);
}

export async function buildReview(graph: Graph, notes: Note[], sessions: SessionView[], opts: { base?: string } = {}): Promise<ReviewPacket> {
  const root = graph.root;
  const base = await chooseBase(root, opts.base);
  const changes = (await changesAgainst(root, base.ref)).filter((c) => !c.path.startsWith(".sgx/") || c.path.startsWith(`${NOTES_DIR}/`));
  const present = changes.filter((c) => c.status !== "deleted").map((c) => c.path);
  if (present.length) await indexRepo(graph, { files: present, skipGit: true });

  const code = changes.filter((c) => !c.path.startsWith(`${NOTES_DIR}/`));
  // Test code is what checks the change, not what the change reaches.
  const syms = changedSymbols(graph, code.filter((c) => c.status !== "deleted")).filter((s) => !s.isTest && !isTestPath(s.path) && !/^(key|section|element|selector|property)$/.test(s.kind));
  const symbols: ChangedSymbol[] = [];
  const reach = new Map<string, number>();
  for (const s of syms.slice(0, MAX_SYMBOLS)) {
    const imp = impact(graph, [s], 2);
    const sure = imp.callers.filter((c) => c.confidence >= MIN_CONFIDENCE && c.kind !== "module");
    const outside = sure.filter((c) => !code.some((f) => f.path === c.path));
    for (const c of outside) {
      const k = `${areaOf(c.path)}\0${areaOf(s.path)}`;
      if (areaOf(c.path) !== areaOf(s.path)) reach.set(k, (reach.get(k) ?? 0) + 1);
    }
    symbols.push({
      qualname: s.qualname,
      kind: s.kind,
      path: s.path,
      line: s.startLine,
      status: code.find((c) => c.path === s.path)?.status ?? "modified",
      callers: outside.length,
      callerFiles: new Set(outside.map((c) => c.path)).size,
      callerAreas: [...new Set(outside.map((c) => areaOf(c.path)))],
      top: outside.slice(0, 5).map((c) => ({ qualname: c.qualname, path: c.path, line: c.line })),
      tests: confidentTests(graph, [s.handle, ...sure.map((c) => c.handle)]),
    });
  }

  let lastEdit = 0;
  for (const p of present) {
    try {
      lastEdit = Math.max(lastEdit, statSync(join(root, p)).mtimeMs);
    } catch {
      // deleted after the diff was taken
    }
  }
  const testFiles = [...new Set([...symbols.flatMap((s) => s.tests), ...present.filter((p) => isTestPath(p))])].sort();
  const sessionOf = new Map<Command, SessionView>();
  for (const s of sessions) for (const c of s.commands) sessionOf.set(c, s);
  const tests: TestCheck[] = testFiles.map((file) => {
    const run = testRunAfter(sessions, file, lastEdit);
    if (!run) return { file, status: "not run" as const };
    return { file, status: run.ok ? ("passed" as const) : ("failed" as const), run: { cmd: run.cmd, ts: run.ts, agent: sessionOf.get(run)?.agent ?? "" } };
  });
  const untested = symbols.filter((s) => !s.tests.length && s.kind !== "module").map((s) => `${s.qualname} ${s.path}:${s.line}`);

  const governing: GoverningNote[] = [];
  for (const n of notes) {
    if (n.status === "retired") continue;
    const hits = new Set<string>();
    for (const a of n.anchors) {
      if (a.qualname) {
        const sym = symbols.find((s) => s.path === a.path && s.qualname === a.qualname);
        if (sym) hits.add(`${sym.qualname} (${sym.path})`);
        else if (code.some((c) => c.path === a.path && c.status === "deleted")) hits.add(`${a.qualname} (${a.path}, deleted)`);
      } else for (const c of code) if (anchorCovers(a, c.path)) hits.add(c.path);
    }
    if (hits.size) governing.push({ slug: n.slug, kind: n.kind, title: n.title, status: n.status, freshness: n.source === "note" ? freshness(anchorStates(graph, n)) : "current", hits: [...hits].slice(0, 6) });
  }
  governing.sort((a, b) => (a.freshness === "current" ? 1 : 0) - (b.freshness === "current" ? 1 : 0) || (a.status === "accepted" ? 0 : 1) - (b.status === "accepted" ? 0 : 1));

  const proposed = changes
    .filter((c) => c.path.startsWith(`${NOTES_DIR}/`) && c.path.endsWith(".md") && existsSync(join(root, c.path)))
    .map((c) => parseNote(readFileSync(join(root, c.path), "utf8"), c.path))
    .filter((n): n is Note => !!n)
    .map((n) => ({ slug: n.slug, kind: n.kind, title: n.title, status: n.status, file: n.file, body: n.body }));

  const changedPaths = new Set(changes.map((c) => c.path));
  const relevant = sessions
    .filter((s) => s.edited.some((e) => changedPaths.has(e.path)) && s.ended >= lastEdit - 14 * 86_400_000)
    .slice(0, 8)
    .map((s) => ({ id: s.id, agent: s.agent, intent: s.intent, outcome: s.outcome, edited: s.edited.filter((e) => changedPaths.has(e.path)).map((e) => e.path), ended: s.ended, state: s.state }));

  const missing: string[] = [];
  const notRun = tests.filter((t) => t.status === "not run");
  const failed = tests.filter((t) => t.status === "failed");
  if (failed.length) missing.push(`${failed.length} test file${failed.length === 1 ? "" : "s"} failed on the last run after the last edit`);
  if (notRun.length) missing.push(`${notRun.length} test file${notRun.length === 1 ? "" : "s"} that ${notRun.length === 1 ? "reaches" : "reach"} this change ${notRun.length === 1 ? "was" : "were"} not run after the last edit`);
  if (untested.length) missing.push(`${untested.length} changed symbol${untested.length === 1 ? "" : "s"} no test reaches`);
  const stale = governing.filter((g) => g.freshness !== "current" && g.status === "accepted");
  if (stale.length) missing.push(`${stale.length} accepted note${stale.length === 1 ? "" : "s"} anchored to changed code need${stale.length === 1 ? "s" : ""} someone to confirm ${stale.length === 1 ? "it still holds" : "they still hold"}`);
  if (syms.length > MAX_SYMBOLS) missing.push(`only the first ${MAX_SYMBOLS} of ${syms.length} changed symbols were analysed`);

  const areaCount = new Map<string, { files: number; symbols: number }>();
  for (const c of code) {
    const a = areaCount.get(areaOf(c.path)) ?? { files: 0, symbols: 0 };
    a.files++;
    areaCount.set(areaOf(c.path), a);
  }
  for (const s of symbols) areaCount.get(areaOf(s.path))!.symbols++;

  return {
    base,
    files: changes.map((c) => ({ path: c.path, status: c.status, area: areaOf(c.path) })),
    areas: [...areaCount].map(([key, v]) => ({ key, ...v })).sort((a, b) => b.symbols - a.symbols || b.files - a.files),
    symbols: symbols.sort((a, b) => b.callers - a.callers),
    tests,
    untested,
    lastEdit,
    governing,
    proposed,
    sessions: relevant,
    reach: [...reach].map(([k, callers]) => {
      const [from, to] = k.split("\0") as [string, string];
      return { from, to, callers };
    }),
    missing,
  };
}

const isTestPath = (p: string): boolean => /(^|\/)(test|tests|__tests__)\/|\.(test|spec)\.[a-z]+$|_test\.(go|py)$/.test(p);

export function renderReview(r: ReviewPacket, opts: { markdown?: boolean } = {}): string {
  const md = opts.markdown ?? false;
  const h = (t: string): string => (md ? `### ${t}` : t);
  const code = (t: string): string => (md ? `\`${t}\`` : t);
  const n = (k: number, w: string): string => `${k} ${w}${k === 1 ? "" : "s"}`;
  const out: string[] = [];
  const codeFiles = r.files.filter((f) => !f.path.startsWith(`${NOTES_DIR}/`));
  out.push(`${md ? "**Change**" : "change"} against ${r.base.label}${r.base.branch ? ` on ${r.base.branch}` : ""}: ${n(codeFiles.length, "file")}, ${n(r.symbols.length, "symbol")}, ${n(r.areas.length, "area")}`);
  if (r.missing.length) {
    out.push("", h("Needs attention"));
    for (const m of r.missing) out.push(`- ${m}`);
  }
  if (r.sessions.length) {
    out.push("", h("Who made it"));
    for (const s of r.sessions) out.push(`- ${s.agent}${s.state === "working" ? " (still working)" : ""}: ${s.intent.replace(/\s+/g, " ").slice(0, 160)}`);
  }
  out.push("", h("Areas"));
  for (const a of r.areas) out.push(`- ${code(a.key)}: ${n(a.files, "file")}, ${n(a.symbols, "symbol")}`);
  const reached = r.symbols.filter((s) => s.callers > 0).slice(0, 12);
  if (reached.length) {
    out.push("", h("Reach"));
    for (const s of reached) out.push(`- ${code(s.qualname)} (${s.path}:${s.line}): ${n(s.callers, "caller")} in ${n(s.callerFiles, "file")}${s.callerAreas.length ? `, areas ${s.callerAreas.join(", ")}` : ""}`);
  }
  out.push("", h("Checks"));
  if (!r.tests.length) out.push("- no test file reaches this change");
  for (const t of r.tests) out.push(`- ${t.status === "passed" ? "passed" : t.status === "failed" ? "FAILED" : "not run"}: ${code(t.file)}${t.run ? ` (${t.run.agent ? `${t.run.agent}, ` : ""}${t.run.cmd.slice(0, 60)})` : ""}`);
  if (r.governing.length) {
    out.push("", h("Notes this change touches"));
    for (const g of r.governing) out.push(`- ${g.kind}: ${g.title}${g.status === "proposed" ? " [proposed]" : ""}${g.freshness !== "current" ? ` (anchor ${g.freshness}: confirm it still holds)` : ""} on ${g.hits.join(", ")}`);
  }
  if (r.proposed.length) {
    out.push("", h("Notes added or edited here"));
    for (const p of r.proposed) out.push(`- ${p.kind}: ${p.title} [${p.status}] ${code(p.file)}`);
  }
  return out.join("\n");
}
