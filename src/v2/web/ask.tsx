/** Ask (docs/v2/ui.md): the ask field and the page at #/ask, which shows an answer by source beside the text an agent gets. */
import { useMutation, useQuery } from "@tanstack/react-query";
import { useEffect, useState, type ReactNode } from "react";
import { api, type Answer, type Overview } from "./api.ts";
import { AgentText, agentName, ago, Block, Button, cn, go, href, Mono, NoteKind, type Route } from "./ui.tsx";

/** Questions this repository can answer: its busiest area, a symbol other areas call, and an area with a decision. */
export function askExamples(o: Overview | undefined): string[] {
  if (!o) return [];
  const areas = [...o.atlas.areas].filter((a) => a.key !== "(root)").sort((a, b) => b.commits90 - a.commits90 || b.files - a.files);
  const entry = areas.flatMap((a) => a.entry).sort((a, b) => b.callers - a.callers)[0];
  const decided = areas.find((a) => (a.notes.decision ?? 0) + (a.notes.rule ?? 0) > 0);
  return [areas[0] ? `what is ${areas[0].key} for` : "", entry ? `where is ${entry.qualname} called` : "", decided ? `what was decided about ${decided.key}` : areas[1] ? `how does ${areas[1].key} work` : ""].filter(Boolean);
}

/** The ask field: on the project page and at the top of Ask. Submitting opens `#/ask?q=`. */
export function AskField({ initial = "", autoFocus, large }: { initial?: string; autoFocus?: boolean; large?: boolean }) {
  const [text, setText] = useState(initial);
  useEffect(() => setText(initial), [initial]);
  return (
    <form
      role="search"
      className={cn("flex items-center gap-2 rounded-lg border border-line bg-pane pl-3.5 pr-1.5 focus-within:border-mut", large ? "h-[46px]" : "h-[40px]")}
      onSubmit={(e) => {
        e.preventDefault();
        if (text.trim()) go(href.ask(text.trim()));
      }}
    >
      <input value={text} onChange={(e) => setText(e.target.value)} autoFocus={autoFocus} placeholder="Ask how something works, where it is, or why it is that way" aria-label="Ask about this project" className={cn("min-w-0 flex-1 bg-transparent outline-none placeholder:text-dim", large ? "text-[14px]" : "text-[14px]")} />
      <Button type="submit" tone="primary" disabled={!text.trim()}>
        Ask
      </Button>
    </form>
  );
}

export function AskExamples({ className }: { className?: string }) {
  const o = useQuery({ queryKey: ["overview"], queryFn: api.overview });
  const examples = askExamples(o.data);
  if (!examples.length) return null;
  return (
    <p className={cn("flex flex-wrap gap-x-4 gap-y-1 text-[12.5px] text-mut", className)}>
      <span>Try</span>
      {examples.map((x) => (
        <a key={x} href={href.ask(x)} className="text-tx underline decoration-line underline-offset-[3px] hover:decoration-tx">
          {x}
        </a>
      ))}
    </p>
  );
}

/**
 * Ask (docs/v2/ui.md): the answer grouped by where it came from, beside the text an agent gets for
 * the same question. The question is in the address, so an answer can be linked.
 */
export function AskPage({ route }: { route: Route }) {
  const q = (route.params.get("q") ?? "").trim();
  const answer = useQuery({ queryKey: ["ask", q], queryFn: () => api.ask(q), enabled: q.length > 0, staleTime: Number.POSITIVE_INFINITY });
  const agent = useQuery({ queryKey: ["tool", "ask", q], queryFn: () => api.tool("ask", q), enabled: q.length > 0, staleTime: Number.POSITIVE_INFINITY, retry: false });
  const explained = useMutation({ mutationFn: (question: string) => api.explain(question) });
  const notes = useQuery({ queryKey: ["notes"], queryFn: api.notes, enabled: !q });
  const newest = (notes.data ?? [])
    .filter((n) => n.source === "note" && n.status !== "retired" && n.kind !== "concept")
    .sort((x, y) => (Date.parse(y.created) || 0) - (Date.parse(x.created) || 0))
    .slice(0, 6);
  const a = answer.data;
  const nothing = a && !a.notes.length && !a.areas.length && !a.symbols.length && !a.sessions.length && !a.history.length;
  const written = explained.data && explained.variables === q ? explained.data : undefined;
  return (
    <div className="scroll-thin h-full overflow-y-auto bg-pane">
      <div className="max-w-[1320px] px-5 py-4 max-[760px]:px-4">
        <div className="max-w-[760px]">
          <h1 className="text-[14px] font-semibold leading-[1.3]">{q ? "Ask" : "Ask this project"}</h1>
          {!q && <p className="mt-1.5 max-w-[68ch] text-[13px] text-mut">The answer comes from notes first, then the map of areas, the code, git history and saved reviews, then earlier agent sessions. Each part says where it came from. Agents ask the same thing with sgx ask and get the same sources as text.</p>}
          <div className="mt-4">
            <AskField initial={q} autoFocus={!q} large />
          </div>
          {!q && <AskExamples className="mt-3" />}
          {!q && newest.length > 0 && (
            <section className="mt-5">
              <h2 className="text-[13px] font-semibold text-tx">Written down lately</h2>
              <ul className="mt-1.5 divide-y divide-line2 border-y border-line2">
                {newest.map((n) => (
                  <li key={n.slug}>
                    <a href={href.note(n.slug)} className="flex items-baseline gap-2.5 px-2 py-2 hover:bg-raise">
                      <NoteKind kind={n.kind} className="w-[62px] flex-none" />
                      <span className="min-w-0 flex-1 text-[13px] leading-[1.35] text-tx">{n.title}</span>
                      <span className="flex-none font-mono text-[11.5px] text-dim max-[560px]:hidden">{n.area}</span>
                    </a>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </div>

        {q && (
          <div className="mt-5 grid grid-cols-[minmax(0,1fr)_340px] gap-6 max-[1100px]:grid-cols-1 max-[1100px]:gap-6">
            <div className="min-w-0">
              {answer.isFetching && !a && <p className="text-[13px] text-mut">Looking through notes, areas, code, history and sessions…</p>}
              {answer.error && <p className="text-[13px] text-bad">{answer.error.message}</p>}
              {nothing && (
                <div className="max-w-[640px]">
                  <p className="text-[14px] font-medium text-tx">Nothing in the project matches that.</p>
                  <p className="mt-1 text-[13px] text-mut">Try the words the code would use. When you find the answer, write it down as a concept note so the next person and the next agent get it.</p>
                  <div className="mt-3">
                    <Button onClick={() => go(href.note(undefined, "all"))}>Open Memory to write a note</Button>
                  </div>
                </div>
              )}
              {a && !nothing && (
                <>
                  {written && (
                    <div className="mb-7 max-w-[72ch]">
                      <p className="whitespace-pre-wrap text-[14px] leading-[1.6] text-tx">{written.text}</p>
                      <ul className="mt-3 flex flex-col gap-0.5">
                        {written.sources.map((x) => (
                          <li key={x.n} className="truncate text-[12px] text-mut">
                            [{x.n}] {x.kind} {x.label} <span className="font-mono">{x.ref}</span>
                          </li>
                        ))}
                      </ul>
                      <p className="mt-1.5 text-[12px] text-dim">Written by {written.model} from the sources below. Check them.</p>
                    </div>
                  )}
                  <Found a={a} />
                </>
              )}
            </div>

            <aside className="flex min-w-0 flex-col gap-5">
              {a && !nothing && !written && (
                <Block title="A written answer">
                  <p className="text-[12.5px] text-mut">Has Claude write a short answer from what was found here, citing each source. It runs the claude CLI on this machine.</p>
                  <div className="mt-2 flex flex-wrap items-center gap-3">
                    <Button tone="primary" onClick={() => explained.mutate(q)} disabled={explained.isPending}>
                      {explained.isPending ? "Writing an answer…" : "Explain"}
                    </Button>
                    {explained.error && <span className="text-[12px] text-bad">{explained.error.message}</span>}
                  </div>
                </Block>
              )}
              <Block title="What an agent gets for this question">
                <p className="mb-2 text-[12.5px] text-mut">
                  The text <Mono className="text-tx">sgx ask</Mono> and the MCP tool return.
                </p>
                {agent.isFetching ? <p className="text-[12.5px] text-mut">Running ask…</p> : agent.error ? <p className="text-[12.5px] text-bad">{agent.error.message}</p> : <AgentText text={agent.data?.text ?? ""} empty="Nothing. An agent asking this gets no text back." />}
              </Block>
            </aside>
          </div>
        )}
      </div>
    </div>
  );
}

function Found({ a }: { a: Answer }) {
  const nav = go;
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
        <Row key={`${s.path}#${s.qualname}:${s.line}`} onClick={() => nav(s.via === "text" && s.excerptLine ? href.file(s.path, s.excerptLine) : s.kind === "file" ? href.file(s.path) : href.symbol(s.path, s.qualname))}>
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
            <Row key={n.slug} onClick={() => nav(n.source === "doc" ? href.file(n.file) : href.note(n.slug))}>
              <div className="flex flex-wrap items-baseline gap-x-2">
                <NoteKind kind={n.kind} />
                <span className=" text-[13px] text-tx">{n.title}</span>
                {n.freshness !== "current" && <span className="text-[12px] text-warn">code changed since</span>}
              </div>
              {n.excerpt && <p className="truncate text-[12px] text-mut">{n.excerpt}</p>}
            </Row>
          ))}
        </Group>
      )}
      {a.areas.length > 0 && (
        <Group title="From the map">
          {a.areas.map((ar) => (
            <Row key={ar.key} onClick={() => nav(href.area(ar.key))}>
              <Mono className="font-semibold text-tx">{ar.key}</Mono>
              <p className="mt-0.5 text-[13px] text-mut">{ar.purpose}</p>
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
              <p className="line-clamp-2 text-[12.5px] text-tx">{s.excerpt || s.intent}</p>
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
      <h2 className="mb-1 text-[13px] font-semibold text-tx">{title}</h2>
      <ul className="divide-y divide-line2 border-y border-line2">{children}</ul>
    </section>
  );
}

function Row({ children, onClick }: { children: ReactNode; onClick: () => void }) {
  return (
    <li>
      <button type="button" onClick={onClick} className="block w-full px-2 py-1 text-left hover:bg-raise focus-visible:bg-raise">
        {children}
      </button>
    </li>
  );
}
