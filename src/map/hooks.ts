/**
 * The map's part in the agent hooks (docs/companion.md §6.2). Each function takes the already-opened
 * graph and never throws past the hook: a broken map must not break the agent's turn.
 */
import type { Graph } from "../db/graph.ts";
import { openRepoMap } from "./scope.ts";
import { editVerdict, isTestCommand, loadMapFile, mapDigest, recordTestRun, type EditVerdict } from "./policy.ts";

function handlesIn(graph: Graph, path: string): string[] {
  return graph.stmt<{ handle: string }, [string]>("SELECT s.handle FROM symbols s JOIN files f ON f.id = s.file_id WHERE f.path = ?").all(path).map((r) => r.handle);
}

const safe = <T>(fallback: T, fn: () => T): T => {
  try {
    return fn();
  } catch (err) {
    console.error("sgx mindmap:", err instanceof Error ? err.message : err);
    return fallback;
  }
};

/** Session start: load a committed map into a fresh graph, then the digest. More of the map after a compaction. */
export function mapSessionDigest(graph: Graph, compact: boolean): string {
  return safe("", () => {
    const store = openRepoMap(graph);
    loadMapFile(store, graph.root);
    return mapDigest(store, { budget: compact ? 4000 : 1600, compact });
  });
}

/** Before an edit: frozen and ask-first topics. */
export function mapPreEdit(graph: Graph, rel: string, session = ""): EditVerdict {
  return safe<EditVerdict>({ allow: true }, () => editVerdict(openRepoMap(graph), graph, rel, { by: "agent", session }));
}

/** After a read or an edit: mark the topics that cover the file, for the live markers and the timeline. */
export function mapTouch(graph: Graph, rel: string, type: "read" | "edit", session = ""): void {
  safe(undefined, () => {
    const store = openRepoMap(graph);
    if (store.count() === 0) return;
    store.touch(store.nodesForFile(rel, handlesIn(graph, rel)).map((n) => n.id), type, rel, { by: "agent", session });
  });
}

/** After a shell command: a test run counts toward gated task completion. */
export function mapShell(graph: Graph, command: string, passed: boolean, session = ""): void {
  if (!isTestCommand(command)) return;
  safe(undefined, () => recordTestRun(openRepoMap(graph), command, passed, { by: "agent", session }));
}
