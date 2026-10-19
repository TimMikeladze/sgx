import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState, type FormEvent } from "react";
import { api, type NoteView } from "./api.ts";
import { ago, Button, cn, Empty, go, href, KindTag, Markdown, Mono, Section, StatusText, Toggle, type Route } from "./ui.tsx";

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

export function NotesPage({ route }: { route: Route }) {
  const q = useQuery({ queryKey: ["notes"], queryFn: api.notes });
  const [kind, setKind] = useState<KindFilter>("all");
  const [state, setState] = useState<StateFilter>("all");
  const [composing, setComposing] = useState(false);
  const slug = route.params.get("slug");
  if (q.isPending) return <p className="p-6 text-mut">Reading .sgx/notes…</p>;
  if (q.error) return <p className="p-6 text-bad">{q.error.message}</p>;
  const notes = q.data.filter((n) => n.status !== "retired" || slug === n.slug);
  const shown = notes.filter((n) => (kind === "all" || n.kind === kind) && (state === "all" || (state === "needs" ? needsReview(n) : state === "docs" ? n.source === "doc" : n.status === "accepted" && n.source === "note")));
  const current = slug ? q.data.find((n) => n.slug === slug) : undefined;
  return (
    <div className="grid h-full min-h-0 grid-cols-[420px_minmax(0,1fr)] max-[1000px]:grid-cols-1">
      <aside className="min-h-0 overflow-y-auto border-r border-line px-4 py-5 max-[1000px]:border-r-0 max-[1000px]:border-b">
        <div className="flex items-center gap-2">
          <h1 className="text-[15px] font-semibold">Notes</h1>
          <span className="text-[12px] text-mut">{notes.filter((n) => n.source === "note").length} in .sgx/notes, {notes.filter((n) => n.source === "doc").length} documents</span>
          <Button className="ml-auto" tone="primary" onClick={() => setComposing(!composing)}>
            {composing ? "Cancel" : "New note"}
          </Button>
        </div>
        <p className="mt-1 text-[12.5px] text-mut">Each note is a Markdown file committed with the code. Agents see the ones anchored to a file when they open it.</p>
        {composing && (
          <div className="mt-3">
            <NoteComposer initial={{ kind: "decision", title: "", anchors: "", body: "" }} onDone={(s) => (setComposing(false), s && go(href.notes(s)))} />
          </div>
        )}
        <div className="mt-4 flex flex-wrap gap-2">
          <Toggle label="Kind" value={kind} options={KIND_OPTIONS} onChange={setKind} />
          <Toggle label="State" value={state} options={STATE_OPTIONS} onChange={setState} />
        </div>
        <ul className="mt-3 flex flex-col gap-1.5">
          {shown.length === 0 && <Empty title="No notes match">Change the filters, or write the first note.</Empty>}
          {shown.map((n) => (
            <li key={n.slug}>
              <a href={href.notes(n.slug)} className={cn("block rounded-md border px-3 py-2", slug === n.slug ? "border-acc bg-accbg" : "border-line bg-panel hover:bg-hov")}>
                <div className="flex items-center gap-2">
                  <KindTag kind={n.kind} />
                  <StatusText note={n} />
                  {n.area && <Mono className="ml-auto truncate text-dim">{n.area}</Mono>}
                </div>
                <p className="mt-1 text-[13px] font-medium leading-[1.35] text-tx">{n.title}</p>
              </a>
            </li>
          ))}
        </ul>
      </aside>
      <main className="min-h-0 overflow-y-auto px-6 py-5 max-[760px]:px-4">{current ? <NoteDetail note={current} /> : <Empty title="Select a note">Rules and gotchas are shown to agents before they open the code they cover; questions wait here for a person.</Empty>}</main>
    </div>
  );
}

function NoteDetail({ note }: { note: NoteView }) {
  const qc = useQueryClient();
  const detail = useQuery({ queryKey: ["note", note.slug], queryFn: () => api.note(note.slug) });
  const [choice, setChoice] = useState("");
  const [mode, setMode] = useState<"view" | "edit" | "replace">("view");
  const done = () => void qc.invalidateQueries();
  const status = useMutation({ mutationFn: (s: NoteView["status"]) => api.setStatus(note.slug, s), onSuccess: done });
  const answer = useMutation({ mutationFn: () => api.answer(note.slug, choice), onSuccess: () => (setChoice(""), done()) });
  const reanchor = useMutation({ mutationFn: () => api.reanchor(note.slug), onSuccess: done });
  const n = detail.data?.note ?? note;
  const error = status.error ?? answer.error ?? reanchor.error;
  const anchorText = n.anchors.map((a) => `${a.path}${a.qualname ? `#${a.qualname}` : ""}`).join(", ");
  if (mode !== "view")
    return (
      <article className="max-w-[80ch]">
        <h1 className="text-[16px] font-semibold">{mode === "edit" ? "Edit note" : "Replace with a new note"}</h1>
        <p className="mt-1 text-[12.5px] text-mut">{mode === "edit" ? "Saving rewrites the file and pins the anchors to the code as it is now." : `The new note records that it replaces "${n.title}"; the old one is retired and stays readable.`}</p>
        <div className="mt-3">
          <NoteComposer
            initial={{ kind: n.kind, title: n.title, anchors: anchorText, body: n.body }}
            save={(v) => (mode === "edit" ? api.editNote(n.slug, v).then((x) => x.slug) : api.supersede(n.slug, v).then((x) => x.note.slug))}
            label={mode === "edit" ? "Save changes" : "Replace"}
            onDone={(slug) => {
              setMode("view");
              done();
              if (slug && slug !== n.slug) go(href.notes(slug));
            }}
          />
        </div>
      </article>
    );
  return (
    <article className="max-w-[80ch]">
      <div className="flex flex-wrap items-center gap-2">
        <KindTag kind={n.kind} />
        <StatusText note={n} />
        <span className="text-[12px] text-dim">{n.by ? `by ${n.by}` : ""}</span>
        <a href={href.graph(n.source === "doc" ? `doc:${n.file}` : `note:${n.slug}`)} className="ml-auto text-[12px] text-acc hover:underline">
          Open in graph
        </a>
      </div>
      <h1 className="mt-2 text-[20px] font-semibold leading-[1.3]">{n.title}</h1>
      {n.body ? <Markdown text={n.body} className="mt-3" /> : <p className="mt-3 text-mut">No body.</p>}

      {n.source === "note" && (
        <div className="mt-5 flex flex-wrap items-center gap-2">
          {n.kind === "question" ? (
            <form
              className="flex w-full flex-wrap gap-2"
              onSubmit={(e: FormEvent) => {
                e.preventDefault();
                if (choice.trim()) answer.mutate();
              }}
            >
              <input value={choice} onChange={(e) => setChoice(e.target.value)} placeholder="Your decision, in one sentence" aria-label="Decision" className="h-[30px] min-w-[260px] flex-1 rounded-md border border-line bg-panel px-2.5 text-[13px] outline-none focus:border-acc" />
              <Button type="submit" tone="primary" disabled={!choice.trim() || answer.isPending}>
                Decide
              </Button>
            </form>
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
          <a className="text-acc hover:underline" href={href.notes(n.supersedes)}>
            {n.supersedes}
          </a>
          .
        </p>
      )}
      {(detail.data?.supersededBy.length ?? 0) > 0 && (
        <p className="mt-3 text-[12.5px] text-warn">
          Replaced by{" "}
          {detail.data!.supersededBy.map((x) => (
            <a key={x} className="text-acc hover:underline" href={href.notes(x)}>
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
          {reanchor.data && <span className="text-mut">{reanchor.data.moved.length ? reanchor.data.moved.map((m) => `${m.from} → ${m.to} (${m.how})`).join("; ") : reanchor.data.ambiguous.length ? `ambiguous: ${reanchor.data.ambiguous.join("; ")}; edit the anchor by hand` : "no symbol with the same body or name; edit the anchor or retire the note"}</span>}
        </div>
      )}

      <Section title="Anchored to" className="mt-7">
        {n.anchorStates.length === 0 ? (
          <p className="text-[12.5px] text-mut">Not anchored. Agents only find it through sgx v2 ask.</p>
        ) : (
          <ul className="flex flex-col gap-1">
            {n.anchorStates.map((a, i) => (
              <li key={i} className="flex items-baseline gap-2">
                <Mono className="text-tx">
                  {a.anchor.path}
                  {a.anchor.qualname ? `#${a.anchor.qualname}` : ""}
                </Mono>
                {a.line && <span className="text-[12px] text-dim">line {a.line}</span>}
                <span className={cn("ml-auto text-[12px]", a.state === "current" ? "text-ok" : a.state === "changed" ? "text-warn" : "text-bad")}>
                  {a.state === "current" ? "unchanged" : a.state === "changed" ? "changed since written" : a.movedTo ? `moved to ${a.movedTo}` : "gone"}
                </span>
              </li>
            ))}
          </ul>
        )}
      </Section>

      {n.source === "note" && (
        <Section title="Commits since it was written" className="mt-6">
          {(detail.data?.commitsSince.length ?? 0) === 0 ? (
            <p className="text-[12.5px] text-mut">No commit touched its files after {n.created || "it was written"}.</p>
          ) : (
            <ul className="flex flex-col gap-1">
              {detail.data!.commitsSince.map((c) => (
                <li key={c.sha} className="flex items-baseline gap-2 text-[12.5px]">
                  <a href={href.graph(`commit:${c.sha}`)} className="truncate text-tx hover:underline">
                    {c.subject}
                  </a>
                  <span className="ml-auto flex-none text-dim">
                    {c.author}, {ago(c.ts)}, +{c.insertions} −{c.deletions}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </Section>
      )}

      {detail.data?.brief.map((b) => (
        <Section key={b.path} title={<Mono>{b.path}</Mono>} className="mt-6">
          <p className="text-[12.5px] text-mut">
            {b.callers.count} callers outside the file in {b.callers.files} files. Tests that reach it: {b.tests.length ? b.tests.join(", ") : "none"}.{b.owners.length ? ` Owners: ${b.owners.map((o) => o.name).join(", ")}.` : ""}
          </p>
          {b.sessions.length > 0 && <p className="mt-1 text-[12.5px] text-mut">Last edited by {b.sessions[0]!.agent} {ago(b.sessions[0]!.ended)}.</p>}
        </Section>
      ))}
    </article>
  );
}

type Draft = { kind: NoteView["kind"]; title: string; body: string; anchors: string[] };

export function NoteComposer({ initial, onDone, save: saver, label = "Save note" }: { initial: { kind: NoteView["kind"]; title: string; anchors: string; body: string }; onDone: (slug?: string) => void; save?: (d: Draft) => Promise<string>; label?: string }) {
  const qc = useQueryClient();
  const [kind, setKind] = useState(initial.kind);
  const [title, setTitle] = useState(initial.title);
  const [anchors, setAnchors] = useState(initial.anchors);
  const [body, setBody] = useState(initial.body);
  const save = useMutation({
    mutationFn: () => {
      const d = { kind, title, body, anchors: anchors.split(/[\s,]+/).filter(Boolean) };
      return saver ? saver(d) : api.createNote(d).then((r) => r.note.slug);
    },
    onSuccess: (slug) => {
      void qc.invalidateQueries();
      onDone(slug);
    },
  });
  const field = "w-full rounded-md border border-line bg-panel px-2.5 py-1.5 text-[13px] outline-none focus:border-acc";
  return (
    <form
      className="flex flex-col gap-2 rounded-lg border border-line bg-bg p-3"
      onSubmit={(e) => {
        e.preventDefault();
        if (title.trim()) save.mutate();
      }}
    >
      <select value={kind} onChange={(e) => setKind(e.target.value as NoteView["kind"])} aria-label="Kind" className={cn(field, "h-[30px] py-0")}>
        <option value="decision">Decision: what we chose and why</option>
        <option value="rule">Rule: must stay true</option>
        <option value="gotcha">Gotcha: surprising behaviour, a past failure</option>
        <option value="concept">Concept: what an area or idea means</option>
        <option value="question">Question: needs a person to decide</option>
      </select>
      <input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Title, as one sentence" aria-label="Title" className={field} />
      <input value={anchors} onChange={(e) => setAnchors(e.target.value)} placeholder="Anchors: src/x.ts#symbol, src/dir/" aria-label="Anchors" className={cn(field, "font-mono text-[12px]")} />
      <textarea value={body} onChange={(e) => setBody(e.target.value)} placeholder="Why, and what someone changing this code must know" aria-label="Body" rows={4} className={field} />
      {save.error && <p className="text-[12.5px] text-bad">{save.error.message}</p>}
      <div className="flex gap-2">
        <Button type="submit" tone="primary" disabled={!title.trim() || save.isPending}>
          {label}
        </Button>
        <Button onClick={() => onDone()}>Cancel</Button>
      </div>
    </form>
  );
}
