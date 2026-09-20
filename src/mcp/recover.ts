/**
 * Auto mode: what sgx does instead of handing an agent an error (docs/routing.md).
 *
 * An agent that gets an error does not retry differently — it leaves. It greps for the rest of the
 * session, and `sgx improve` then writes the failure into `.sgx/instructions.md` as a standing
 * instruction never to call that tool again, so one bad answer costs every future session too.
 *
 * So a failure that sgx can turn into an answer becomes one. Each repair reads the message a tool
 * already produced, does the obvious next thing, and returns the result with one line saying what
 * it did — the agent sees the repair rather than being silently redirected. Nothing here writes to
 * the repository, and a repair that finds nothing leaves the original error alone.
 *
 * `SGX_AUTO=0` turns the whole layer off.
 */
import type { Graph } from "../db/graph.ts";
import { findSymbols } from "../index/search.ts";
import { renderFind } from "../render/find.ts";
import { nearestPaths } from "../render/outline.ts";
import type { McpSession } from "./session.ts";
import type { ToolOutput } from "./tools.ts";

export interface Repair {
  /** What the repair is called in the line the agent reads, and in telemetry. */
  name: string;
  /** The failure it recognises, capturing whatever the repair needs. */
  match: RegExp;
  /** The answer, or null when the repair had nothing better than the error. */
  run(graph: Graph, m: RegExpMatchArray, error: string): string | null;
}

/** A reference an agent passed that no longer resolves: `@a1b2c`, `path/to/file.ts#name`, `name`. */
function nameOf(ref: string): string {
  const hashed = ref.includes("#") ? ref.slice(ref.indexOf("#") + 1) : ref;
  return hashed.replace(/^@/, "").trim();
}

export const REPAIRS: Repair[] = [
  {
    // A handle goes stale when the symbol it named was re-indexed, and sgx is the one that told the
    // agent to hold handles rather than re-search. Re-searching on its behalf is the least it owes.
    name: "by-name",
    match: /no symbol matches '([^']+)'/,
    run(graph, m) {
      const ref = m[1]!;
      // A bare handle carries no name to search for; only a `path#name` or a name does.
      if (ref.startsWith("@") && !ref.includes("#")) return null;
      const query = nameOf(ref);
      if (!query) return null;
      const hits = findSymbols(graph, query, { limit: 10 });
      return hits.length === 0 ? null : `'${ref}' does not resolve — by name instead:\n${renderFind(hits)}`;
    },
  },
  {
    // An ambiguous reference is not a failure: the candidate list is the answer, and returning it
    // as an error is what teaches an agent that `show` is unreliable.
    name: "candidates",
    match: /^'([^']+)' is ambiguous; use a handle:/,
    run(_graph, _m, error) {
      return error;
    },
  },
  {
    name: "nearest-path",
    match: /nothing indexed at '([^']+)'/,
    run(graph, m) {
      const near = nearestPaths(graph, m[1]!);
      return near.length === 0 ? null : `nothing indexed at '${m[1]}' — closest indexed paths:\n${near.map((p) => `  ${p}`).join("\n")}`;
    },
  },
];

export interface Recovered {
  output: ToolOutput;
  /** The repair that produced it, for telemetry; absent when the error stood. */
  repair?: string;
}

export const autoEnabled = (env: Record<string, string | undefined> = process.env): boolean => env.SGX_AUTO !== "0";

/**
 * The answer a failed tool call should have produced, or the failure unchanged. `out` is the tool's
 * own output; only `isError` results are looked at.
 */
export async function recover(session: McpSession, out: ToolOutput): Promise<Recovered> {
  if (out.isError !== true || !autoEnabled()) return { output: out };
  const error = out.text;
  for (const repair of REPAIRS) {
    const m = error.match(repair.match);
    if (!m) continue;
    try {
      const { graph } = await session.ready();
      const text = repair.run(graph, m, error);
      if (text === null) continue;
      return { output: { text }, repair: repair.name };
    } catch {
      // A repair that throws is a repair that did not happen; the original error is still true.
      return { output: out };
    }
  }
  return { output: out };
}
