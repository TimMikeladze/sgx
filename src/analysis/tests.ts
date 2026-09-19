import type { Graph } from "../db/graph.ts";
import type { SymLite } from "./diff.ts";
import { DEFAULT_DEPTH, impact } from "./impact.ts";

/**
 * Test files to run for the targets, sorted, one path per line in the CLI: tests whose `tests`
 * edges reach a target or one of its transitive dependants, plus any target that is itself a test file.
 */
export function testsFor(graph: Graph, targets: SymLite[], depth = DEFAULT_DEPTH): string[] {
  const own = targets.filter((t) => t.isTest).map((t) => t.path);
  return [...new Set([...impact(graph, targets, depth).tests, ...own])].sort();
}
