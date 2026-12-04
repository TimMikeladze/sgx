/** The palette on ⌘K: finds a thing by name, or hands the text to Ask as a question. */
import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { api } from "./api.ts";
import { askExamples } from "./ask.tsx";
import { cn, go, href, KIND, KindDot } from "./ui.tsx";

/**
 * The palette (docs/v2/ui.md): typing finds things by name, arrows and Enter open one, and Enter
 * with nothing selected opens Ask with the text as the question.
 */
export function Palette({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [text, setText] = useState("");
  const [typed, setTyped] = useState("");
  // 0..results.length-1 is a hit; results.length is the Ask row.
  const [at, setAt] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const back = useRef<HTMLElement | null>(null);
  const overview = useQuery({ queryKey: ["overview"], queryFn: api.overview });
  const find = useQuery({ queryKey: ["find", typed], queryFn: () => api.graphSearch(typed), enabled: typed.length > 1, placeholderData: (p) => p });

  useEffect(() => {
    const t = setTimeout(() => setTyped(text.trim()), 150);
    return () => clearTimeout(t);
  }, [text]);
  useEffect(() => {
    if (open) {
      back.current = document.activeElement as HTMLElement | null;
      setTimeout(() => input.current?.select(), 0);
    } else back.current?.focus?.();
  }, [open]);
  const results = typed.length > 1 ? (find.data ?? []).slice(0, 12) : [];
  const question = text.trim();
  // A single word is a name: Enter opens the first hit. A sentence is a question: Enter asks.
  const sentence = /\s/.test(question);
  useEffect(() => setAt(sentence || !results.length ? results.length : 0), [typed, results.length, sentence]);
  const onAsk = at >= results.length;
  if (!open) return null;

  const nav = (h: string) => {
    onClose();
    go(h);
  };

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center bg-[color-mix(in_srgb,var(--bg)_72%,transparent)] px-4 pt-[9vh] backdrop-blur-[2px]" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div role="dialog" aria-modal="true" aria-label="Find something or ask about this project" className="flex max-h-[78vh] w-full max-w-[720px] flex-col overflow-hidden rounded-lg border border-line bg-pane shadow-[0_18px_60px_rgb(0_0_0/0.35)]">
        <form
          className="flex items-center gap-3 border-b border-line px-4"
          onSubmit={(e) => {
            e.preventDefault();
            const fresh = typed === question && !find.isPlaceholderData && !find.isFetching;
            const hit = onAsk || !fresh ? undefined : results[at];
            if (hit) nav(href.to(hit.id));
            else if (question) nav(href.ask(question));
          }}
        >
          <input
            ref={input}
            autoFocus
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") onClose();
              if (e.key === "ArrowDown") (e.preventDefault(), setAt((i) => Math.min(results.length, i + 1)));
              if (e.key === "ArrowUp") (e.preventDefault(), setAt((i) => Math.max(0, i - 1)));
            }}
            placeholder="Find a file, symbol, commit or note, or ask how something works"
            aria-label="Find or ask"
            className="h-[52px] min-w-0 flex-1 bg-transparent text-[14px] outline-none placeholder:text-dim"
          />
          <span className="flex-none text-[12px] text-dim max-[560px]:hidden">{question ? (onAsk ? "Enter asks" : "Enter opens it") : ""}</span>
        </form>
        <div className="scroll-thin overflow-y-auto px-2 py-2">
          {!question && (
            <div className="px-2 py-1 text-[13px] text-mut">
              <p className="max-w-[70ch]">Type a name to jump to it. Press Enter to ask it as a question.</p>
              <ul className="mt-2.5 flex flex-col gap-1">
                {askExamples(overview.data).map((x) => (
                  <li key={x}>
                    <button type="button" className="text-tx underline decoration-line underline-offset-[3px] hover:decoration-tx" onClick={() => nav(href.ask(x))}>
                      {x}
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {results.length > 0 && (
            <ul role="listbox" aria-label="Things that match">
              {results.map((n, i) => (
                <li key={n.id} role="option" aria-selected={!onAsk && i === at}>
                  <button type="button" onMouseEnter={() => setAt(i)} onClick={() => nav(href.to(n.id))} className={cn("flex w-full items-start gap-2.5 rounded-md px-2 py-1.5 text-left", !onAsk && i === at && "bg-raise")}>
                    <KindDot kind={n.kind} className="mt-[6px]" />
                    <span className="min-w-0 flex-1">
                      <span className={cn("block truncate text-tx", n.kind === "file" || n.kind === "symbol" || n.kind === "area" ? "font-mono text-[12.5px]" : "text-[13px]")}>{n.label}</span>
                      <span className="block truncate text-[11.5px] text-dim">
                        {KIND[n.kind].label}, {n.sub}
                      </span>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
          {question && (
            <button type="button" onClick={() => nav(href.ask(question))} onMouseEnter={() => setAt(results.length)} className={cn("mt-1 flex w-full items-baseline gap-2 rounded-md px-2 py-2 text-left text-[13px]", onAsk && "bg-raise")}>
              <span className="flex-none font-medium text-tx">Ask</span>
              <span className="truncate text-mut">{question}</span>
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
