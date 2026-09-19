import { useEffect } from "react";
import { Kbd } from "@/components/ui/kbd";
import { compact, fmt } from "@/lib/format";
import { cn } from "@/lib/utils";

export interface LadderLevel {
  level: 0 | 1 | 2 | 3;
  text: string;
  tokens: number;
}

/** What each level of the fidelity ladder holds, for a symbol and for a file. */
export const SYMBOL_LEVELS = ["handle", "signature", "outline + doc", "full body"];
export const FILE_LEVELS = ["path", "exports", "outline", "full source"];

/** Keys 1–4 pick a level unless a text field has focus. */
export function useLevelKeys(select: (level: 0 | 1 | 2 | 3) => void) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (e.metaKey || e.ctrlKey || e.altKey || (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable))) return;
      if (e.key >= "1" && e.key <= "4") select((Number(e.key) - 1) as 0 | 1 | 2 | 3);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [select]);
}

/** L0–L3 as four tabs: level, what it holds, estimated tokens and a bar of its share of L3. */
export function Ladder({ levels, labels, selected, onSelect }: { levels: LadderLevel[]; labels: string[]; selected: number; onSelect: (level: 0 | 1 | 2 | 3) => void }) {
  const full = Math.max(1, levels[3]?.tokens ?? 1);
  return (
    <div role="tablist" aria-label="Fidelity level" className="grid grid-cols-4 border-b border-line">
      {levels.map((l) => {
        const on = l.level === selected;
        return (
          <button
            key={l.level}
            role="tab"
            aria-selected={on}
            onClick={() => onSelect(l.level)}
            className={cn("relative border-r border-line px-3.5 pb-3 pt-2.5 text-left last:border-r-0 hover:bg-hov max-[760px]:px-2 max-[760px]:pb-2.5", on && "border-b-2 border-b-acc bg-accbg hover:bg-accbg")}
          >
            <Kbd className="absolute right-2.5 top-2.5 max-[760px]:hidden">{l.level + 1}</Kbd>
            <span className="flex items-baseline gap-1.5">
              <b className={cn("font-mono text-[13px] font-medium", on && "text-acc")}>L{l.level}</b>
              <em className="truncate text-[11.5px] not-italic text-mut max-[760px]:hidden">{labels[l.level]}</em>
            </span>
            <span className="my-1.5 block text-right font-mono text-[17px] font-medium tracking-[-0.02em] tabular-nums max-[760px]:text-[14px]" title={`~${fmt(l.tokens)} tokens (est.)`}>
              <span className="max-[760px]:hidden">{fmt(l.tokens)}</span>
              <span className="hidden max-[760px]:inline">{compact(l.tokens)}</span>
              <small className="ml-[3px] text-[11px] font-normal tracking-normal text-mut">tok</small>
            </span>
            <span className="block h-1 overflow-hidden rounded-[2px] bg-hov">
              <i className={cn("block h-full", on ? "bg-acc" : "bg-dim")} style={{ width: `${Math.max(1, Math.min(100, Math.round((l.tokens / full) * 100)))}%` }} />
            </span>
          </button>
        );
      })}
    </div>
  );
}

/** "L2 is 18% of L3 · saves 972 tokens" line under the ladder. Tokens are estimates (~4 chars per token). */
export function LadderNote({ levels, selected }: { levels: LadderLevel[]; selected: number }) {
  const cur = levels[selected]!;
  const full = levels[3]!.tokens;
  const pct = full > 0 ? Math.round((cur.tokens / full) * 100) : 100;
  return (
    <div className="flex items-center justify-between gap-3 border-b border-line px-3.5 py-[7px] text-[12px] text-mut">
      <span>
        <b className="font-medium text-tx">L{cur.level}</b>{" "}
        {selected === 3 ? `is the full text · ~${fmt(cur.tokens)} tokens` : `is ${pct}% of L3 · saves ~${fmt(Math.max(0, full - cur.tokens))} tokens`} · estimate, ~4 chars/token
      </span>
    </div>
  );
}

const MAX_LINES = 1500;

/** Text of one level, in mono; `numberFrom` adds a line-number gutter. Long text is cut with a note. */
export function CodeBlock({ text, numberFrom }: { text: string; numberFrom?: number }) {
  const lines = text.split("\n");
  const shown = lines.length > MAX_LINES ? lines.slice(0, MAX_LINES) : lines;
  return (
    <div>
      <pre className="overflow-x-auto py-3 font-mono text-[12px] leading-[1.65]">
        {shown.map((line, i) => (
          <span key={i} className="grid grid-cols-[auto_1fr]" style={numberFrom === undefined ? { gridTemplateColumns: "1fr" } : undefined}>
            {numberFrom !== undefined && <span aria-hidden className="w-11 select-none pr-3 text-right text-dim">{numberFrom + i}</span>}
            <span className={cn("whitespace-pre-wrap break-words pr-3.5", numberFrom === undefined && "px-3.5")}>{line === "" ? " " : line}</span>
          </span>
        ))}
      </pre>
      {lines.length > MAX_LINES && <div className="border-t border-line px-3.5 py-1.5 text-[11.5px] text-mut">showing the first {fmt(MAX_LINES)} of {fmt(lines.length)} lines</div>}
    </div>
  );
}
