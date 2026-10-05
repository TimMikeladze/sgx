/** The message box over the map: tell main Claude what to do next, or ask on the side, about the selected topics. */
import { X } from "lucide-react";
import { useRef, useState, type Ref } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { MOD_HINT } from "./Inspector";
import type { MapNode } from "./model";
import { Spinner } from "./ui";

export function Composer(props: {
  context: MapNode[];
  mode: "main" | "side";
  connected: boolean;
  running: boolean;
  queued: number;
  onMode: (m: "main" | "side") => void;
  onRemove: (id: string) => void;
  onSend: (text: string, mode: "main" | "side") => Promise<boolean>;
  onEscape: () => void;
  ref?: Ref<HTMLTextAreaElement>;
}) {
  const [text, setText] = useState("");
  const local = useRef<HTMLTextAreaElement | null>(null);
  const mode = props.connected ? props.mode : "main";
  const send = async () => {
    if (!text.trim()) return;
    if (await props.onSend(text.trim(), mode)) {
      setText("");
      if (local.current) local.current.style.height = "auto";
    }
  };
  return (
    <form
      data-overlay
      className="absolute bottom-3.5 left-3.5 right-[88px] z-[3] mx-auto grid max-w-[680px] gap-1.5 rounded-lg border border-line bg-panel py-2 pl-3 pr-2 shadow-[0_6px_20px_-8px_rgba(0,0,0,.25)] max-[760px]:right-3.5"
      onSubmit={(e) => {
        e.preventDefault();
        void send();
      }}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-1.5 overflow-hidden text-[11.5px] text-mut max-[760px]:hidden">
        {props.context.length ? "About" : "About the whole project"}
        {props.context.map((n) => (
          <span key={n.id} className="inline-flex h-[22px] max-w-[220px] items-center gap-1 rounded-[5px] border border-line bg-bg pl-2 pr-0.5 text-[12px] text-tx">
            <span className="truncate">{n.label}</span>
            <button type="button" aria-label={`Remove ${n.label} from context`} onClick={() => props.onRemove(n.id)} className="px-0.5 text-dim hover:text-tx">
              <X size={12} />
            </button>
          </span>
        ))}
        {props.running ? (
          <span className="inline-flex h-[22px] items-center gap-1.5 rounded-[5px] bg-accbg px-2 text-acc">
            <Spinner />
            Claude is on your request
          </span>
        ) : props.queued ? (
          <span className="inline-flex h-[22px] items-center rounded-[5px] bg-accbg px-2 text-acc">{props.queued} queued for the agent</span>
        ) : null}
      </div>
      <div className="flex min-w-0 items-end gap-2">
        <div role="radiogroup" aria-label="Who answers" className="mb-0.5 inline-flex flex-none gap-0.5 rounded-md bg-hov p-[3px]">
          {(["main", "side"] as const).map((m) => (
            <button
              key={m}
              type="button"
              role="radio"
              aria-checked={mode === m}
              disabled={m === "side" && !props.connected}
              title={m === "main" ? "Main Claude: steers the goal" : props.connected ? "A copy of the session answers; main Claude keeps working" : MOD_HINT}
              onClick={() => {
                props.onMode(m);
                local.current?.focus();
              }}
              className={cn("h-6 rounded-[4px] px-2 text-[12px] capitalize text-mut disabled:opacity-40", mode === m && "bg-panel font-semibold text-tx shadow-sm")}
            >
              {m}
            </button>
          ))}
        </div>
        <textarea
          ref={(el) => {
            local.current = el;
            if (typeof props.ref === "function") props.ref(el);
            else if (props.ref) (props.ref as { current: HTMLTextAreaElement | null }).current = el;
          }}
          rows={1}
          value={text}
          aria-label="Message to the agent"
          placeholder={mode === "side" ? "Ask on the side; Claude keeps working…" : "Tell the agent what to do next…"}
          onChange={(e) => {
            setText(e.target.value);
            e.target.style.height = "auto";
            e.target.style.height = `${Math.min(120, e.target.scrollHeight)}px`;
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              void send();
            }
            if (e.key === "Escape") {
              e.currentTarget.blur();
              props.onEscape();
            }
          }}
          className="max-h-[120px] min-h-8 min-w-0 flex-1 resize-none bg-transparent py-1.5 text-[13px] leading-[1.45] outline-none placeholder:text-dim"
        />
        <Button type="submit" disabled={!text.trim()}>
          Send
        </Button>
      </div>
    </form>
  );
}
