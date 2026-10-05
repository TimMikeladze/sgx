/** The strip above the map: what the agent is doing right now, and the screen's own controls. */
import { Command, Keyboard, PanelRight } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { Kbd } from "@/components/ui/kbd";
import type { MapScope } from "@/lib/api";
import { ago } from "@/lib/format";
import { cn } from "@/lib/utils";
import { cleanPrompt, type Session } from "./model";

const mmss = (ms: number) => {
  const s = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

export interface NowLine {
  tone: "working" | "waiting" | "offline" | "idle";
  pill: string;
  what: string;
  doing: string;
}

/** The pill and two lines the bar shows for a session. */
export function nowLine(s: Session, opts: { live: boolean; agent: boolean; goal: string }, now = Date.now()): NowLine {
  if (!opts.live) return { tone: "offline", pill: "Offline", what: "Reconnecting to sgx…", doing: "" };
  // A session the mod stopped reporting is history, not work in progress.
  if (!opts.agent && s.status !== "idle") return { tone: "idle", pill: "Agent offline", what: `Last: ${cleanPrompt(s.turn?.prompt) || cleanPrompt(opts.goal) || "turn"}`, doing: "The sgx mod stopped reporting; is Claude Code still running?" };
  if (s.status === "waiting") return { tone: "waiting", pill: "Needs your answer", what: s.question?.text || "Claude is asking you something in the terminal", doing: "Answer it in the terminal" };
  if (s.status === "working") {
    const active = s.plan.find((p) => p.status === "in_progress");
    const fresh = s.now && (!s.turn || s.now.at >= s.turn.startedAt);
    return {
      tone: "working",
      pill: s.turn ? `Working ${mmss(now - s.turn.startedAt)}` : "Working",
      what: cleanPrompt(s.turn?.prompt) || cleanPrompt(opts.goal) || "Continuing",
      doing: fresh ? s.now!.title : active ? active.active || active.text : "Thinking…",
    };
  }
  if (s.last) return { tone: "idle", pill: "Idle", what: `Last: ${cleanPrompt(s.last.prompt) || "turn"}`, doing: `Finished ${ago(s.last.endedAt, now)} ago in ${mmss(s.last.durationMs)}` };
  if (!opts.agent) return { tone: "idle", pill: "No agent", what: "Claude Code with the sgx mod is not connected", doing: "Requests from this page wait in the map inbox for any agent" };
  return { tone: "idle", pill: "Idle", what: "Waiting for Claude", doing: "" };
}

function IconButton({ title, onClick, children, pressed }: { title: string; onClick: () => void; children: ReactNode; pressed?: boolean }) {
  return (
    <button title={title} aria-label={title} aria-pressed={pressed} onClick={onClick} className="inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-[12px] text-mut hover:bg-hov hover:text-tx">
      {children}
    </button>
  );
}

export function NowBar(props: {
  session: Session;
  live: boolean;
  agent: boolean;
  goal: string;
  needs: number;
  scope: MapScope;
  scopes: boolean;
  onScope: (s: MapScope) => void;
  onNeeds: () => void;
  onPalette: () => void;
  onPanel: () => void;
  onKeys: () => void;
  panelOpen: boolean;
}) {
  const { session } = props;
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (session.status !== "working") return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [session.status]);
  const line = nowLine(session, { live: props.live, agent: props.agent, goal: props.goal }, Math.max(now, Date.now() - 1000));

  return (
    <div className="flex h-11 min-w-0 items-center gap-3 border-b border-line bg-panel px-3" role="status" aria-live="polite">
      <span
        className={cn(
          "inline-flex h-6 flex-none items-center gap-1.5 rounded-full border border-line bg-bg px-2.5 text-[12px] font-semibold tabular-nums text-mut",
          line.tone === "working" && "border-acc bg-acc text-on-acc",
          line.tone === "waiting" && "border-[var(--m-decision)] bg-[var(--m-decision)] text-panel",
          line.tone === "offline" && "text-bad",
        )}
      >
        <i className={cn("size-[7px] rounded-full bg-current", line.tone === "working" && "map-blink")} />
        {line.pill}
      </span>
      <div className="flex min-w-0 flex-1 flex-col leading-[1.25] max-[760px]:hidden">
        <span className="truncate text-[12.5px] font-medium" title={line.what}>
          {line.what}
        </span>
        {line.doing && <span className="truncate font-mono text-[11.5px] text-mut">{line.doing}</span>}
      </div>
      <div className="ml-auto flex flex-none items-center gap-1">
        {props.scopes && (
          <div role="radiogroup" aria-label="Map scope" className="mr-1 flex overflow-hidden rounded-md border border-line bg-panel">
            {(["repo", "workspace"] as MapScope[]).map((s) => (
              <button key={s} role="radio" aria-checked={props.scope === s} onClick={() => props.onScope(s)} className={cn("border-l border-line px-2 py-[3px] text-[11.5px] capitalize text-mut first:border-l-0", props.scope === s && "bg-hov text-tx")}>
                {s === "repo" ? "Repository" : "Workspace"}
              </button>
            ))}
          </div>
        )}
        <button onClick={props.onNeeds} title="Decisions, ideas and approvals waiting on you (2)" className="inline-flex h-7 items-center gap-1.5 rounded-md border border-line bg-panel px-2.5 text-[12px] hover:bg-hov">
          <span className={cn("inline-grid h-[18px] min-w-[18px] place-items-center rounded-full px-1 text-[11px] font-bold", props.needs ? "bg-[var(--m-decision)] text-panel" : "bg-hov text-mut")}>{props.needs}</span>
          <span className="max-[760px]:hidden">Needs you</span>
        </button>
        <IconButton title="Jump, act or ask (⌘K)" onClick={props.onPalette}>
          <Command size={13} strokeWidth={1.5} />
          <Kbd>K</Kbd>
        </IconButton>
        <IconButton title="Keyboard shortcuts (?)" onClick={props.onKeys}>
          <Keyboard size={14} strokeWidth={1.5} />
        </IconButton>
        <IconButton title="Toggle panel (P)" onClick={props.onPanel} pressed={props.panelOpen}>
          <PanelRight size={14} strokeWidth={1.5} />
        </IconButton>
      </div>
    </div>
  );
}
