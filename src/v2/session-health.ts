/** Run only for real hook events. A preview in the dashboard must never start an index pass. */
import type { Graph } from "../db/graph.ts";
import { startBackgroundIndex } from "../index/seed.ts";
import { ShownLedger } from "./brief.ts";
import { inspectIndex } from "./doctor.ts";
import type { HookInput } from "./hook.ts";
import { runtimeStatus, tryBuild } from "./runtime.ts";

export function sessionWarning(graph: Graph, input: HookInput, now = Date.now()): string {
  try {
    const session = input.session_id;
    if (!session || !graph.epoch()) return "";
    const ledger = new ShownLedger(graph.root);
    const checked = ledger.entries(session)["runtime:checked"];
    if (checked && now - checked < 60_000) return "";
    const state = runtimeStatus(graph.root, tryBuild(), process.ppid);
    const messages = [...state.warnings];
    if (!state.managed && (!checked || input.hook_event_name === "SessionStart")) {
      const index = inspectIndex(graph.root);
      if (index.status === "stale" || index.status === "outdated") {
        if (startBackgroundIndex(graph.root)) messages.push("Refreshing a stale SGX index in the background. Verify results against the source until it finishes.");
      }
    }
    const fresh = messages.filter(m => !ledger.has(session, "runtime:" + Bun.hash(m)));
    ledger.add(session, ["runtime:checked", ...fresh.map(m => "runtime:" + Bun.hash(m))], now);
    return fresh.length ? "SGX warning · " + fresh.join(" ") : "";
  } catch {
    // A read-only config, missing process utility or index error must not interrupt the host.
    return "";
  }
}
