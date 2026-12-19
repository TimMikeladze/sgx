/** Cross-project searches are explicit. No project registry traversal or transcript access. */
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { openGraph } from "../db/graph.ts";
import { indexRepo } from "../index/indexer.ts";
import { buildAtlas } from "./areas.ts";
import { ask, type Answer } from "./ask.ts";
import { enabledFor, readEnabled } from "./enabled.ts";
import { readNotes } from "./notes.ts";
import { readReviews } from "./reviews.ts";
import { words } from "./text.ts";

interface ProjectResult {
  root: string;
  answer: Answer;
}
interface AcrossResult {
  question: string;
  projects: ProjectResult[];
  skipped: { root: string; reason: string }[];
  conventions: { title: string; sources: string[] }[];
}

export async function across(cwd: string, question: string, paths: string[], enabled: boolean): Promise<AcrossResult> {
  if (!question.trim() || (enabled === Boolean(paths.length))) throw new Error("across needs a question and either --repo <path> (repeatable) or --enabled");
  const scope = enabled ? readEnabled() : null;
  if (scope) {
    if (scope.error) throw new Error(scope.error);
    if (!scope.list?.length) throw new Error("--enabled requires explicit entries in sgx enabled");
    paths = scope.list;
  }
  const result: AcrossResult = { question, projects: [], skipped: [], conventions: [] };
  const seen = new Set<string>();
  const groups = new Map<string, { title: string; sources: string[] }>();
  for (const path of paths) {
    let root = resolve(cwd, path.startsWith("~/") ? join(homedir(), path.slice(2)) : path);
    try {
      if (!path.trim() || !existsSync(join(root, ".git"))) throw new Error("expected a git checkout, directories are not searched recursively");
      root = realpathSync(root);
      if (seen.has(root) || (scope && !enabledFor(root, scope))) continue;
      seen.add(root);
      const graph = openGraph(root);
      try {
        await indexRepo(graph);
        const notes = readNotes(root, graph);
        const answer = await ask(graph, buildAtlas(graph, notes, []), notes, [], question, readReviews(root));
        result.projects.push({ root, answer });
        const counted = new Set<string>();
        for (const n of answer.notes) {
          if (n.source !== "note" || n.status !== "accepted" || n.freshness !== "current" || !["decision", "rule"].includes(n.kind)) continue;
          const key = words(n.title).join(" ");
          if (!key || counted.has(key)) continue;
          counted.add(key);
          const group = groups.get(key) ?? { title: n.title, sources: [] };
          group.sources.push(join(root, n.file));
          groups.set(key, group);
        }
      } finally {
        graph.close();
      }
    } catch (e) {
      result.skipped.push({ root, reason: (e as Error).message });
    }
  }
  result.conventions = [...groups.values()].filter(g => g.sources.length > 1);
  return result;
}

export function renderAcross(result: AcrossResult): string {
  const lines: string[] = [];
  for (const g of result.conventions) lines.push("Matching decision titles: " + g.title, ...g.sources.map(s => "  " + s));
  for (const { root, answer } of result.projects) {
    lines.push(root);
    const start = lines.length;
    for (const n of answer.notes.slice(0, 3)) {
      lines.push("  " + n.kind + " · " + n.title + " [" + n.status + ", " + n.freshness + "] " + n.file, "    " + n.excerpt);
    }
    for (const s of answer.symbols.slice(0, 5)) lines.push("  " + s.path + ":" + (s.excerptLine ?? s.line) + "  " + s.qualname + "  " + (s.excerpt ?? "").slice(0, 140));
    for (const h of answer.history.slice(0, 2)) lines.push("  " + h.label + " " + h.sub);
    if (lines.length === start) lines.push("  No matches");
  }
  for (const s of result.skipped) lines.push("Skipped " + s.root + " (" + s.reason + ")");
  return lines.join("\n");
}
