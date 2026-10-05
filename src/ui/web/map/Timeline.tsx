/** The Timeline tab: each request as it happened — the prompt, what the agent read and ran, map changes, the answer. */
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { ago } from "@/lib/format";
import { cn } from "@/lib/utils";
import { activitySummary, cleanPrompt, turnGroups, type AgentFeedEvent, type Session, type TreeIndex, type TurnGroup } from "./model";
import { LongMarkdown, MermaidBlock, Spinner } from "./ui";

const TAG: Partial<Record<AgentFeedEvent["kind"], string>> = { map: "Map", you: "You", explain: "Explained", diagram: "Drew", side: "Side", branch: "Branch" };

function Turn({ g, live, session, tree, seen, onSelect }: { g: TurnGroup; live: boolean; session: Session; tree: TreeIndex; seen: ReadonlySet<number>; onSelect: (id: string) => void }) {
  const [open, setOpen] = useState(false);
  const prompt = g.events.find((e) => e.kind === "prompt");
  const answer = g.events.find((e) => e.kind === "answer");
  const acts = g.events.filter((e) => e.kind === "activity");
  const notable = g.events.filter((e) => TAG[e.kind]);
  const sideOnly = !g.turn && g.events.every((e) => ["side", "branch", "diagram", "map"].includes(e.kind));
  const who = prompt ? (/^From the (?:codemap|map) page/.test(prompt.title) ? "From the map" : "You asked") : g.turn ? "Claude" : sideOnly ? "On the side" : "Your edits";
  const fresh = (e: AgentFeedEvent) => (seen.has(e.id) ? "" : "map-flash");
  return (
    <div className="relative ml-1.5 border-l border-line pb-4 pl-4">
      <span aria-hidden className={cn("absolute -left-[5px] top-1 size-[9px] rounded-full border-2 border-line bg-panel", live && "map-blink border-acc bg-acc")} />
      <div className="flex justify-between gap-2 text-[11.5px] text-dim">
        <span>{who}</span>
        <span>{ago(g.events[0]!.at)}</span>
      </div>
      {prompt && <div className="mb-2 mt-0.5 line-clamp-4 text-[13.5px] font-medium [overflow-wrap:anywhere]">{cleanPrompt(prompt.title).replace(/^From the map: /, "")}</div>}
      {acts.length > 0 && (
        <>
          <button className="text-left text-[12px] text-mut hover:text-tx" aria-expanded={open} onClick={() => setOpen(!open)}>
            {open ? "▾" : "▸"} {activitySummary(acts) || `${acts.length} steps`}
          </button>
          {open && (
            <ul className="mt-1.5 font-mono text-[11.5px] leading-[1.7] text-mut">
              {acts.map((a) => (
                <li key={a.id} className="truncate" title={a.title}>
                  {a.file ? (
                    <Link to="/file/$" params={{ _splat: a.file }} className="hover:text-tx hover:underline">
                      {a.title}
                    </Link>
                  ) : (
                    a.title
                  )}
                </li>
              ))}
            </ul>
          )}
        </>
      )}
      {notable.map((e) => {
        const node = e.nodeId ? tree.byId.get(e.nodeId) : undefined;
        return (
          <div key={e.id} className={cn("mt-2 rounded-sm text-[12.5px]", fresh(e))}>
            <div className="flex items-baseline gap-1.5">
              <b className="font-semibold">{TAG[e.kind]}</b>
              <span className="min-w-0 [overflow-wrap:anywhere]">
                {e.title.replace(/^You: /, "")}
                {node && (
                  <>
                    {" "}
                    <button className="text-mut underline decoration-line hover:text-tx" onClick={() => onSelect(node.id)}>
                      {node.label}
                    </button>
                  </>
                )}
              </span>
            </div>
            {(e.kind === "explain" || e.kind === "side" || e.kind === "branch") && e.body && <div className="mt-1.5"><LongMarkdown text={e.body} /></div>}
            {e.mermaid && <div className="mt-1.5"><MermaidBlock source={e.mermaid} /></div>}
          </div>
        );
      })}
      {answer ? (
        <div className={cn("mt-2.5 rounded-md border border-line bg-bg px-3 py-2.5", fresh(answer))}>
          <div className="mb-1 text-[11.5px] text-dim">{answer.title}</div>
          {answer.body && <LongMarkdown text={answer.body} limit={600} />}
        </div>
      ) : (
        live && (
          <div className="mt-2.5 flex items-center gap-2 rounded-md bg-accbg px-3 py-2 text-[12px] text-acc">
            <Spinner />
            {session.now?.title || "Working…"}
          </div>
        )
      )}
    </div>
  );
}

export function Timeline({ feed, session, tree, seen, onSelect }: { feed: AgentFeedEvent[]; session: Session; tree: TreeIndex; seen: ReadonlySet<number>; onSelect: (id: string) => void }) {
  const groups = turnGroups(feed).slice(0, 40);
  // The running turn shows from its first moment, before it has any events.
  const turn = session.status !== "idle" ? session.turn : undefined;
  if (turn && !groups.some((g) => g.key === turn.id))
    groups.unshift({ key: turn.id, turn: true, events: [{ id: -1, at: turn.startedAt, turnId: turn.id, kind: "prompt", title: turn.prompt, body: "", mermaid: "", file: "", nodeId: "" }] });
  if (!groups.length)
    return (
      <div className="rounded-md border border-dashed border-line p-5 text-[12.5px] leading-relaxed text-mut">
        Nothing yet. Each request to the agent shows up here as it happens: what you asked, what it read and changed, what it added to the map, and its answer.
      </div>
    );
  const liveId = session.status !== "idle" ? session.turn?.id : undefined;
  return (
    <div>
      {groups.map((g) => (
        <Turn key={g.key} g={g} live={g.key === liveId} session={session} tree={tree} seen={seen} onSelect={onSelect} />
      ))}
    </div>
  );
}
