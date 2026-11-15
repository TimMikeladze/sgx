import { useMutation, useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { api, type Answer } from "./api.ts";
import { agentName, ago, cn, go, href, KIND, KindDot, Mono, NoteKind } from "./ui.tsx";

const EXAMPLES = ["how does a note reach an agent", "where is the review packet built", "why are notes shown once per session"];

/**
 * The palette (docs/v2/ui.md): typing finds things by name, arrows and Enter open one, and Enter
 * with nothing selected asks the question.
 */
export function Palette({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [text, setText] = useState("");
  const [typed, setTyped] = useState("");
  const [asked, setAsked] = useState("");
  const [at, setAt] = useState(-1);
  const input = useRef<HTMLInputElement>(null);
  const back = useRef<HTMLElement | null>(null);
  const find = useQuery({ queryKey: ["find", typed], queryFn: () => api.graphSearch(typed), enabled: typed.length > 1, placeholderData: (p) => p });
  const answer = useQuery({ queryKey: ["ask", asked], queryFn: () => api.ask(asked), enabled: asked.length > 0, staleTime: Number.POSITIVE_INFINITY });
  const explained = useMutation({ mutationFn: (question: string) => api.explain(question) });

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
  if (!open) return null;

  const nav = (h: string) => {
    onClose();
    go(h);
  };
  const results = typed.length > 1 && text.trim() !== asked ? (find.data ?? []).slice(0, 12) : [];
  const a = asked && text.trim() === asked ? answer.data : undefined;
  const nothing = a && !a.notes.length && !a.areas.length && !a.symbols.length && !a.sessions.length && !a.history.length;

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center bg-[color-mix(in_srgb,var(--bg)_72%,transparent)] px-4 pt-[9vh] backdrop-blur-[2px]" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div role="dialog" aria-modal="true" aria-label="Search or ask about this project" className="flex max-h-[78vh] w-full max-w-[760px] flex-col overflow-hidden rounded-lg border border-line bg-pane shadow-[0_18px_60px_rgb(0_0_0/0.3)]">
        <form
          className="flex items-center gap-3 border-b border-line px-4"
          onSubmit={(e) => {
            e.preventDefault();
            const hit = results[at];
            if (hit) nav(href.to(hit.id));
            else if (text.trim()) setAsked(text.trim());
          }}
        >
          <input
            ref={input}
            autoFocus
            value={text}
            onChange={(e) => (setText(e.target.value), setAt(-1))}
            onKeyDown={(e) => {
              if (e.key === "Escape") onClose();
              if (e.key === "ArrowDown" && results.length) (e.preventDefault(), setAt((i) => Math.min(results.length - 1, i + 1)));
              if (e.key === "ArrowUp" && results.length) (e.preventDefault(), setAt((i) => Math.max(-1, i - 1)));
            }}
            placeholder="Find a file, symbol, commit or note, or ask how something works"
            aria-label="Search or ask"
            className="h-[50px] min-w-0 flex-1 bg-transparent text-[15px] outline-none placeholder:text-dim"
          />
          <span className="flex-none text-[12px] text-dim max-[560px]:hidden">{at >= 0 ? "Enter opens it" : "Enter asks"}</span>
        </form>
        <div className="scroll-thin overflow-y-auto px-2 py-2">
          {!text.trim() && (
            <div className="px-2 py-1 text-[13px] text-mut">
              <p className="max-w-[70ch]">Type a name to jump to it. Press Enter to ask: the answer comes from notes first, then the map of areas, the code, git history and saved reviews, then earlier agent sessions, and each part says where it came from.</p>
              <ul className="mt-3 flex flex-col gap-1">
                {EXAMPLES.map((x) => (
                  <li key={x}>
                    <button type="button" className="text-tx underline decoration-line underline-offset-2 hover:decoration-tx" onClick={() => (setText(x), setAsked(x))}>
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
                <li key={n.id} role="option" aria-selected={i === at}>
                  <button type="button" onMouseEnter={() => setAt(i)} onClick={() => nav(href.to(n.id))} className={cn("flex w-full items-start gap-2.5 rounded-md px-2 py-1.5 text-left", i === at && "bg-raise")}>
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
          {typed.length > 1 && text.trim() !== asked && find.data && results.length === 0 && <p className="px-2 py-1 text-[13px] text-mut">Nothing is named like that. Press Enter to ask it as a question.</p>}
          {asked && text.trim() === asked && answer.isFetching && !a && <p className="px-2 py-1 text-[13px] text-mut">Looking through notes, areas, code, history and sessions…</p>}
          {answer.error && text.trim() === asked && <p className="px-2 py-1 text-[13px] text-bad">{answer.error.message}</p>}
          {nothing && <p className="px-2 py-1 text-[13px] text-mut">Nothing matches. Try the words the code would use, or write the answer down as a concept note once you find it.</p>}
          {a && !nothing && (
            <>
              <div className="mx-2 mb-3 rounded-md border border-line bg-bg px-3 py-2.5">
                {explained.data && explained.variables === asked ? (
                  <>
                    <p className="whitespace-pre-wrap font-serif text-[15px] leading-[1.55] text-tx">{explained.data.text}</p>
                    <ul className="mt-2 flex flex-col gap-0.5">
                      {explained.data.sources.map((x) => (
                        <li key={x.n} className="truncate text-[11.5px] text-dim">
                          [{x.n}] {x.kind} {x.label} <span className="font-mono">{x.ref}</span>
                        </li>
                      ))}
                    </ul>
                    <p className="mt-1 text-[11.5px] text-dim">Written by {explained.data.model} from the sources below; check them.</p>
                  </>
                ) : (
                  <div className="flex flex-wrap items-center gap-3">
                    <button type="button" onClick={() => explained.mutate(asked)} disabled={explained.isPending} className="h-[28px] rounded-md border border-tx bg-tx px-2.5 text-[12.5px] font-medium text-pane disabled:opacity-50">
                      {explained.isPending ? "Writing an answer…" : "Explain"}
                    </button>
                    <span className="text-[12px] text-mut">Has Claude write a short answer from what was found here, citing each source.</span>
                    {explained.error && <span className="text-[12px] text-bad">{explained.error.message}</span>}
                  </div>
                )}
              </div>
              <Found a={a} nav={nav} />
            </>
          )}
        </div>
      </div>
    </div>
  );
}

function Found({ a, nav }: { a: Answer; nav: (h: string) => void }) {
  const history = a.history.length > 0 && (
    <Group title="From history">
      {a.history.map((h) => (
        <Row key={h.id} onClick={() => nav(href.to(h.id))}>
          <p className="text-[13px] text-tx">{h.label}</p>
          <p className="text-[11.5px] text-dim">
            {h.sub}
            {h.ts ? `, ${ago(h.ts)}` : ""}
          </p>
        </Row>
      ))}
    </Group>
  );
  const code = a.symbols.length > 0 && (
    <Group title="From the code">
      {a.symbols.map((s) => (
        <Row key={`${s.path}#${s.qualname}`} onClick={() => nav(s.via === "text" && s.excerptLine ? href.file(s.path, s.excerptLine) : s.kind === "file" ? href.file(s.path) : href.symbol(s.path, s.qualname))}>
          <div className="flex items-baseline gap-2">
            <Mono className="text-tx">{s.qualname}</Mono>
            <span className="text-[11.5px] text-dim">{s.kind}</span>
            <Mono className="ml-auto truncate text-dim">
              {s.path}:{s.excerptLine ?? s.line}
            </Mono>
          </div>
          {s.excerpt && <p className="mt-0.5 truncate font-mono text-[11.5px] text-mut">{s.excerpt}</p>}
          {s.via === "concept" && <p className="mt-0.5 text-[11.5px] text-mut">judged into concept {s.matched[0]}</p>}
        </Row>
      ))}
    </Group>
  );
  return (
    <div className="flex flex-col gap-4 pb-2">
      {a.notes.length > 0 && (
        <Group title="From notes">
          {a.notes.map((n) => (
            <Row key={n.slug} onClick={() => nav(href.note(n.slug))}>
              <div className="flex flex-wrap items-baseline gap-x-2">
                <NoteKind kind={n.kind} />
                <span className="font-serif text-[14.5px] text-tx">{n.title}</span>
                {n.freshness !== "current" && <span className="text-[12px] text-warn">code changed since</span>}
              </div>
              {n.excerpt && <p className="mt-0.5 line-clamp-2 font-serif text-[13px] text-mut">{n.excerpt}</p>}
            </Row>
          ))}
        </Group>
      )}
      {a.areas.length > 0 && (
        <Group title="From the map">
          {a.areas.map((ar) => (
            <Row key={ar.key} onClick={() => nav(href.area(ar.key))}>
              <Mono className="font-semibold text-tx">{ar.key}</Mono>
              <p className="mt-0.5 font-serif text-[13px] text-mut">{ar.purpose}</p>
              {ar.entry.length > 0 && <p className="mt-0.5 truncate font-mono text-[11.5px] text-dim">{ar.entry.map((e) => e.qualname).join(", ")}</p>}
            </Row>
          ))}
        </Group>
      )}
      {/* "Why", "when" and "who" are answered by history, so it comes before the code. */}
      {a.historyFirst ? history : code}
      {a.historyFirst ? code : history}
      {a.sessions.length > 0 && (
        <Group title="From earlier sessions">
          {a.sessions.map((s) => (
            <Row key={s.id} onClick={() => nav(href.session(s.id))}>
              <p className="text-[12px] text-mut">
                {agentName(s.agent)} {ago(s.ended)}
              </p>
              <p className="line-clamp-2 text-[12.5px] text-tx">{s.intent}</p>
            </Row>
          ))}
        </Group>
      )}
    </div>
  );
}

function Group({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section>
      <h3 className="mb-0.5 px-2 text-[12px] font-semibold text-mut">{title}</h3>
      <ul>{children}</ul>
    </section>
  );
}

function Row({ children, onClick }: { children: ReactNode; onClick: () => void }) {
  return (
    <li>
      <button type="button" onClick={onClick} className="block w-full rounded-md px-2 py-1.5 text-left hover:bg-raise focus-visible:bg-raise">
        {children}
      </button>
    </li>
  );
}
