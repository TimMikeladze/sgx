/**
 * Everything the map screen writes: edits, requests to the agent, notes, goal and seed. Each call
 * refetches the map afterwards and reports through `toast`; while history is on screen, writes are
 * refused so a snapshot is never mistaken for the live map.
 */
import { useQueryClient } from "@tanstack/react-query";
import { useMemo, useRef } from "react";
import { api, type MapActionBody, type MapScope } from "@/lib/api";
import { SIDE_KINDS, type PageRequest, type Pending } from "./model";

export interface MapActions {
  act: (body: MapActionBody) => Promise<boolean>;
  ask: (kind: PageRequest["kind"], nodeId?: string, extra?: Omit<PageRequest, "kind" | "nodeId">) => Promise<boolean>;
  note: (node: string, note: string) => Promise<void>;
  useNote: (node: string, proposed: string) => Promise<void>;
  keepNote: (node: string) => Promise<void>;
  dismiss: (node: string) => Promise<void>;
  keep: (node: string) => Promise<void>;
  goal: (text: string) => Promise<void>;
  seed: () => Promise<void>;
}

const VERB: Partial<Record<PageRequest["kind"], string>> = {
  explain: "explain",
  diagram: "draw a diagram of",
  map: "expand",
  ideas: "suggest ideas for",
  risks: "find risks in",
  ask: "answer your question about",
};

export function useMapActions(opts: {
  scope: MapScope;
  connected: boolean;
  readOnly: boolean;
  labelOf: (id: string | undefined) => string;
  toast: (text: string) => void;
  onPending: (req: string, p: Pending) => void;
}): MapActions {
  const client = useQueryClient();
  const o = useRef(opts);
  o.current = opts;

  return useMemo<MapActions>(() => {
    const refresh = () => client.invalidateQueries({ queryKey: ["map"] });
    const guard = () => {
      if (!o.current.readOnly) return true;
      o.current.toast('Viewing history. Press H or "Back to live" to edit');
      return false;
    };
    const run = async <T>(fn: () => Promise<T>): Promise<T | null> => {
      try {
        return await fn();
      } catch (err) {
        o.current.toast(err instanceof Error ? err.message : "request failed");
        return null;
      } finally {
        await refresh();
      }
    };
    const scope = () => o.current.scope;

    return {
      async act(body) {
        if (!guard()) return false;
        const r = await run(() => api.mapAction(body, scope()));
        return !!r?.ok;
      },
      async ask(kind, nodeId, extra = {}) {
        const target = nodeId && nodeId !== "root" ? nodeId : undefined;
        const { connected, labelOf, toast } = o.current;
        // Topic questions answer on the side when the mod can fork the session; otherwise the main loop reads them.
        const mode = extra.mode ?? (connected && SIDE_KINDS.includes(kind) ? "side" : "main");
        const r = await run(() => api.mapRequest({ kind, mode, ...(target ? { nodeId: target } : {}), ...extra }, scope()));
        if (!r) return false;
        o.current.onPending(r.req, { kind, nodeId: target, since: Date.now(), mode });
        const label = labelOf(target);
        const verb = VERB[kind];
        toast(
          kind === "decide"
            ? "Recorded your choice"
            : kind === "accept"
              ? "Accepted. The agent will start on it"
              : kind === "branch"
                ? extra.prototype
                  ? "Prototype started in its own worktree. Claude keeps working on the goal"
                  : "Branch started. Claude keeps working on the goal"
                : kind === "discard"
                  ? "Discarding the prototype"
                  : kind === "adopt"
                    ? "Handed the branch to Claude"
                    : mode === "side"
                      ? `Asking on the side${verb ? `: ${verb} ${label}` : ""}. Claude keeps working`
                      : verb
                        ? `Asked the agent to ${verb} ${label}`
                        : "Sent to the agent",
        );
        return true;
      },
      async note(node, note) {
        if (guard()) await run(() => api.mapNote({ node, note }, scope()));
      },
      async useNote(node, proposed) {
        if (guard()) await run(() => api.mapNote({ node, note: proposed, dismissProposal: true }, scope()));
      },
      async keepNote(node) {
        if (guard()) await run(() => api.mapNote({ node, dismissProposal: true }, scope()));
      },
      async dismiss(node) {
        if (guard()) await run(() => api.mapDismiss(node, scope()));
      },
      async keep(node) {
        if (guard()) await run(() => api.mapKeep(node, scope()));
      },
      async goal(text) {
        await run(() => api.mapGoal(text, scope()));
      },
      async seed() {
        const r = await run(() => api.mapSeed(scope()));
        if (r) o.current.toast(`Seeded ${r.topics ?? 0} topics from the code`);
      },
    };
  }, [client]);
}
