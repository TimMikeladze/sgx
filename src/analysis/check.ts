import { relative } from "node:path";
import type { Graph } from "../db/graph.ts";
import { gitShowMany } from "../git/git.ts";
import { pullsTouching } from "../github/store.ts";
import { loadConfig } from "../index/config.ts";
import { parseFile } from "../parse/parse.ts";
import type { ParseResult } from "../parse/types.ts";
import { changedSymbols, symbolsOfFiles, workingChanges, type ChangedFile, type SymLite } from "./diff.ts";
import { commitsSince, documentsCovering, isDeprecated, lastCommitTs, staleDocuments } from "./documents.ts";

export type Severity = "error" | "warn" | "info";
export type Rule = "removed-export" | "signature-changed" | "cycle" | "rule" | "open-pr" | "stale-doc" | "untested" | "dead-export";

export interface Finding {
  severity: Severity;
  rule: Rule;
  path: string;
  line: number | null;
  handle: string | null;
  message: string;
}

export interface CheckOptions {
  /** `diff` (default): what the working tree changed against HEAD. `all` adds every cycle, rule violation and dead export. */
  mode?: "diff" | "all";
  /** Restrict the change set to one file (the post-edit hook); cycles and rules still look at it even if unchanged. */
  file?: string;
}

export interface CheckResult {
  mode: "diff" | "all";
  changedFiles: string[];
  findings: Finding[];
  counts: Record<Severity, number>;
}

const SEVERITY_ORDER: Record<Severity, number> = { error: 0, warn: 1, info: 2 };
const RULE_ORDER: Rule[] = ["removed-export", "signature-changed", "cycle", "rule", "open-pr", "stale-doc", "untested", "dead-export"];
const LISTED = 5;

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const oneLine = (s: string): string => s.replace(/\s+/g, " ").trim();

function sites(refs: { path: string; line: number }[]): string {
  const seen = new Set<string>();
  const uniq = refs.filter((r) => !seen.has(`${r.path}:${r.line}`) && seen.add(`${r.path}:${r.line}`));
  uniq.sort((a, b) => cmp(a.path, b.path) || a.line - b.line);
  const shown = uniq.slice(0, LISTED).map((r) => `${r.path}:${r.line}`);
  return `${shown.join(", ")}${uniq.length > LISTED ? ` (+${uniq.length - LISTED} more)` : ""}`;
}

/** Edit-time guard (docs/spec.md §6): findings sorted by severity, rule, location. */
export async function check(graph: Graph, opts: CheckOptions = {}): Promise<CheckResult> {
  const mode = opts.mode ?? "diff";
  const all = await workingChanges(graph.root);
  const changedPaths = new Set(all.map((c) => c.path));
  const focusPath = opts.file === undefined ? undefined : relative(graph.root, opts.file.startsWith("/") ? opts.file : `${graph.root}/${opts.file}`).replaceAll("\\", "/");
  const focus = focusPath === undefined ? all : all.filter((c) => c.path === focusPath);
  const focusPaths = new Set(focus.map((c) => c.path));
  if (focusPath !== undefined) focusPaths.add(focusPath);

  const findings: Finding[] = [];
  const add = (f: Omit<Finding, "handle"> & { handle?: string }) => findings.push({ ...f, handle: f.handle ?? null });

  await checkSurface(graph, focus, changedPaths, add);
  checkCycles(graph, focusPaths, mode === "all", add);
  checkRules(graph, focusPaths, mode === "all", add);
  checkOpenPulls(graph, focusPaths, add);
  checkStaleDocs(graph, focusPaths, mode === "all", add);
  checkUntested(graph, focus, add);
  if (mode === "all") checkDead(graph, add);

  findings.sort(
    (a, b) =>
      SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] ||
      RULE_ORDER.indexOf(a.rule) - RULE_ORDER.indexOf(b.rule) ||
      cmp(a.path, b.path) ||
      (a.line ?? 0) - (b.line ?? 0) ||
      cmp(a.message, b.message),
  );
  const counts = { error: 0, warn: 0, info: 0 };
  for (const f of findings) counts[f.severity]++;
  return { mode, changedFiles: focus.map((c) => c.path), findings, counts };
}

type Add = (f: Omit<Finding, "handle"> & { handle?: string }) => void;

/**
 * A file you have changed is also changed by an open pull request — the conflict you would otherwise
 * find out about at merge time. Reads only what is already cached: `check` runs on the post-edit
 * hook's budget and must never reach the network.
 */
function checkOpenPulls(graph: Graph, focusPaths: Set<string>, add: Add): void {
  for (const path of [...focusPaths].sort()) {
    const open = pullsTouching(graph, path).filter((p) => p.state === "open");
    if (open.length === 0) continue;
    const listed = open.slice(0, LISTED).map((p) => `#${p.number} (${p.author})`).join(", ");
    add({
      severity: "warn",
      rule: "open-pr",
      path,
      line: null,
      message: `also changed by open pull request${open.length === 1 ? "" : "s"} ${listed}${open.length > LISTED ? ` (+${open.length - LISTED} more)` : ""}`,
    });
  }
}

/**
 * A document covering a file you changed, which you did not change too (docs/documents.md). The
 * commit count is evidence, not a verdict: it says how far the code has moved since the document
 * last did. Reads only tables already in the graph, so it costs the post-edit hook nothing.
 */
function checkStaleDocs(graph: Graph, focusPaths: Set<string>, everything: boolean, add: Add): void {
  if (everything) {
    for (const s of staleDocuments(graph)) {
      add({
        severity: "warn",
        rule: "stale-doc",
        path: s.doc,
        line: null,
        message: `documents ${s.ahead}, which has moved on ${s.behind} commit${s.behind === 1 ? "" : "s"} since${s.owner ? ` (owner: ${s.owner})` : ""}`,
      });
    }
    return;
  }
  const paths = [...focusPaths].sort();
  const seen = new Set<string>();
  for (const doc of documentsCovering(graph, paths)) {
    // A document you are editing alongside the code is not stale.
    if (focusPaths.has(doc.path) || isDeprecated(doc.status) || seen.has(`${doc.path}\0${doc.covered}`)) continue;
    seen.add(`${doc.path}\0${doc.covered}`);
    const behind = commitsSince(graph, doc.covered, lastCommitTs(graph, doc.path));
    const lag = behind > 0 ? `; the document is ${behind} commit${behind === 1 ? "" : "s"} behind it` : "";
    add({
      severity: "warn",
      rule: "stale-doc",
      path: doc.path,
      line: null,
      message: `documents ${doc.covered}, which you changed${lag}${doc.owner ? ` (owner: ${doc.owner})` : ""}`,
    });
  }
}

interface OldSym {
  qualname: string;
  kind: string;
  signature: string;
  sigHash: string;
  line: number;
}

/** Exported names of a file: exported top-level symbols plus `export { a as b }` records. */
function oldNames(r: ParseResult): Map<string, number> {
  const names = new Map<string, number>();
  for (const s of r.symbols) if (s.parent === 0 && s.exported) names.set(s.name, s.startLine);
  for (const e of r.exports) if (!names.has(e.exported)) names.set(e.exported, e.line);
  return names;
}

function newNames(graph: Graph, fileId: number, syms: SymLite[], moduleId: number | undefined): Set<string> {
  const names = new Set<string>();
  for (const s of syms) if (s.parentId === moduleId && s.exported && s.kind !== "module") names.add(s.name);
  for (const e of graph.stmt<{ exported: string }, [number]>("SELECT exported FROM exports WHERE file_id = ?").all(fileId)) names.add(e.exported);
  return names;
}

async function checkSurface(graph: Graph, focus: ChangedFile[], changedPaths: Set<string>, add: Add): Promise<void> {
  const modified = focus.filter((c) => c.status !== "added");
  const heads = await gitShowMany(graph.root, modified.map((c) => `HEAD:${c.path}`));
  const newSyms = new Map<string, SymLite[]>();
  for (const s of symbolsOfFiles(graph, focus.filter((c) => c.status !== "deleted").map((c) => c.path))) (newSyms.get(s.path) ?? newSyms.set(s.path, []).get(s.path)!).push(s);

  const stale: { sym: SymLite; oldSig: string }[] = [];
  for (const c of modified) {
    const text = heads.get(`HEAD:${c.path}`);
    if (text === null || text === undefined) continue;
    const old = await parseFile({ path: c.path, source: text });
    if (old.status === "skipped") continue;

    if (c.status === "deleted") {
      removedExports(graph, c.path, undefined, oldNames(old), new Set(), add);
      continue;
    }
    const syms = newSyms.get(c.path) ?? [];
    const moduleId = syms.find((s) => s.kind === "module")?.id;
    const fileId = syms[0]?.fileId;
    if (fileId === undefined) continue;
    removedExports(graph, c.path, fileId, oldNames(old), newNames(graph, fileId, syms, moduleId), add);

    // Signature changes: pair symbols by qualname, kind and occurrence.
    const oldByKey = new Map<string, OldSym>();
    const seen = new Map<string, number>();
    for (const s of old.symbols) {
      if (s.kind === "module") continue;
      const base = `${s.qualname}\0${s.kind}`;
      const n = seen.get(base) ?? 0;
      seen.set(base, n + 1);
      oldByKey.set(`${base}\0${n}`, { qualname: s.qualname, kind: s.kind, signature: s.signature, sigHash: s.sigHash, line: s.startLine });
    }
    const seenNew = new Map<string, number>();
    for (const s of syms) {
      if (s.kind === "module") continue;
      const base = `${s.qualname}\0${s.kind}`;
      const n = seenNew.get(base) ?? 0;
      seenNew.set(base, n + 1);
      const o = oldByKey.get(`${base}\0${n}`);
      if (o && o.sigHash !== s.sigHash) stale.push({ sym: s, oldSig: o.signature });
    }
  }

  if (stale.length > 0) {
    const callers = graph.stmt<{ dst: number; path: string; line: number }, [string]>(
      `SELECT e.dst, f.path, e.line FROM edges e JOIN symbols s ON s.id = e.src JOIN files f ON f.id = s.file_id
       WHERE e.dst IN (SELECT value FROM json_each(?)) AND e.kind IN ('calls','references','extends','implements')`,
    ).all(JSON.stringify(stale.map((s) => s.sym.id)));
    for (const { sym, oldSig } of stale) {
      const users = callers.filter((c) => c.dst === sym.id && c.path !== sym.path && !changedPaths.has(c.path));
      const distinct = new Set(users.map((u) => `${u.path}:${u.line}`)).size;
      if (distinct === 0) continue;
      add({
        severity: "warn",
        rule: "signature-changed",
        path: sym.path,
        line: sym.startLine,
        handle: sym.handle,
        message: `${sym.handle} ${sym.qualname}: signature changed (was ${oneLine(oldSig)}; now ${oneLine(sym.signature)}); ${distinct} call site${distinct === 1 ? "" : "s"} in unchanged files: ${sites(users)}`,
      });
    }
  }
}

function removedExports(graph: Graph, path: string, fileId: number | undefined, before: Map<string, number>, after: Set<string>, add: Add): void {
  const removed = [...before].filter(([name]) => !after.has(name));
  if (removed.length === 0) return;
  const lang = graph.stmt<{ lang: string }, [string]>("SELECT lang FROM files WHERE path = ?").get(path)?.lang ?? "";
  const importers = (name: string): { path: string; line: number }[] => {
    if (fileId !== undefined && lang !== "go") {
      return graph.stmt<{ path: string; line: number }, [number, string]>(
        `SELECT f.path, i.line FROM imports i JOIN files f ON f.id = i.file_id WHERE i.target_file_id = ? AND i.imported = ? AND i.file_id != i.target_file_id`,
      ).all(fileId, name);
    }
    return lang === "go" ? goUsers(graph, path, fileId, name) : deletedImporters(graph, path, name);
  };
  for (const [name, line] of removed.sort((a, b) => cmp(a[0], b[0]))) {
    const users = importers(name);
    if (users.length === 0) continue;
    add({
      severity: "error",
      rule: "removed-export",
      path,
      line,
      message: `${name} is ${fileId === undefined ? "gone (file deleted)" : "no longer exported"} but still used by ${sites(users)}`,
    });
  }
}

/** Imports of a deleted file: their target link is gone, so match by module basename (best effort). */
function deletedImporters(graph: Graph, path: string, name: string): { path: string; line: number }[] {
  const strip = (p: string) => p.replace(/\.(d\.ts|tsx?|jsx?|mjs|cjs|py)$/, "");
  const parts = strip(path).split("/");
  let base = parts[parts.length - 1]!;
  if (base === "index" || base === "__init__") base = parts[parts.length - 2] ?? base;
  return graph.stmt<{ path: string; line: number; source: string }, [string]>(
    `SELECT f.path, i.line, i.source FROM imports i JOIN files f ON f.id = i.file_id WHERE i.target_file_id IS NULL AND i.imported = ?`,
  ).all(name).filter((r) => {
    const src = strip(r.source).split("/");
    const last = src[src.length - 1] === "index" ? src[src.length - 2] : src[src.length - 1];
    return last === base || r.source.split(".").pop() === base;
  });
}

/** Go packages are directories: same-package unqualified uses, and qualified uses in importing files. */
function goUsers(graph: Graph, path: string, fileId: number | undefined, name: string): { path: string; line: number }[] {
  const dir = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
  const pkg = dir.slice(dir.lastIndexOf("/") + 1);
  const refs = graph.stmt<{ id: number; path: string; line: number; member_of: string | null }, [string, number]>(
    `SELECT f.id, f.path, r.line, r.member_of FROM refs r JOIN files f ON f.id = r.file_id
     WHERE r.name = ? AND r.kind IN ('call','reference') AND f.lang = 'go' AND f.id != ?`,
  ).all(name, fileId ?? -1);
  const imports = graph.stmt<{ n: number }, [number, string]>("SELECT count(*) AS n FROM imports WHERE file_id = ? AND (source = ?2 OR source LIKE '%/' || ?2)");
  return refs.filter((r) => {
    const rdir = r.path.includes("/") ? r.path.slice(0, r.path.lastIndexOf("/")) : "";
    if (r.member_of === null) return rdir === dir;
    return pkg !== "" && rdir !== dir && imports.get(r.id, pkg)!.n > 0;
  });
}

// -- cycles -----------------------------------------------------------------------------------

/** Strongly connected components of size > 1 (iterative Tarjan). */
export function stronglyConnected(n: number, adj: number[][]): number[][] {
  const index = new Int32Array(n).fill(-1);
  const low = new Int32Array(n);
  const onStack = new Uint8Array(n);
  const stack: number[] = [];
  const out: number[][] = [];
  let counter = 0;
  for (let root = 0; root < n; root++) {
    if (index[root] !== -1) continue;
    const work: [number, number][] = [[root, 0]];
    index[root] = low[root] = counter++;
    stack.push(root);
    onStack[root] = 1;
    while (work.length > 0) {
      const top = work[work.length - 1]!;
      const [v, i] = top;
      const next = adj[v]!;
      if (i < next.length) {
        top[1]++;
        const w = next[i]!;
        if (index[w] === -1) {
          index[w] = low[w] = counter++;
          stack.push(w);
          onStack[w] = 1;
          work.push([w, 0]);
        } else if (onStack[w]) low[v] = Math.min(low[v]!, index[w]!);
      } else {
        work.pop();
        if (work.length > 0) {
          const parent = work[work.length - 1]![0];
          low[parent] = Math.min(low[parent]!, low[v]!);
        }
        if (low[v] === index[v]) {
          const comp: number[] = [];
          for (;;) {
            const w = stack.pop()!;
            onStack[w] = 0;
            comp.push(w);
            if (w === v) break;
          }
          if (comp.length > 1) out.push(comp);
        }
      }
    }
  }
  return out;
}

function checkCycles(graph: Graph, focus: Set<string>, everything: boolean, add: Add): void {
  const files = graph.stmt<{ id: number; path: string }, []>("SELECT id, path FROM files WHERE source_id IS NULL ORDER BY path").all();
  const pos = new Map<number, number>(files.map((f, i) => [f.id, i]));
  const adj: number[][] = files.map(() => []);
  for (const e of graph.stmt<{ a: number; b: number }, []>(
    "SELECT DISTINCT file_id AS a, target_file_id AS b FROM imports WHERE target_file_id IS NOT NULL AND target_file_id != file_id AND type_only = 0 ORDER BY a, b",
  ).all()) adj[pos.get(e.a)!]!.push(pos.get(e.b)!);
  for (const comp of stronglyConnected(files.length, adj)) {
    const members = new Set(comp);
    const inFocus = comp.filter((i) => focus.has(files[i]!.path)).sort((a, b) => a - b);
    if (!everything && inFocus.length === 0) continue;
    const start = inFocus[0] ?? Math.min(...comp);
    // Shortest cycle through `start` inside the component (BFS), for a readable message.
    const prev = new Map<number, number>();
    const queue = [start];
    let closer = -1;
    for (let q = 0; q < queue.length && closer < 0; q++) {
      for (const w of adj[queue[q]!]!) {
        if (!members.has(w)) continue;
        if (w === start) {
          closer = queue[q]!;
          break;
        }
        if (!prev.has(w)) {
          prev.set(w, queue[q]!);
          queue.push(w);
        }
      }
    }
    const chain = [closer];
    while (chain[0] !== start && prev.has(chain[0]!)) chain.unshift(prev.get(chain[0]!)!);
    const names = [...chain, start].map((i) => files[i]!.path);
    const rest = comp.length - chain.length;
    add({
      severity: "warn",
      rule: "cycle",
      path: files[start]!.path,
      line: null,
      message: `import cycle ${names.join(" -> ")}${rest > 0 ? ` (+${rest} more file${rest === 1 ? "" : "s"} in the component)` : ""}`,
    });
  }
}

// -- architecture rules -----------------------------------------------------------------------

function checkRules(graph: Graph, focus: Set<string>, everything: boolean, add: Add): void {
  const rules = loadConfig(graph.root).rules.map((r) => ({ ...r, from: new Bun.Glob(r.from), to: new Bun.Glob(r.to) }));
  if (rules.length === 0) return;
  const rows = graph.stmt<{ src: string; dst: string; line: number }, []>(
    `SELECT DISTINCT sf.path AS src, tf.path AS dst, i.line FROM imports i JOIN files sf ON sf.id = i.file_id JOIN files tf ON tf.id = i.target_file_id
     ORDER BY sf.path, i.line, tf.path`,
  ).all();
  for (const r of rows) {
    if (!everything && !focus.has(r.src)) continue;
    for (const rule of rules) {
      if (rule.from.match(r.src) && rule.to.match(r.dst)) {
        add({ severity: "warn", rule: "rule", path: r.src, line: r.line, message: `${rule.name}: ${r.src} imports ${r.dst}` });
      }
    }
  }
}

// -- untested and dead ------------------------------------------------------------------------

function checkUntested(graph: Graph, focus: ChangedFile[], add: Add): void {
  const changed = changedSymbols(graph, focus).filter((s) => s.exported && s.kind !== "module" && !s.isTest);
  if (changed.length === 0) return;
  const tested = new Set(
    graph.stmt<{ dst: number }, [string]>("SELECT DISTINCT dst FROM edges WHERE kind = 'tests' AND dst IN (SELECT value FROM json_each(?))")
      .all(JSON.stringify(changed.map((s) => s.id)))
      .map((r) => r.dst),
  );
  for (const s of changed) {
    if (tested.has(s.id)) continue;
    add({ severity: "info", rule: "untested", path: s.path, line: s.startLine, handle: s.handle, message: `${s.handle} ${s.qualname} changed and no test reaches it` });
  }
}

function checkDead(graph: Graph, add: Add): void {
  const rows = graph.stmt<{ handle: string; qualname: string; path: string; start_line: number }, []>(
    `SELECT s.handle, s.qualname, f.path, s.start_line FROM symbols s JOIN files f ON f.id = s.file_id
     JOIN symbols m ON m.id = s.parent_id AND m.kind = 'module'
     WHERE s.exported = 1 AND s.kind != 'module' AND f.is_test = 0 AND f.entry = 0 AND f.source_id IS NULL
       AND NOT EXISTS (SELECT 1 FROM edges e WHERE e.dst = s.id AND e.kind != 'documents')
     ORDER BY f.path, s.start_byte`,
  ).all();
  for (const r of rows) {
    add({ severity: "info", rule: "dead-export", path: r.path, line: r.start_line, handle: r.handle, message: `${r.handle} ${r.qualname} is exported but nothing uses it` });
  }
}

/** One line per finding: `severity rule location message`. */
export function renderCheck(r: CheckResult): string {
  if (r.findings.length === 0) return `check ok · ${r.changedFiles.length} changed file${r.changedFiles.length === 1 ? "" : "s"} · no findings`;
  const lines = r.findings.map((f) => `${f.severity} ${f.rule} ${f.line === null ? f.path : `${f.path}:${f.line}`} ${f.message}`);
  lines.push(`${r.counts.error} error${r.counts.error === 1 ? "" : "s"} · ${r.counts.warn} warning${r.counts.warn === 1 ? "" : "s"} · ${r.counts.info} info`);
  return lines.join("\n");
}
