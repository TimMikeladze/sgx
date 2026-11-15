import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api, type NoteView } from "./api.ts";
import { Excerpt } from "./code.tsx";
import { DecideInline, NoteComposer, NoteItem } from "./shared.tsx";
import { AgentText, ago, Block, Button, cn, Empty, Failed, go, href, Loading, Markdown, Mono, NoteKind, NoteState, plural, Toggle, type Route } from "./ui.tsx";

type KindFilter = "all" | NoteView["kind"];
type StateFilter = "all" | "needs" | "accepted" | "docs";

const KIND_OPTIONS: { id: KindFilter; label: string }[] = [
  { id: "all", label: "All" },
  { id: "decision", label: "Decisions" },
  { id: "rule", label: "Rules" },
  { id: "gotcha", label: "Gotchas" },
  { id: "concept", label: "Concepts" },
  { id: "question", label: "Questions" },
];
const STATE_OPTIONS: { id: StateFilter; label: string }[] = [
  { id: "all", label: "Any state" },
  { id: "needs", label: "Needs review" },
  { id: "accepted", label: "Accepted" },
  { id: "docs", label: "Documents" },
];

const needsReview = (n: NoteView): boolean => n.source === "note" && n.status !== "retired" && (n.status === "proposed" || n.kind === "question" || n.freshness !== "current");

export function MemoryPage({ route }: { route: Route }) {
  const q = useQuery({ queryKey: ["notes"], queryFn: api.notes });
  const [kind, setKind] = useState<KindFilter>("all");
  const [state, setState] = useState<StateFilter>("all");
  const [text, setText] = useState("");
  const [composing, setComposing] = useState(false);
  const slug = route.id;
  if (q.isPending) return <Loading>Reading .sgx/notes…</Loading>;
  if (q.error) return <Failed>{q.error.message}</Failed>;
  const notes = q.data.filter((n) => n.status !== "retired" || slug === n.slug);
  const words = text.trim().toLowerCase();
  const shown = notes.filter(
    (n) => (kind === "all" || n.kind === kind) && (state === "all" || (state === "needs" ? needsReview(n) : state === "docs" ? n.source === "doc" : n.status === "accepted" && n.source === "note")) && (!words || `${n.title} ${n.body} ${n.area}`.toLowerCase().includes(words)),
  );
  const current = slug ? q.data.find((n) => n.slug === slug) : undefined;
  const waiting = notes.filter(needsReview).length;
  const own = notes.filter((n) => n.source === "note").length;
  return (
    <div className="grid h-full min-h-0 grid-cols-[430px_minmax(0,1fr)] max-[1000px]:block max-[1000px]:overflow-y-auto">
      <aside className={cn("flex min-h-0 flex-col border-r border-line bg-bg max-[1000px]:border-r-0 max-[1000px]:border-b", current && "max-[1000px]:hidden")}>
        <div className="flex-none border-b border-line px-4 py-3">
          <div className="flex items-center gap-2">
            <h1 className="text-[14px] font-semibold">Memory</h1>
            <Button className="ml-auto" tone="primary" onClick={() => setComposing(!composing)}>
              {composing ? "Cancel" : "New note"}
            </Button>
          </div>
          <p className="mt-1 text-[12.5px] text-mut">
            {plural(own, "note")} in .sgx/notes, {plural(notes.length - own, "document")}
            {waiting ? `, ${waiting} waiting on a person` : ""}. Each note is a Markdown file committed with the code; an agent gets the ones anchored to a file when it opens it.
          </p>
          {composing && (
            <div className="mt-3">
              <NoteComposer initial={{ kind: "decision", title: "", anchors: "", body: "" }} onDone={(s) => (setComposing(false), s && go(href.note(s)))} />
            </div>
          )}
          <div className="mt-3 flex flex-col gap-2">
            <Toggle label="Kind" value={kind} options={KIND_OPTIONS} onChange={setKind} />
            <Toggle label="State" value={state} options={STATE_OPTIONS} onChange={setState} />
            <input value={text} onChange={(e) => setText(e.target.value)} placeholder="Filter by words" aria-label="Filter notes by words" className="h-[28px] w-full rounded-md border border-line bg-pane px-2 text-[12.5px] outline-none placeholder:text-dim focus:border-mut" />
          </div>
        </div>
        <ul className="scroll-thin min-h-0 flex-1 divide-y divide-line2 overflow-y-auto max-[1000px]:overflow-visible">
          {shown.length === 0 && <li className="px-4 py-3 text-[12.5px] text-mut">No note matches. Change the filters, or write the first one.</li>}
          {shown.map((n) => (
            <li key={n.slug}>
              <NoteItem n={n} selected={slug === n.slug} showArea />
            </li>
          ))}
        </ul>
      </aside>
      <main className="scroll-thin min-h-0 overflow-y-auto bg-pane px-8 py-6 max-[1000px]:overflow-visible max-[760px]:px-4">
        {current ? (
          <NoteDetail key={current.slug} note={current} />
        ) : (
          <div className="max-w-[640px]">
            <Empty title={slug ? `No note called ${slug}` : "Select a note"}>Rules and gotchas reach an agent before it changes the code they cover. Questions wait here for a person. Proposed notes are what agents wrote down; accept the ones that are right.</Empty>
          </div>
        )}
      </main>
    </div>
  );
}

function NoteDetail({ note }: { note: NoteView }) {
  const qc = useQueryClient();
  const detail = useQuery({ queryKey: ["note", note.slug], queryFn: () => api.note(note.slug) });
  const [mode, setMode] = useState<"view" | "edit" | "replace">("view");
  const done = () => void qc.invalidateQueries();
  const status = useMutation({ mutationFn: (s: NoteView["status"]) => api.setStatus(note.slug, s), onSuccess: done });
  const reanchor = useMutation({ mutationFn: () => api.reanchor(note.slug), onSuccess: done });
  const n = detail.data?.note ?? note;
  const error = status.error ?? reanchor.error;
  const anchorText = n.anchors.map((a) => `${a.path}${a.qualname ? `#${a.qualname}` : ""}`).join(", ");
  const back = (
    <a href={href.note()} className="mb-3 hidden text-[12.5px] text-mut underline underline-offset-2 max-[1000px]:inline-block">
      All notes
    </a>
  );
  if (mode !== "view")
    return (
      <article className="max-w-[72ch]">
        {back}
        <h1 className="text-[15px] font-semibold">{mode === "edit" ? "Edit note" : "Replace with a new note"}</h1>
        <p className="mt-1 text-[12.5px] text-mut">{mode === "edit" ? "Saving rewrites the file and pins the anchors to the code as it is now." : `The new note records that it replaces "${n.title}"; the old one is retired and stays readable.`}</p>
        <div className="mt-3">
          <NoteComposer
            initial={{ kind: n.kind, title: n.title, anchors: anchorText, body: n.body }}
            save={(v) => (mode === "edit" ? api.editNote(n.slug, v).then((x) => x.slug) : api.supersede(n.slug, v).then((x) => x.note.slug))}
            label={mode === "edit" ? "Save changes" : "Replace"}
            onDone={(slug) => {
              setMode("view");
              done();
              if (slug && slug !== n.slug) go(href.note(slug));
            }}
          />
        </div>
      </article>
    );
  const symbolAnchors = n.anchorStates.filter((a) => a.state !== "missing" && !a.anchor.path.endsWith("/") && !a.anchor.path.includes("*"));
  return (
    <article className="max-w-[820px]">
      {back}
      <div className="flex flex-wrap items-baseline gap-2">
        <NoteKind kind={n.kind} className="text-[13px]" />
        <NoteState note={n} />
        <span className="text-[12px] text-dim">{n.by ? `by ${n.by}` : ""}</span>
        <a href={href.thing(n.source === "doc" ? `doc:${n.file}` : `note:${n.slug}`)} className="ml-auto text-[12px] text-mut underline underline-offset-2 hover:text-tx">
          Connections
        </a>
      </div>
      <h1 className="mt-2 max-w-[30ch] font-serif text-[26px] leading-[1.25] text-tx">{n.title}</h1>
      {n.body ? <Markdown text={n.body} className="mt-4" /> : <p className="mt-4 text-mut">No body.</p>}

      {n.source === "note" && (
        <div className="mt-6 flex flex-wrap items-center gap-2">
          {n.kind === "question" ? (
            <DecideInline slug={n.slug} className="w-full max-w-[640px]" />
          ) : n.status === "proposed" ? (
            <>
              <Button tone="primary" onClick={() => status.mutate("accepted")} disabled={status.isPending}>
                Accept
              </Button>
              <Button tone="danger" onClick={() => status.mutate("retired")} disabled={status.isPending}>
                Reject
              </Button>
            </>
          ) : n.status === "accepted" ? (
            <>
              {n.freshness === "changed" && (
                <Button tone="primary" onClick={() => status.mutate("accepted")} disabled={status.isPending}>
                  Still holds
                </Button>
              )}
              <Button tone="danger" onClick={() => status.mutate("retired")} disabled={status.isPending}>
                Retire
              </Button>
            </>
          ) : (
            <Button onClick={() => status.mutate("proposed")}>Restore as proposed</Button>
          )}
          <Button onClick={() => setMode("edit")}>Edit</Button>
          {n.status !== "retired" && <Button onClick={() => setMode("replace")}>Replace</Button>}
          <Mono className="text-dim">{n.file}</Mono>
        </div>
      )}
      {n.supersedes && (
        <p className="mt-3 text-[12.5px] text-mut">
          Replaces{" "}
          <a className="text-tx underline underline-offset-2" href={href.note(n.supersedes)}>
            {n.supersedes}
          </a>
          .
        </p>
      )}
      {(detail.data?.supersededBy.length ?? 0) > 0 && (
        <p className="mt-3 text-[12.5px] text-warn">
          Replaced by{" "}
          {detail.data!.supersededBy.map((x) => (
            <a key={x} className="text-tx underline underline-offset-2" href={href.note(x)}>
              {x}
            </a>
          ))}
          .
        </p>
      )}
      {error && <p className="mt-2 text-[12.5px] text-bad">{error.message}</p>}
      {n.source === "note" && n.status === "accepted" && n.freshness === "changed" && <p className="mt-2 text-[12.5px] text-warn">The code this note is anchored to changed after it was accepted. "Still holds" re-pins it to the code as it is now.</p>}
      {n.source === "note" && n.freshness === "missing" && (
        <div className="mt-2 flex flex-wrap items-center gap-2 text-[12.5px] text-bad">
          An anchor points at code that no longer exists.
          <Button onClick={() => reanchor.mutate()} disabled={reanchor.isPending}>
            Find where it moved
          </Button>
          {reanchor.data && <span className="text-mut">{reanchor.data.moved.length ? reanchor.data.moved.map((m) => `${m.from} moved to ${m.to} (${m.how})`).join("; ") : reanchor.data.ambiguous.length ? `ambiguous: ${reanchor.data.ambiguous.join("; ")}; edit the anchor by hand` : "no symbol with the same body or name; edit the anchor or retire the note"}</span>}
        </div>
      )}

      <Block title="The code it is anchored to" className="mt-8">
        {n.anchorStates.length === 0 ? (
          <p className="text-[12.5px] text-mut">Not anchored. Agents only find it through sgx ask.</p>
        ) : (
          <ul className="flex flex-col gap-3">
            {n.anchorStates.map((a, i) => {
              const dir = a.anchor.path.endsWith("/") || a.anchor.path.includes("*");
              return (
                <li key={i}>
                  <div className="flex items-baseline gap-2">
                    <a href={dir ? href.thing(`area:${a.anchor.path.replace(/\/+$/, "")}`) : a.anchor.qualname ? href.symbol(a.anchor.path, a.anchor.qualname) : href.file(a.anchor.path)} className="font-mono text-[12px] text-tx hover:underline">
                      {a.anchor.path}
                      {a.anchor.qualname ? `#${a.anchor.qualname}` : ""}
                    </a>
                    {a.line && <span className="text-[12px] text-dim">line {a.line}</span>}
                    <span className={cn("ml-auto text-[12px]", a.state === "current" ? "text-mut" : a.state === "changed" ? "text-warn" : "text-bad")}>{a.state === "current" ? "unchanged since written" : a.state === "changed" ? "changed since written" : a.movedTo ? `moved to ${a.movedTo}` : "gone"}</span>
                  </div>
                  {symbolAnchors.includes(a) && a.anchor.qualname && (
                    <div className="mt-1.5">
                      <Excerpt path={a.anchor.path} qualname={a.anchor.qualname} />
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </Block>

      {n.source === "note" && (
        <Block title="What agents get" className="mt-7">
          <p className="mb-1.5 max-w-[72ch] text-[12.5px] text-mut">
            {n.status === "retired"
              ? "Nothing: a retired note is not shown to agents."
              : n.anchors.length
                ? `This text is added to an agent's context the first time it reads or edits ${n.anchors.length === 1 ? "the anchored code" : "any of the anchored code"} in a session, and when its prompt matches the note.`
                : "This text is added to an agent's context when its prompt matches the note. With no anchor, opening a file never brings it up."}
            {detail.data ? ` Shown to ${plural(detail.data.shownTo, "session")} in the last two days.` : ""}
          </p>
          {n.status !== "retired" && detail.data && <AgentText text={detail.data.delivered} empty="" />}
        </Block>
      )}

      {n.source === "note" && (
        <Block title="Commits since it was written" className="mt-7">
          {(detail.data?.commitsSince.length ?? 0) === 0 ? (
            <p className="text-[12.5px] text-mut">No commit touched its files after {n.created || "it was written"}.</p>
          ) : (
            <ul>
              {detail.data!.commitsSince.map((c) => (
                <li key={c.sha} className="flex items-baseline gap-2 border-b border-line2 py-1 text-[12.5px] last:border-b-0">
                  <a href={href.thing(`commit:${c.sha}`)} className="truncate text-tx hover:underline">
                    {c.subject}
                  </a>
                  <span className="ml-auto flex-none text-dim">
                    {c.author}, {ago(c.ts)}, +{c.insertions} −{c.deletions}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </Block>
      )}

      {detail.data?.brief.map((b) => (
        <Block key={b.path} title={<Mono>{b.path}</Mono>} className="mt-7">
          <p className="text-[12.5px] text-mut">
            {plural(b.callers.count, "caller")} outside the file in {plural(b.callers.files, "file")}. Tests that reach it: {b.tests.length ? b.tests.join(", ") : "none"}.{b.owners.length ? ` Owners: ${b.owners.map((o) => o.name).join(", ")}.` : ""}
            {b.sessions.length > 0 ? ` Last edited by ${b.sessions[0]!.agent} ${ago(b.sessions[0]!.ended)}.` : ""}
          </p>
        </Block>
      ))}
    </article>
  );
}
