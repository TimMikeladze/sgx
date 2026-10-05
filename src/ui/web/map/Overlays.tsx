/** Cards floating over the map: lenses, the goal and plan, the history scrubber, zoom controls, the empty state and the key list. */
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Kbd } from "@/components/ui/kbd";
import { cn } from "@/lib/utils";
import { cleanPrompt, type Branch, type Session } from "./model";
import { Spinner, StepIcon } from "./ui";

const card = "rounded-lg border border-line bg-panel shadow-[0_6px_20px_-8px_rgba(0,0,0,.25)]";

export type Lens = "all" | "decision" | "idea" | "risk" | "changed" | "frozen";

export function Lenses({ lens, counts, onLens }: { lens: Lens; counts: Record<Exclude<Lens, "all">, number>; onLens: (l: Lens) => void }) {
  const items: [Lens, string, string | null][] = [
    ["all", "All", null],
    ["decision", "Decisions", "var(--m-decision)"],
    ["idea", "Ideas", "var(--m-idea)"],
    ["risk", "Risks", "var(--m-risk)"],
    ["changed", "Changed", "var(--acc)"],
    ["frozen", "Guarded", "var(--m-decision)"],
  ];
  return (
    <div data-overlay role="toolbar" aria-label="Lens" className={cn(card, "absolute left-3.5 top-3.5 z-[3] flex max-w-[calc(100%-28px)] gap-0.5 overflow-x-auto p-[3px] [scrollbar-width:none]")}>
      {items.map(([k, label, color]) => {
        const n = k === "all" ? null : counts[k];
        const empty = n === 0 && lens !== k;
        return (
          <button
            key={k}
            aria-pressed={lens === k}
            disabled={empty}
            title={empty ? "None on the map yet" : undefined}
            onClick={() => onLens(k)}
            className={cn("inline-flex h-7 flex-none items-center gap-1.5 whitespace-nowrap rounded-md px-2.5 text-[12px] text-mut hover:text-tx disabled:opacity-45", lens === k && "bg-tx text-bg hover:text-bg")}
          >
            {color && <span className="size-2 rounded-[2px]" style={{ background: color }} />}
            {label}
            {n !== null && <span className="tabular-nums">{n}</span>}
          </button>
        );
      })}
    </div>
  );
}

export function PlanCard({ session, goal, pinned, onPin, onSelect }: { session: Session; goal: string; pinned: boolean; onPin: (text: string) => void; onSelect: (id: string) => void }) {
  const [open, setOpen] = useState(() => {
    try {
      return localStorage.getItem("sgx.map.planOpen") !== "0";
    } catch {
      return true;
    }
  });
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(goal);
  const plan = session.plan;
  const branchAgents = new Set(session.branches.map((b) => b.agentId));
  const running = session.agents.filter((a) => !a.endedAt && !branchAgents.has(a.id));
  const shown = session.branches.slice(-5).reverse();
  const done = plan.filter((p) => p.status === "completed").length;
  const toggle = () => {
    setOpen(!open);
    try {
      localStorage.setItem("sgx.map.planOpen", open ? "0" : "1");
    } catch {}
  };
  const bIcon = (b: Branch) => (b.status === "running" ? <Spinner className="text-acc" /> : <StepIcon status={b.status === "done" ? "completed" : "pending"} />);
  return (
    <div data-overlay className={cn(card, "absolute left-3.5 top-[62px] z-[3] max-h-[calc(100%-200px)] w-[min(300px,calc(100%-28px))] overflow-auto px-3.5 py-3 max-[1000px]:hidden")}>
      <h4 className="flex items-center justify-between gap-2 text-[12.5px] font-semibold">
        <span>{pinned ? "Goal" : goal ? "Last task" : "Goal"}</span>
        <span className="flex gap-2 text-[11.5px] font-normal text-mut">
          <button
            className="hover:text-tx"
            onClick={() => {
              setDraft(goal);
              setEditing(!editing);
            }}
          >
            {pinned ? "Edit" : "Pin"}
          </button>
          <button className="hover:text-tx" aria-expanded={open} onClick={toggle}>
            {open ? "Hide" : "Show"}
          </button>
        </span>
      </h4>
      {editing ? (
        <form
          className="mt-1.5"
          onSubmit={(e) => {
            e.preventDefault();
            setEditing(false);
            onPin(draft);
          }}
        >
          <Input autoFocus value={draft} onChange={(e) => setDraft(e.target.value)} placeholder="What the agent is working toward" aria-label="Goal" onKeyDown={(e) => e.key === "Escape" && setEditing(false)} />
        </form>
      ) : (
        <p className="mt-1.5 line-clamp-3 text-[13px] font-medium leading-[1.4]" title={goal}>
          {cleanPrompt(goal) || <span className="font-normal text-dim">No goal yet. Pin one, or send the agent a task.</span>}
        </p>
      )}
      {plan.length > 0 && (
        <div className="mb-2 mt-2.5 h-1 overflow-hidden rounded-sm bg-line" title={`${done} of ${plan.length} steps done`}>
          <i className="block h-full rounded-sm bg-acc transition-[width] duration-300" style={{ width: `${(done / plan.length) * 100}%` }} />
        </div>
      )}
      {open && (
        <>
          {plan.length > 0 && (
            <ol className="grid gap-1.5">
              {plan.map((p) => (
                <li key={p.id} className={cn("grid grid-cols-[16px_1fr] gap-1.5 text-[12px] leading-[1.4] text-mut", p.status === "in_progress" && "font-semibold text-tx", p.status === "completed" && "text-dim line-through")}>
                  <StepIcon status={p.status} />
                  <span>{p.status === "in_progress" && p.active ? p.active : p.text}</span>
                </li>
              ))}
            </ol>
          )}
          {shown.length > 0 && (
            <div className="mt-2.5 grid gap-1.5 border-t border-line pt-2 text-[12px]">
              <b className="text-[11.5px] font-semibold text-mut">Branches</b>
              {shown.map((b) => (
                <button key={b.req} title={b.question} onClick={() => onSelect(b.nodeId || "root")} className={cn("flex items-center gap-1.5 text-left text-mut hover:underline", b.status === "running" && "text-tx")}>
                  {bIcon(b)}
                  <span className="min-w-0 flex-1 truncate">{b.question}</span>
                  {b.adopted && <small className="font-mono text-[10.5px] text-dim">adopted</small>}
                </button>
              ))}
            </div>
          )}
          {running.length > 0 && (
            <div className="mt-2.5 grid gap-1.5 border-t border-line pt-2 text-[12px]">
              {running.map((a) => (
                <div key={a.id} className="flex items-center gap-1.5">
                  <Spinner className="text-acc" />
                  <span className="truncate">{a.label}</span>
                  <small className="font-mono text-[10.5px] text-dim">{a.type}</small>
                </div>
              ))}
            </div>
          )}
        </>
      )}
    </div>
  );
}

export function HistoryBar({ index, total, at, nodes, added, prompt, onIndex, onLive }: { index: number; total: number; at: number; nodes: number; added: number; prompt: string; onIndex: (i: number) => void; onLive: () => void }) {
  return (
    <div data-overlay className={cn(card, "absolute left-1/2 top-[62px] z-[4] grid w-[min(560px,calc(100%-28px))] -translate-x-1/2 gap-1.5 px-3.5 py-2.5")}>
      <div className="flex items-center justify-between gap-2.5 text-[12px] text-mut">
        <b className="font-semibold text-tx">{new Date(at).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })}</b>
        <span>
          {index + 1} of {total} · {nodes} topics{added ? <span className="text-acc"> · {added} new</span> : null}
        </span>
        <Button variant="secondary" onClick={onLive}>
          Back to live
        </Button>
      </div>
      <input type="range" min={0} max={total - 1} value={index} onChange={(e) => onIndex(Number(e.target.value))} aria-label="Map history" className="w-full accent-[var(--acc)]" />
      <div className="truncate text-[12px] text-mut" title={prompt}>
        After: {cleanPrompt(prompt) || "—"}
      </div>
    </div>
  );
}

export function ZoomControls({ layout, follow, history, onZoom, onFit, onLayout, onFollow, onHistory }: { layout: "balanced" | "tree"; follow: boolean; history: boolean; onZoom: (f: number) => void; onFit: () => void; onLayout: () => void; onFollow: () => void; onHistory: () => void }) {
  const b = "inline-flex h-7 items-center justify-center rounded-md px-2 text-[12px] text-mut hover:bg-hov hover:text-tx";
  return (
    <div data-overlay className={cn(card, "absolute bottom-3.5 right-3.5 z-[3] flex flex-col gap-0.5 p-[3px] max-[760px]:bottom-auto max-[760px]:top-[62px] max-[760px]:flex-row")}>
      <button className={b} title="Zoom out (−)" aria-label="Zoom out" onClick={() => onZoom(0.8)}>−</button>
      <button className={b} title="Zoom in (+)" aria-label="Zoom in" onClick={() => onZoom(1.25)}>+</button>
      <button className={b} title="Fit (F)" onClick={onFit}>Fit</button>
      <button className={cn(b, "max-[760px]:hidden")} title="Layout (L)" onClick={onLayout}>{layout === "balanced" ? "Tree" : "Mind map"}</button>
      <button className={cn(b, follow && "font-semibold text-acc")} title="Follow Claude (.)" aria-pressed={follow} onClick={onFollow}>Follow</button>
      <button className={cn(b, history && "font-semibold text-acc")} title="History (H)" aria-pressed={history} onClick={onHistory}>History</button>
    </div>
  );
}

export function EmptyState({ name, canSeed, onSeed, onAsk }: { name: string; canSeed: boolean; onSeed: () => void; onAsk: () => void }) {
  return (
    <div className="absolute inset-0 z-[2] grid place-items-center p-4">
      <div data-overlay className={cn(card, "max-w-[440px] px-7 py-6")}>
        <h2 className="mb-2 text-[20px] font-semibold leading-tight tracking-[-0.02em]">Start a map of {name}</h2>
        <p className="mb-4 text-[13px] text-mut">
          The map lays out the parts of the code as topics anchored to symbols. Seed it from the index now, or have the agent map it. You can edit anything, ask about any part, and see where the agent is working and the choices it leaves to you.
        </p>
        <div className="flex flex-wrap gap-2">
          {canSeed && <Button onClick={onSeed}>Seed map</Button>}
          <Button variant="secondary" onClick={onAsk}>Ask the agent to map it</Button>
        </div>
      </div>
    </div>
  );
}

const KEYS: [string[], string][] = [
  [["⌘K", "/"], "Jump, act or ask"],
  [["Tab", "Enter"], "Add child, add sibling"],
  [["F2", "Del"], "Rename, delete"],
  [["←↑↓→", "Space"], "Move, fold"],
  [["Shift+click"], "Add a topic to the message context"],
  [["E", "D", "X"], "Explain, diagram, expand"],
  [["I", "R"], "Ask for ideas, risks"],
  [["M", "B"], "Message the agent, explore in a branch"],
  [["1", "2", "3"], "Inspect, needs you, timeline"],
  [["F", "L", "."], "Fit, switch layout, follow Claude"],
  [["H"], "Scrub through map history"],
  [["P", "?"], "Panel, this list"],
];

export function KeysDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) d.showModal();
    if (!open && d.open) d.close();
  }, [open]);
  return (
    <dialog ref={ref} onClose={onClose} onClick={(e) => e.target === ref.current && onClose()} className="m-auto w-[min(520px,94vw)] rounded-xl border border-line bg-panel px-5 py-4 text-tx backdrop:bg-black/40">
      <h3 className="mb-2.5 text-[14px] font-semibold">Keyboard</h3>
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-[12.5px]">
        {KEYS.map(([keys, what]) => (
          <div key={what} className="contents">
            <dt className="flex justify-end gap-1">{keys.map((k) => <Kbd key={k} className="text-[11px]">{k}</Kbd>)}</dt>
            <dd className="text-mut">{what}</dd>
          </div>
        ))}
      </dl>
    </dialog>
  );
}
