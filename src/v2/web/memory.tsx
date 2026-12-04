/** Memory (docs/v2/ui.md): the review queue with its keyboard, the library grouped by area, and the note reader. */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { api, type NoteView, type Overview } from "./api.ts";
import { Excerpt } from "./code.tsx";
import { DecideInline, NoteComposer, NoteItem } from "./shared.tsx";
import { AgentText, ago, Block, Button, cn, Failed, go, href, InlineMd, Loading, Markdown, Mono, NoteKind, NoteState, plural, Toggle, useKeys, type Route } from "./ui.tsx";

type View = "review" | "all";
type Reason = "question" | "stale" | "proposed";
type KindFilter = "all" | NoteView["kind"];
type StateFilter = "all" | "accepted" | "proposed" | "docs" | "retired";

const KIND_OPTIONS: { id: KindFilter; label: string }[] = [
  { id: "all", label: "All" },
  { id: "decision", label: "Decisions" },
  { id: "rule", label: "Rules" },
  { id: "gotcha", label: "Gotchas" },
  { id: "concept", label: "Concepts" },
  { id: "question", label: "Questions" },
];
const KIND_WORD: Record<NoteView["kind"], [string, string]> = { decision: ["decision", "decisions"], rule: ["rule", "rules"], gotcha: ["gotcha", "gotchas"], concept: ["concept", "concepts"], question: ["question", "questions"] };

/** Why a note waits on a person, in the same terms as the server's `needs`. */
export function reviewReason(n: NoteView): Reason | null {
  if (n.source !== "note" || n.status === "retired") return null;
  if (n.kind === "question") return "question";
  if (n.status === "proposed") return "proposed";
  return n.freshness !== "current" ? "stale" : null;
}

const REASONS: { id: Reason; title: string; say: string }[] = [
  { id: "question", title: "Questions for you", say: "An agent asked instead of deciding. Your answer becomes an accepted decision." },
  { id: "stale", title: "Check these still hold", say: "Accepted, and the code it is anchored to changed since." },
  { id: "proposed", title: "Proposed by agents", say: "Written down by an agent. Agents already get it; accepting says it is right." },
];

export const kindCounts = (counts: Partial<Record<NoteView["kind"], number>>): string =>
  (Object.keys(KIND_WORD) as NoteView["kind"][])
    .filter((k) => (counts[k] ?? 0) > 0)
    .map((k) => plural(counts[k]!, ...KIND_WORD[k]))
    .join(", ");

const created = (n: NoteView): number => Date.parse(n.created) || 0;

export function MemoryPage({ route }: { route: Route }) {
  const q = useQuery({ queryKey: ["notes"], queryFn: api.notes });
  const o = useQuery({ queryKey: ["overview"], queryFn: api.overview });
  const [kind, setKind] = useState<KindFilter>("all");
  const [state, setState] = useState<StateFilter>("all");
  const [area, setArea] = useState<string | null>(null);
  const [text, setText] = useState("");
  const [composing, setComposing] = useState<{ anchors: string } | null>(null);
  const slug = route.id;
  const all = q.data ?? [];
  const queue = useMemo(() => REASONS.flatMap((r) => all.filter((n) => reviewReason(n) === r.id).sort((a, b) => created(b) - created(a))), [all]);
  // Moving with J and K keeps the open note in sight in the list.
  useEffect(() => {
    document.querySelector('[data-notes] [aria-current="page"]')?.scrollIntoView({ block: "nearest" });
  }, [slug, q.isPending]);
  if (q.isPending) return <Loading>Reading .sgx/notes…</Loading>;
  if (q.error) return <Failed>{q.error.message}</Failed>;

  const asked = route.params.get("view");
  const view: View = asked === "all" || asked === "review" ? asked : slug ? (queue.some((n) => n.slug === slug) ? "review" : "all") : queue.length ? "review" : "all";
  const live = all.filter((n) => n.status !== "retired");
  const words = text.trim().toLowerCase();
  const library = all
    .filter((n) => (state === "retired" ? n.status === "retired" : n.status !== "retired" || n.slug === slug))
    .filter((n) => (kind === "all" || n.kind === kind) && (state === "all" || state === "retired" || (state === "docs" ? n.source === "doc" : n.source === "note" && n.status === state)) && (area === null || n.area === area) && (!words || `${n.title} ${n.body} ${n.area}`.toLowerCase().includes(words)));
  const groups = new Map<string, NoteView[]>();
  for (const n of library) groups.set(n.area, [...(groups.get(n.area) ?? []), n]);
  const areaOrder = [...groups.keys()].sort((a, b) => (a === "" ? 1 : b === "" ? -1 : a.localeCompare(b)));
  const list = view === "review" ? queue : areaOrder.flatMap((k) => groups.get(k)!);
  const current = slug ? all.find((n) => n.slug === slug) : view === "review" ? queue[0] : undefined;
  const openPane = Boolean(slug) || Boolean(composing);

  return (
    <div className="grid h-full min-h-0 grid-cols-[340px_minmax(0,1fr)] max-[1000px]:block max-[1000px]:overflow-y-auto">
      <aside className={cn("flex min-h-0 flex-col border-r border-line bg-bg max-[1000px]:border-r-0", openPane && "max-[1000px]:hidden")}>
        <div className="flex-none border-b border-line px-4 pb-3 pt-3.5">
          <div className="flex items-center gap-2">
            <h1 className="text-[14px] font-semibold">Memory</h1>
            <Button className="ml-auto" onClick={() => setComposing(composing ? null : { anchors: "" })}>
              {composing ? "Cancel" : "New note"}
            </Button>
          </div>
          <div role="tablist" aria-label="Which notes" className="mt-3 grid grid-cols-2 gap-1 rounded-lg border border-line bg-pane p-1">
            {(
              [
                { id: "review", label: "To review", n: queue.length },
                { id: "all", label: "All notes", n: live.length },
              ] as const
            ).map((t) => (
              <a key={t.id} role="tab" aria-selected={view === t.id} href={href.note(undefined, t.id)} className={cn("flex h-[30px] items-center justify-center gap-2 rounded-md text-[13px] font-medium", view === t.id ? "bg-raise text-tx" : "text-mut hover:text-tx")}>
                {t.label}
                <span className={cn("tabular-nums", t.id === "review" && t.n > 0 ? "font-semibold text-note" : "text-dim")}>{t.n}</span>
              </a>
            ))}
          </div>
          {view === "all" && (
            <div className="mt-3 flex flex-col gap-2">
              <Toggle label="Kind" value={kind} options={KIND_OPTIONS} onChange={setKind} />
              <div className="flex gap-2">
                <select value={state} onChange={(e) => setState(e.target.value as StateFilter)} aria-label="State" className="h-[28px] flex-none rounded-md border border-line bg-pane px-1.5 text-[12.5px] text-tx">
                  <option value="all">Any state</option>
                  <option value="accepted">Accepted</option>
                  <option value="proposed">Proposed</option>
                  <option value="docs">Documents</option>
                  <option value="retired">Retired</option>
                </select>
                <input value={text} onChange={(e) => setText(e.target.value)} placeholder="Filter by words" aria-label="Filter notes by words" className="h-[28px] min-w-0 flex-1 rounded-md border border-line bg-pane px-2 text-[12.5px] outline-none placeholder:text-dim focus:border-mut" />
              </div>
              {area !== null && (
                <p className="text-[12.5px] text-mut">
                  Only <Mono className="text-tx">{area || "not anchored"}</Mono>.{" "}
                  <button type="button" className="text-tx underline underline-offset-2" onClick={() => setArea(null)}>
                    Show every area
                  </button>
                </p>
              )}
            </div>
          )}
          {view === "review" && queue.length > 0 && (
            <p className="mt-2.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px] text-mut max-[1000px]:hidden">
              <span>
                <kbd>J</kbd> <kbd>K</kbd> move
              </span>
              <span>
                <kbd>A</kbd> accept
              </span>
              <span>
                <kbd>X</kbd> reject
              </span>
              <span>
                <kbd>E</kbd> edit
              </span>
            </p>
          )}
        </div>
        <div data-notes className="scroll-thin min-h-0 flex-1 overflow-y-auto max-[1000px]:overflow-visible">
          {view === "review" ? (
            queue.length === 0 ? (
              <p className="px-4 py-3 text-[12.5px] text-mut">Nothing waits on you.</p>
            ) : (
              REASONS.map((r) => {
                const items = queue.filter((n) => reviewReason(n) === r.id);
                if (!items.length) return null;
                return (
                  <section key={r.id}>
                    <h2 className="sticky top-0 z-10 flex items-baseline gap-2 border-b border-line2 bg-bg px-3 py-1 text-[12px] font-semibold text-tx">
                      {r.title}
                      <span className="font-normal tabular-nums text-dim">{items.length}</span>
                    </h2>
                    <ul className="divide-y divide-line2 border-b border-line2">
                      {items.map((n) => (
                        <li key={n.slug}>
                          <NoteItem n={n} selected={current?.slug === n.slug} showArea view="review" />
                        </li>
                      ))}
                    </ul>
                  </section>
                );
              })
            )
          ) : library.length === 0 ? (
            <p className="px-4 py-3 text-[12.5px] text-mut">{live.length ? "No note matches the filters." : "Nothing is written down yet. Write the first note, or let an agent propose one with sgx note."}</p>
          ) : (
            areaOrder.map((k) => (
              <section key={k}>
                <h2 className="sticky top-0 z-10 flex items-baseline gap-2 border-b border-line2 bg-bg px-3 py-1">
                  {k ? (
                    <a href={href.area(k)} className="font-mono text-[12px] font-semibold text-tx hover:underline">
                      {k}
                    </a>
                  ) : (
                    <span className="text-[12px] font-semibold text-tx">Not anchored to code</span>
                  )}
                  <span className="text-[12px] tabular-nums text-dim">{groups.get(k)!.length}</span>
                </h2>
                <ul className="divide-y divide-line2 border-b border-line2">
                  {groups.get(k)!.map((n) => (
                    <li key={n.slug}>
                      <NoteItem n={n} selected={slug === n.slug} view="all" />
                    </li>
                  ))}
                </ul>
              </section>
            ))
          )}
        </div>
      </aside>

      <main className={cn("scroll-thin min-h-0 overflow-y-auto bg-pane max-[1000px]:overflow-visible", !openPane && "max-[1000px]:hidden")}>
        {composing ? (
          <div className="max-w-[72ch] px-5 py-4 max-[760px]:px-4">
            <h1 className="text-[14px] font-semibold leading-[1.3]">New note</h1>
            <p className="mt-1.5 text-[13px] text-mut">Saved as a Markdown file in .sgx/notes, to commit with the code. Anchor it to the code it is about and agents get it when they open that code.</p>
            <div className="mt-4">
              <NoteComposer initial={{ kind: "decision", title: "", anchors: composing.anchors, body: "" }} onDone={(s) => (setComposing(null), s && go(href.note(s, "all")))} />
            </div>
          </div>
        ) : current ? (
          <NoteReader key={current.slug} note={current} view={view} list={list.map((n) => n.slug)} queued={queue.length} />
        ) : slug ? (
          <div className="px-5 py-4 max-[760px]:px-4">
            <p className="text-[14px] font-medium text-tx">No note called {slug}</p>
            <p className="mt-1 text-[13px] text-mut">It may have been renamed or deleted. <a className="text-tx underline underline-offset-2" href={href.note(undefined, "all")}>All notes</a></p>
          </div>
        ) : view === "review" ? (
          <div className="max-w-[68ch] px-5 py-4 max-[760px]:px-4">
            <h1 className="text-[14px] font-semibold leading-[1.3]">Nothing waits on you</h1>
            <p className="mt-2 text-[14px] leading-[1.5] text-tx">Three things land here: a question an agent asked instead of deciding, a note an agent proposed, and an accepted note whose code changed after it was accepted.</p>
            <div className="mt-4">
              <Button onClick={() => go(href.note(undefined, "all"))}>Read what is written down</Button>
            </div>
          </div>
        ) : (
          <Library notes={live} overview={o.data} onArea={setArea} area={area} onWrite={(anchors) => setComposing({ anchors })} />
        )}
      </main>
    </div>
  );
}

/** The library with no note open: every area, what is written down about it, and the areas with nothing. */
function Library({ notes, overview, onArea, area, onWrite }: { notes: NoteView[]; overview?: Overview; onArea: (k: string | null) => void; area: string | null; onWrite: (anchors: string) => void }) {
  const own = notes.filter((n) => n.source === "note");
  const docs = notes.length - own.length;
  const by = new Map<string, NoteView[]>();
  for (const n of notes) by.set(n.area, [...(by.get(n.area) ?? []), n]);
  const areas = overview?.atlas.areas ?? [];
  const keys = [...new Set([...areas.map((a) => a.key), ...by.keys()])].filter(Boolean);
  const rows = keys
    .map((k) => {
      const list = by.get(k) ?? [];
      const counts: Partial<Record<NoteView["kind"], number>> = {};
      for (const n of list) counts[n.kind] = (counts[n.kind] ?? 0) + 1;
      const a = areas.find((x) => x.key === k);
      return { key: k, list, counts, waiting: list.filter((n) => reviewReason(n)).length, purpose: a?.purpose ?? "", busy: a?.commits90 ?? 0 };
    })
    .sort((x, y) => y.list.length - x.list.length || y.busy - x.busy);
  const covered = rows.filter((r) => r.list.length).length;
  const loose = by.get("") ?? [];
  const m = overview?.memory;
  return (
    <div className="max-w-[980px] px-5 py-4 max-[760px]:px-4">
      <h1 className="text-[14px] font-semibold leading-[1.3]">What is written down</h1>
      <p className="mt-2 max-w-[68ch] text-[14px] leading-[1.5] text-tx">
        {own.length ? `${plural(own.length, "note")} about ${covered} of ${plural(rows.length, "area")}${docs ? `, and ${plural(docs, "document")} that cover code` : ""}.` : "Nothing yet."} Each note is a Markdown file in .sgx/notes, committed with the code. An agent gets a note the first time it opens the code the note is anchored to.
        {m && m.shown.sessions > 0 ? ` In the last two days ${plural(m.shown.notes, "note")} reached ${plural(m.shown.sessions, "agent session")}.` : ""}
      </p>
      <div className="mt-5 overflow-hidden rounded-lg border border-line">
        <table className="w-full table-fixed text-left text-[13px]">
          <thead className="border-b border-line bg-bg text-[12px] text-mut">
            <tr>
              <th className="w-[150px] px-3.5 py-2 font-medium max-[760px]:w-[110px]">Area</th>
              <th className="px-3.5 py-2 font-medium max-[760px]:hidden">What it is for</th>
              <th className="w-[280px] px-3.5 py-2 font-medium max-[1200px]:w-[200px]">Written down</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.key} className={cn("border-b border-line2 align-top last:border-b-0", area === r.key && "bg-raise")}>
                <td className="px-3.5 py-2.5">
                  <a href={href.area(r.key)} className="break-all font-mono text-[12px] font-semibold text-tx hover:underline">
                    {r.key}
                  </a>
                </td>
                <td className="px-3.5 py-2.5 max-[760px]:hidden">
                  <p className={cn("line-clamp-2 text-[13px] leading-[1.4]", r.purpose ? "text-mut" : "italic text-dim")}>{r.purpose ? <InlineMd text={r.purpose} /> : "No description yet"}</p>
                </td>
                <td className="px-3.5 py-2.5">
                  {r.list.length ? (
                    <button type="button" onClick={() => onArea(area === r.key ? null : r.key)} aria-pressed={area === r.key} className="text-left hover:underline" title={`List only the notes about ${r.key}`}>
                      <span className="font-medium text-note">{kindCounts(r.counts)}</span>
                      {r.waiting > 0 && <span className="text-mut">, {r.waiting} to review</span>}
                    </button>
                  ) : (
                    <span className="text-dim">
                      Nothing{r.busy ? `, ${plural(r.busy, "commit")} in 90 days` : ""}.{" "}
                      <button type="button" className="text-tx underline underline-offset-2" onClick={() => onWrite(`${r.key}/`)}>
                        Write a note
                      </button>
                    </span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {loose.length > 0 && (
        <p className="mt-3 text-[12.5px] text-mut">
          {plural(loose.length, "note")} {loose.length === 1 ? "is" : "are"} not anchored to code, so agents only find {loose.length === 1 ? "it" : "them"} through sgx ask.{" "}
          <button type="button" className="text-tx underline underline-offset-2" onClick={() => onArea("")}>
            List {loose.length === 1 ? "it" : "them"}
          </button>
        </p>
      )}
    </div>
  );
}

function NoteReader({ note, view, list, queued }: { note: NoteView; view: View; list: string[]; queued: number }) {
  const qc = useQueryClient();
  const detail = useQuery({ queryKey: ["note", note.slug], queryFn: () => api.note(note.slug) });
  const [mode, setMode] = useState<"view" | "edit" | "replace">("view");
  const n = detail.data?.note ?? note;
  const at = list.indexOf(n.slug);
  const prev = at > 0 ? list[at - 1] : undefined;
  const next = at >= 0 ? list[at + 1] : undefined;
  const reason = reviewReason(n);
  const inQueue = view === "review" && at >= 0;
  /** After a decision in the queue the next item opens; in the library the note stays. */
  const advance = () => {
    void qc.invalidateQueries();
    if (inQueue) go(href.note(next ?? prev, "review"));
  };
  const status = useMutation({ mutationFn: (s: NoteView["status"]) => api.setStatus(n.slug, s), onSuccess: advance });
  const reanchor = useMutation({ mutationFn: () => api.reanchor(n.slug), onSuccess: () => void qc.invalidateQueries() });
  const error = status.error ?? reanchor.error;
  const own = n.source === "note";
  const primary = !own || n.kind === "question" ? undefined : n.status === "proposed" ? { label: "Accept", run: () => status.mutate("accepted") } : n.status === "accepted" && n.freshness === "changed" ? { label: "Still holds", run: () => status.mutate("accepted") } : undefined;
  const drop = !own || n.status === "retired" || n.kind === "question" ? undefined : { label: n.status === "proposed" ? "Reject" : "Retire", run: () => status.mutate("retired") };
  const viewing = mode === "view";
  useKeys({
    j: next ? () => go(href.note(next, view)) : undefined,
    k: prev ? () => go(href.note(prev, view)) : undefined,
    a: viewing && primary && !status.isPending ? primary.run : undefined,
    x: viewing && drop && !status.isPending ? drop.run : undefined,
    e: viewing && own ? () => setMode("edit") : undefined,
    d: viewing && n.kind === "question" ? () => document.querySelector<HTMLInputElement>("[data-decide]")?.focus() : undefined,
  });
  const anchorText = n.anchors.map((a) => `${a.path}${a.qualname ? `#${a.qualname}` : ""}`).join(", ");
  const back = (
    <a href={href.note(undefined, view)} className="hidden text-[12.5px] text-mut underline underline-offset-2 max-[1000px]:inline-block">
      {view === "review" ? "To review" : "All notes"}
    </a>
  );
  if (!viewing)
    return (
      <article className="max-w-[72ch] px-5 py-4 max-[760px]:px-4">
        <h1 className="text-[14px] font-semibold leading-[1.3]">{mode === "edit" ? "Edit note" : "Replace with a new note"}</h1>
        <p className="mt-1.5 text-[13px] text-mut">{mode === "edit" ? "Saving rewrites the file and pins the anchors to the code as it is now." : `The new note records that it replaces "${n.title}"; the old one is retired and stays readable.`}</p>
        <div className="mt-4">
          <NoteComposer
            initial={{ kind: n.kind, title: n.title, anchors: anchorText, body: n.body }}
            save={(v) => (mode === "edit" ? api.editNote(n.slug, v).then((x) => x.slug) : api.supersede(n.slug, v).then((x) => x.note.slug))}
            label={mode === "edit" ? "Save changes" : "Replace"}
            onDone={(s) => {
              setMode("view");
              void qc.invalidateQueries();
              if (s && s !== n.slug) go(href.note(s, view));
            }}
          />
        </div>
      </article>
    );
  return (
    <div>
      <div className="sticky top-0 z-10 flex min-h-[44px] flex-wrap items-center gap-x-3 gap-y-1 border-b border-line bg-pane px-5 py-1 text-[12.5px] text-mut max-[760px]:px-4">
        {back}
        {inQueue ? (
          <span>
            <span className="font-medium tabular-nums text-tx">
              {at + 1} of {queued}
            </span>{" "}
            to review{reason ? `: ${REASONS.find((r) => r.id === reason)!.say}` : ""}
          </span>
        ) : (
          <span className="max-[1000px]:hidden">{n.area ? <Mono>{n.area}</Mono> : "Not anchored to code"}</span>
        )}
        <span className="ml-auto flex flex-none items-center gap-1.5">
          <Button onClick={() => prev && go(href.note(prev, view))} disabled={!prev} title="Previous (K)">
            Previous
          </Button>
          <Button onClick={() => next && go(href.note(next, view))} disabled={!next} title="Next (J)">
            Next
          </Button>
        </span>
      </div>

      <article className="grid max-w-[1280px] grid-cols-[minmax(0,1fr)_340px] items-start gap-6 px-5 py-4 max-[1320px]:max-w-[880px] max-[1320px]:grid-cols-1 max-[760px]:px-4">
        <div className="min-w-0">
        <div className={cn("px-4 py-3.5 max-[760px]:px-4", own ? "note-surface" : "rounded-lg border border-line")}>
          <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
            <NoteKind kind={n.kind} className="text-[13px]" />
            <NoteState note={n} />
            <span className="text-[12px] text-mut">{[n.by ? `by ${n.by}` : "", n.created && !n.by.includes(n.created) ? n.created : ""].filter(Boolean).join(", ")}</span>
            <a href={href.thing(n.source === "doc" ? `doc:${n.file}` : `note:${n.slug}`)} className="ml-auto text-[12px] text-mut underline underline-offset-2 hover:text-tx">
              Connections
            </a>
          </div>
          <h1 className="mt-2 max-w-[34ch] text-[20px] leading-[1.25] text-tx max-[760px]:text-[18px]">{n.title}</h1>
          {n.body ? <Markdown text={n.body} className="mt-3.5" /> : <p className="mt-3 text-[13px] text-mut">No body.</p>}
        </div>

        {own && (
          <div className="mt-4 flex flex-wrap items-center gap-2">
            {n.kind === "question" ? (
              <DecideInline slug={n.slug} className="w-full max-w-[640px]" onDone={advance} />
            ) : (
              <>
                {primary && (
                  <Button tone="primary" onClick={primary.run} disabled={status.isPending}>
                    {primary.label} <kbd className="max-[1000px]:hidden">A</kbd>
                  </Button>
                )}
                {drop && (
                  <Button tone="danger" onClick={drop.run} disabled={status.isPending}>
                    {drop.label} <kbd className="max-[1000px]:hidden">X</kbd>
                  </Button>
                )}
                {n.status === "retired" && <Button onClick={() => status.mutate("proposed")}>Restore as proposed</Button>}
              </>
            )}
            <Button onClick={() => setMode("edit")}>Edit</Button>
            {n.status !== "retired" && <Button onClick={() => setMode("replace")}>Replace</Button>}
            <Mono className="min-w-0 truncate text-dim">{n.file}</Mono>
          </div>
        )}
        {n.supersedes && (
          <p className="mt-3 text-[12.5px] text-mut">
            Replaces{" "}
            <a className="text-tx underline underline-offset-2" href={href.note(n.supersedes, "all")}>
              {n.supersedes}
            </a>
            .
          </p>
        )}
        {(detail.data?.supersededBy.length ?? 0) > 0 && (
          <p className="mt-3 text-[12.5px] text-warn">
            Replaced by{" "}
            {detail.data!.supersededBy.map((x) => (
              <a key={x} className="text-tx underline underline-offset-2" href={href.note(x, "all")}>
                {x}
              </a>
            ))}
            .
          </p>
        )}
        {error && <p className="mt-2 text-[12.5px] text-bad">{error.message}</p>}
        {own && n.status === "accepted" && n.freshness === "changed" && <p className="mt-2 text-[12.5px] text-warn">The code this note is anchored to changed after it was accepted. "Still holds" re-pins it to the code as it is now.</p>}
        {own && n.freshness === "missing" && (
          <div className="mt-2 flex flex-wrap items-center gap-2 text-[12.5px] text-bad">
            An anchor points at code that no longer exists.
            <Button onClick={() => reanchor.mutate()} disabled={reanchor.isPending}>
              Find where it moved
            </Button>
            {reanchor.data && <span className="text-mut">{reanchor.data.moved.length ? reanchor.data.moved.map((m) => `${m.from} moved to ${m.to} (${m.how})`).join("; ") : reanchor.data.ambiguous.length ? `ambiguous: ${reanchor.data.ambiguous.join("; ")}; edit the anchor by hand` : "no symbol with the same body or name; edit the anchor or retire the note"}</span>}
          </div>
        )}

        <Block title="The code it is anchored to" className="mt-5">
          {n.anchorStates.length === 0 ? (
            <p className="text-[12.5px] text-mut">Not anchored. Agents only find it through sgx ask.</p>
          ) : (
            <ul className="flex flex-col gap-3">
              {n.anchorStates.map((a, i) => {
                const dir = a.anchor.path.endsWith("/") || a.anchor.path.includes("*");
                return (
                  <li key={i}>
                    <div className="flex flex-wrap items-baseline gap-x-2">
                      <a href={dir ? href.thing(`area:${a.anchor.path.replace(/\/+$/, "")}`) : a.anchor.qualname ? href.symbol(a.anchor.path, a.anchor.qualname) : href.file(a.anchor.path)} className="break-all font-mono text-[12px] text-tx hover:underline">
                        {a.anchor.path}
                        {a.anchor.qualname ? `#${a.anchor.qualname}` : ""}
                      </a>
                      {a.line && <span className="text-[12px] text-dim">line {a.line}</span>}
                      <span className={cn("ml-auto text-[12px]", a.state === "current" ? "text-mut" : a.state === "changed" ? "text-warn" : "text-bad")}>{a.state === "current" ? "unchanged since written" : a.state === "changed" ? "changed since written" : a.movedTo ? `moved to ${a.movedTo}` : "gone"}</span>
                    </div>
                    {a.state !== "missing" && !dir && a.anchor.qualname && (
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

        </div>
        <aside className="flex min-w-0 flex-col gap-5 [&>section]:mt-0 min-[1321px]:sticky min-[1321px]:top-[56px]">
          {own && (
          <Block title="What agents get">
            <p className="mb-2 max-w-[72ch] text-[12.5px] text-mut">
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

        {own && (
          <Block title="Commits since it was written">
            {(detail.data?.commitsSince.length ?? 0) === 0 ? (
              <p className="text-[12.5px] text-mut">No commit touched its files after {n.created || "it was written"}.</p>
            ) : (
              <ul>
                {detail.data!.commitsSince.map((c) => (
                  <li key={c.sha} className="flex items-baseline gap-2 border-b border-line2 py-1.5 text-[12.5px] last:border-b-0">
                    <a href={href.thing(`commit:${c.sha}`)} className="truncate text-tx hover:underline">
                      {c.subject}
                    </a>
                    <span className="ml-auto flex-none text-dim max-[560px]:hidden">
                      {c.author}, {ago(c.ts)}, +{c.insertions} −{c.deletions}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </Block>
        )}

        {detail.data?.brief.map((b) => (
          <Block key={b.path} title={<Mono>{b.path}</Mono>}>
            <p className="text-[12.5px] text-mut">
              {plural(b.callers.count, "caller")} outside the file in {plural(b.callers.files, "file")}. Tests that reach it: {b.tests.length ? b.tests.join(", ") : "none"}.{b.owners.length ? ` Owners: ${b.owners.map((o) => o.name).join(", ")}.` : ""}
              {b.sessions.length > 0 ? ` Last edited by ${b.sessions[0]!.agent} ${ago(b.sessions[0]!.ended)}.` : ""}
            </p>
          </Block>
        ))}
        </aside>
      </article>
    </div>
  );
}
