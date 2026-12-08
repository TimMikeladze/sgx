/**
 * An sgx from before the index worker (migration 22) still running on this checkout: an `sgx mcp`
 * a Claude Code or Codex session started before the upgrade, or an `sgx ui`. It rewrites search
 * rows without telling this version's servers, and it still runs index passes on its own JS thread,
 * so it hangs the way 0.2.0 did. src/search/index.ts records when it saw one.
 */
import type { Graph } from "../db/graph.ts";

/** How long after the last sighting the hint keeps showing. */
export const OLDER_WINDOW_MS = 30 * 60_000;

export const RESTART_HINT =
  "note: an sgx started before the last upgrade is still indexing this checkout. Restart it: in each Claude Code session started before the upgrade, run /mcp, pick sgx and reconnect (or restart the session); restart Codex sessions; stop and start sgx ui. Until then its edits reach this index one pass late.";

/** The hint when an older sgx wrote to this index in the last half hour, else "". */
export function olderSgxNotice(graph: Graph, now = Date.now()): string {
  // Rows it wrote since the last pass here (search_files_rev makes this a single index probe).
  if (graph.stmt<{ x: number }, []>("SELECT 1 AS x FROM search_files WHERE rev = 0 LIMIT 1").get()) return RESTART_HINT;
  const at = Number(graph.getMeta("older_writer_at") ?? 0);
  return at && now - at < OLDER_WINDOW_MS ? RESTART_HINT : "";
}
