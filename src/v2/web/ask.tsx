import { useMutation, useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { api } from "./api.ts";
import { agentName, ago, go, href, KindTag, Mono } from "./ui.tsx";

const EXAMPLES = ["how does context packing work", "where is a map request marked done", "how are hooks installed for Claude Code"];

export function AskDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [text, setText] = useState("");
  const [asked, setAsked] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const back = useRef<HTMLElement | null>(null);
  const q = useQuery({ queryKey: ["ask", asked], queryFn: () => api.ask(asked), enabled: asked.length > 0, staleTime: Number.POSITIVE_INFINITY });
  const explained = useMutation({ mutationFn: (question: string) => api.explain(question) });

  useEffect(() => {
    if (open) {
      back.current = document.activeElement as HTMLElement | null;
      setTimeout(() => input.current?.focus(), 0);
    } else back.current?.focus?.();
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);
  if (!open) return null;
  const nav = (h: string) => {
    onClose();
    go(h);
  };
  const a = q.data;
  const nothing = a && !a.notes.length && !a.areas.length && !a.symbols.length && !a.sessions.length && !a.history.length;
  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center bg-[color-mix(in_srgb,var(--bg)_70%,transparent)] px-4 pt-[10vh] backdrop-blur-[2px]" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div role="dialog" aria-modal="true" aria-label="Ask about this project" className="flex max-h-[76vh] w-full max-w-[760px] flex-col overflow-hidden rounded-xl border border-line bg-panel">
        <form
          className="flex items-center gap-2 border-b border-line px-4"
          onSubmit={(e) => {
            e.preventDefault();
            setAsked(text.trim());
          }}
        >
          <input ref={input} autoFocus value={text} onChange={(e) => setText(e.target.value)} placeholder="Ask how something works, or where it lives" aria-label="Question" className="h-[52px] flex-1 bg-transparent text-[15px] outline-none placeholder:text-dim" />
          <span className="text-[12px] text-dim">Enter to ask</span>
        </form>
        <div className="overflow-y-auto px-4 py-3">
          {!asked && (
            <div className="text-[13px] text-mut">
              <p>Answers come from notes first, then the atlas, the code, git history and saved reviews, then earlier agent sessions. Each part says where it came from; select one to see it in the graph.</p>
              <ul className="mt-3 flex flex-col gap-1">
                {EXAMPLES.map((x) => (
                  <li key={x}>
                    <button type="button" className="text-acc hover:underline" onClick={() => (setText(x), setAsked(x))}>
                      {x}
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {q.isFetching && !a && <p className="text-[13px] text-mut">Looking through notes, areas, code, history and sessions…</p>}
          {q.error && <p className="text-[13px] text-bad">{q.error.message}</p>}
          {nothing && <p className="text-[13px] text-mut">Nothing matches. Try the words the code would use, or write the answer down as a concept note once you find it.</p>}
          {a && !nothing && (
            <div className="mb-3 rounded-lg border border-line bg-bg px-3 py-2.5">
              {explained.data && explained.variables === asked ? (
                <>
                  <p className="whitespace-pre-wrap text-[13.5px] leading-[1.55] text-tx">{explained.data.text}</p>
                  <ul className="mt-2 flex flex-col gap-0.5">
                    {explained.data.sources.map((x) => (
                      <li key={x.n} className="truncate text-[11.5px] text-dim">
                        [{x.n}] {x.kind} {x.label} <span className="font-mono">{x.ref}</span>
                      </li>
                    ))}
                  </ul>
                  <p className="mt-1 text-[11px] text-dim">Written by {explained.data.model} from the sources below; check them.</p>
                </>
              ) : (
                <div className="flex flex-wrap items-center gap-3">
                  <button type="button" onClick={() => explained.mutate(asked)} disabled={explained.isPending} className="h-[28px] rounded-md border border-acc bg-acc px-2.5 text-[12.5px] font-medium text-on-acc disabled:opacity-50">
                    {explained.isPending ? "Writing an answer…" : "Explain"}
                  </button>
                  <span className="text-[12px] text-mut">Has Claude write a short answer from what was found here, citing each source.</span>
                  {explained.error && <span className="text-[12px] text-bad">{explained.error.message}</span>}
                </div>
              )}
            </div>
          )}
          {a && (
            <div className="flex flex-col gap-4">
              {a.notes.length > 0 && (
                <Group title="From notes">
                  {a.notes.map((n) => (
                    <Row key={n.slug} onClick={() => nav(href.notes(n.slug))}>
                      <div className="flex items-center gap-2">
                        <KindTag kind={n.kind} />
                        <span className="text-[13px] font-medium text-tx">{n.title}</span>
                        {n.freshness !== "current" && <span className="text-[12px] text-warn">code changed since</span>}
                      </div>
                      {n.excerpt && <p className="mt-0.5 line-clamp-2 text-[12.5px] text-mut">{n.excerpt}</p>}
                    </Row>
                  ))}
                </Group>
              )}
              {a.areas.length > 0 && (
                <Group title="From the atlas">
                  {a.areas.map((ar) => (
                    <Row key={ar.key} onClick={() => nav(href.graph(`area:${ar.key}`))}>
                      <Mono className="font-semibold text-tx">{ar.key}</Mono>
                      <p className="mt-0.5 text-[12.5px] text-mut">{ar.purpose}</p>
                      {ar.entry.length > 0 && <p className="mt-0.5 truncate font-mono text-[11.5px] text-dim">{ar.entry.map((e) => e.qualname).join(", ")}</p>}
                    </Row>
                  ))}
                </Group>
              )}
              {a.historyFirst ? (
                <>
              {a.history.length > 0 && (
                <Group title="From history">
                  {a.history.map((h) => (
                    <Row key={h.id} onClick={() => nav(href.graph(h.id))}>
                      <p className="text-[13px] text-tx">{h.label}</p>
                      <p className="text-[11.5px] text-dim">
                        {h.sub}
                        {h.ts ? `, ${ago(h.ts)}` : ""}
                      </p>
                    </Row>
                  ))}
                </Group>
              )}
              {a.symbols.length > 0 && (
                <Group title="From the code">
                  {a.symbols.map((s) => (
                    <Row key={`${s.path}#${s.qualname}`} onClick={() => nav(s.kind === "file" ? href.graph(`file:${s.path}`) : href.graph(`sym:${s.path}#${s.qualname}`))}>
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
              )}
                </>
              ) : (
                <>
              {a.symbols.length > 0 && (
                <Group title="From the code">
                  {a.symbols.map((s) => (
                    <Row key={`${s.path}#${s.qualname}`} onClick={() => nav(s.kind === "file" ? href.graph(`file:${s.path}`) : href.graph(`sym:${s.path}#${s.qualname}`))}>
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
              )}
              {a.history.length > 0 && (
                <Group title="From history">
                  {a.history.map((h) => (
                    <Row key={h.id} onClick={() => nav(href.graph(h.id))}>
                      <p className="text-[13px] text-tx">{h.label}</p>
                      <p className="text-[11.5px] text-dim">
                        {h.sub}
                        {h.ts ? `, ${ago(h.ts)}` : ""}
                      </p>
                    </Row>
                  ))}
                </Group>
              )}
                </>
              )}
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
          )}
        </div>
      </div>
    </div>
  );
}

function Group({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section>
      <h3 className="mb-1 text-[12px] font-semibold text-mut">{title}</h3>
      <ul className="flex flex-col">{children}</ul>
    </section>
  );
}

function Row({ children, onClick }: { children: ReactNode; onClick: () => void }) {
  return (
    <li>
      <button type="button" onClick={onClick} className="block w-full rounded-md px-2 py-1.5 text-left hover:bg-hov focus-visible:bg-hov">
        {children}
      </button>
    </li>
  );
}
