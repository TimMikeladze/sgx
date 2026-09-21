/**
 * Turning words into a symbol, and a failure into suspects.
 *
 * Both were `fix()`'s, and both are wanted by anything that runs a task: `sgx loop tasks` needs the
 * target before it can say which tasks overlap, and every flow with a `hunt` stage needs the
 * suspects. They live here so the engine does not import the loop that is built on it.
 */
import type { Graph } from "../db/graph.ts";
import { resolveTargets } from "../analysis/impact.ts";
import { hunt, type HuntResult } from "../loop/hunt.ts";
import type { Asker } from "../loop/jev.ts";

/** Ranked suspects a retry's hunt puts in front of the worker. */
export const SUSPECTS_SHOWN = 5;

/** One ranked suspect a retry's hunt turned the failing check into. */
export interface Suspect {
  handle: string;
  qualname: string;
  path: string;
  line: number;
  p: number;
}

/** What is being worked on, once the words have been turned into one symbol. */
export interface Located {
  target: { handle: string; qualname: string; path: string; line: number; id: number } | null;
  hunt: HuntResult | null;
  requests: number;
  reason: string | null;
}

/**
 * A reference if one was given, otherwise a hunt that plans but runs no probe. A task that names
 * files instead of a symbol — a feature with no code yet — has no target, and that is not a
 * failure: the caller decides whether it needs one.
 */
export async function locateTarget(graph: Graph, root: string, symptom: string, opts: { target?: string; asker?: Asker | null } = {}): Promise<Located> {
  if (opts.target) {
    const lookup = resolveTargets(graph, [opts.target]);
    if ("error" in lookup || lookup.symbols.length === 0) {
      return { target: null, hunt: null, requests: 0, reason: `'${opts.target}' is not a symbol in this repository` };
    }
    const s = lookup.symbols[0]!;
    return { target: { handle: s.handle, qualname: s.qualname, path: s.path, line: s.startLine, id: s.id }, hunt: null, requests: 0, reason: null };
  }
  const asker = opts.asker;
  const result = await hunt(graph, root, symptom, { ...(asker === null ? { asker: null } : asker ? { asker } : {}), runner: null, dryRun: true });
  if (result.decision.target !== "accept") {
    const leader = result.top[0];
    const c = leader ? result.candidates.find((x) => x.handle === leader.handle) : undefined;
    return {
      target: null,
      hunt: result,
      requests: result.requests,
      reason: c
        ? `the hunt did not settle on one symbol — its best guess is ${c.qualname} at ${c.path}:${c.line}. Pass --target to fix it anyway.`
        : (result.decision.reason ?? "nothing to fix"),
    };
  }
  const c = result.candidates.find((x) => x.handle === result.top[0]!.handle)!;
  return { target: { handle: c.handle, qualname: c.qualname, path: c.path, line: c.line, id: c.id }, hunt: result, requests: result.requests, reason: null };
}

/** The ranked suspects and covering tests a hunt over a failing check produced. */
export function suspectsOf(result: HuntResult, limit = SUSPECTS_SHOWN): { suspects: Suspect[]; tests: string[] } {
  const byHandle = new Map(result.candidates.map((c) => [c.handle, c]));
  const suspects: Suspect[] = result.top.slice(0, limit).flatMap((row) => {
    const c = byHandle.get(row.handle);
    return c ? [{ handle: c.handle, qualname: c.qualname, path: c.path, line: c.line, p: Math.round(row.p * 100) / 100 }] : [];
  });
  const handles = new Set(suspects.map((s) => s.handle));
  // The minimal covering set: only the probes that touch a suspect, and a case probe over its file.
  const tests = [...new Set(result.available.filter((p) => p.covers.some((h) => handles.has(h))).map((p) => p.id))].slice(0, limit);
  return { suspects, tests };
}
