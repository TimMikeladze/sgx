/**
 * Candidate A/B tasks from a repository's own history (`bun run ab --harvest`, docs/ab.md).
 *
 * Every commit is a task somebody already did, with its oracle attached: the symbols the diff
 * touched, and the tests the graph says cover them. This prints the recent ones as unticked
 * candidates — brief, kind, touched symbols, covering tests, a check command — for a person to turn
 * into `AbTask` entries with a prompt and an answer key. Nothing is accepted by itself: a task the
 * benchmark runs must be written and read by a person, or the answer key is the commit message.
 */
import type { Graph } from "../src/db/graph.ts";
import { testsFor } from "../src/analysis/tests.ts";
import type { SymLite } from "../src/analysis/diff.ts";
import { PROSE_LANGS } from "../src/context/pack.ts";
import { detectProbeCommand } from "../src/analysis/test-command.ts";
import { DOCUMENT_KINDS } from "../src/semantic/store.ts";

export interface Harvested {
  sha: string;
  subject: string;
  kind: "explore" | "bug" | "edit" | "refactor";
  files: string[];
  /** Touched symbols still in the graph, `path#qualname`. */
  symbols: string[];
  tests: string[];
}

/** The task kind a conventional-commit subject implies; anything else is an edit. */
export function kindOf(subject: string): Harvested["kind"] {
  const type = /^([a-z]+)(\(|:|!)/.exec(subject.trim())?.[1] ?? "";
  if (type === "fix") return "bug";
  if (type === "refactor" || type === "perf") return "refactor";
  if (type === "docs") return "explore";
  return "edit";
}

/**
 * Recent non-merge commits with their touched symbols (from recall's links) and covering tests.
 * Commits that touched nothing the graph knows — docs, config, generated files — are skipped.
 */
export function harvest(graph: Graph, opts: { limit?: number; since?: number } = {}): Harvested[] {
  const since = opts.since ?? 0;
  const commits = graph
    .stmt<{ sha: string; subject: string; author_ts: number }, [number]>(
      "SELECT sha, subject, author_ts FROM commits WHERE merge = 0 AND author_ts * 1000 >= ? ORDER BY author_ts DESC LIMIT 200",
    )
    .all(since);
  const links = graph.stmt<{ handle: string; path: string }, [string]>(
    "SELECT DISTINCT l.handle, l.path FROM recall_links l JOIN recall_docs d ON d.id = l.doc WHERE d.kind = 'commit' AND d.ref = ?",
  );
  // Code only: a commit's README section or package.json key is not a task, and the tests that
  // "cover" a document are the site's, not the change's.
  const symbol = graph.stmt<Omit<SymLite, "isTest"> & { is_test: number; lang: string }, [string]>(
    `SELECT s.id, s.handle, s.name, s.qualname, s.kind, f.path, f.id AS fileId, s.start_line AS startLine, s.end_line AS endLine, s.parent_id AS parentId, f.is_test, f.lang
     FROM symbols s JOIN files f ON f.id = s.file_id WHERE s.handle = ? AND s.kind NOT IN ('${DOCUMENT_KINDS.join("','")}')`,
  );
  const out: Harvested[] = [];
  for (const c of commits) {
    const touched = links.all(c.sha);
    const targets: SymLite[] = touched
      .filter((l) => l.handle)
      .flatMap((l) => symbol.all(l.handle))
      .filter((t) => !PROSE_LANGS.has(t.lang) && !/^(vendor|node_modules|dist)\//.test(t.path))
      .map(({ is_test, lang: _lang, ...t }) => ({ ...t, isTest: is_test === 1 }));
    if (targets.length === 0) continue;
    out.push({
      sha: c.sha.slice(0, 7),
      subject: c.subject,
      kind: kindOf(c.subject),
      files: [...new Set(targets.map((t) => t.path))].sort(),
      symbols: [...new Set(targets.map((t) => `${t.path}#${t.qualname || t.name}`))].sort(),
      tests: testsFor(graph, targets),
    });
    if (out.length >= (opts.limit ?? 20)) break;
  }
  return out;
}

/** Unticked candidates, in the shape a person edits into a task file. */
export function renderHarvest(root: string, rows: Harvested[]): string {
  const probe = detectProbeCommand(root);
  const check = probe ? probe.file.replace(/\s*\{file\}/, "") : "<test command>";
  const lines = [
    "# Harvested A/B task candidates",
    "",
    "Each is a commit somebody made, with what it touched and what covers it. Tick the ones worth a task,",
    "write the prompt and the answer key from the code (never from the commit message alone), and add them",
    "to a task file. `seed` for a bug task is the change reverted; `check` runs the covering tests.",
    "",
  ];
  for (const r of rows) {
    lines.push(`- [ ] **${r.sha}** ${r.kind} — ${r.subject}`);
    lines.push(`  - symbols: ${r.symbols.slice(0, 8).join(", ")}${r.symbols.length > 8 ? `, … (${r.symbols.length})` : ""}`);
    lines.push(`  - files: ${r.files.slice(0, 6).join(", ")}${r.files.length > 6 ? ", …" : ""}`);
    lines.push(`  - covering tests: ${r.tests.length ? r.tests.slice(0, 5).join(", ") : "none — the harness will not accept an unchecked edit"}`);
    lines.push(`  - check: \`${check}${r.tests.length ? ` ${r.tests.slice(0, 5).join(" ")}` : ""}\``);
  }
  if (rows.length === 0) lines.push("- nothing: no recent commit touched a symbol the graph knows (run `sgx recall` ingest first)");
  return lines.join("\n");
}
