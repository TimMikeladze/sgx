import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { api, type AreaEdge } from "./api.ts";
import { AtlasGraph, LEGEND, LENSES, type Lens } from "./atlas.tsx";
import { NoteComposer } from "./notes.tsx";
import { SessionCard } from "./now.tsx";
import { cn, Empty, go, href, KindTag, Mono, Section, StatusText, Toggle, type Route } from "./ui.tsx";

export function AtlasPage({ route }: { route: Route }) {
  const q = useQuery({ queryKey: ["overview"], queryFn: api.overview });
  const [lens, setLens] = useState<Lens>("structure");
  const selected = route.params.get("area");
  if (q.isPending) return <p className="p-6 text-mut">Drawing the atlas…</p>;
  if (q.error) return <p className="p-6 text-bad">Could not load the atlas: {q.error.message}</p>;
  const atlas = q.data.atlas;
  return (
    <div className="grid h-full min-h-0 grid-cols-[minmax(0,1fr)_420px] max-[1000px]:grid-cols-1 max-[1000px]:grid-rows-[60vh_auto]">
      <div className="relative min-h-0 p-4 pr-2 max-[1000px]:pr-4">
        <div className="absolute left-7 top-7 z-10 flex items-center gap-2">
          <Toggle label="Atlas lens" value={lens} options={LENSES} onChange={setLens} />
        </div>
        <AtlasGraph atlas={atlas} lens={lens} selected={selected} onSelect={(k) => go(href.atlas(k ?? undefined))} wheelZoom className="h-full min-h-[420px]" />
        <p className="pointer-events-none absolute bottom-7 left-7 max-w-[70ch] rounded-md border border-line bg-panel/90 px-2.5 py-1.5 text-[12px] text-mut backdrop-blur max-[760px]:hidden">{LEGEND[lens]}</p>
      </div>
      <aside className="min-h-0 overflow-y-auto border-l border-line px-5 py-5 max-[1000px]:border-l-0 max-[1000px]:border-t">
        {selected ? <AreaInspector areaKey={selected} /> : <AreaIndex areas={atlas.areas} />}
      </aside>
    </div>
  );
}

function AreaIndex({ areas }: { areas: { key: string; purpose: string; files: number }[] }) {
  return (
    <div>
      <h2 className="text-[15px] font-semibold">Areas</h2>
      <p className="mt-1 text-[13px] text-mut">Select an area on the map or below to see what it does, how it is put together and what the team knows about it.</p>
      <ul className="mt-4 flex flex-col gap-1">
        {areas.map((a) => (
          <li key={a.key}>
            <a href={href.atlas(a.key)} className="block rounded-md px-2 py-1.5 hover:bg-hov">
              <Mono className="font-semibold text-tx">{a.key}</Mono>
              <span className="ml-2 text-[12px] text-dim">{a.files} files</span>
              <span className="block truncate text-[12.5px] text-mut">{a.purpose || "No description yet"}</span>
            </a>
          </li>
        ))}
      </ul>
    </div>
  );
}

function EdgeList({ edges, dir }: { edges: AreaEdge[]; dir: "in" | "out" }) {
  const [open, setOpen] = useState<string | null>(null);
  if (!edges.length) return <p className="text-[12.5px] text-mut">{dir === "out" ? "Imports nothing from other areas." : "No other area imports it."}</p>;
  return (
    <ul className="flex flex-col">
      {edges.slice(0, 10).map((e) => {
        const other = dir === "out" ? e.to : e.from;
        const k = `${e.from}>${e.to}`;
        return (
          <li key={k} className="border-b border-line2 last:border-b-0">
            <button type="button" onClick={() => setOpen(open === k ? null : k)} className="flex w-full items-baseline gap-2 py-1.5 text-left hover:text-tx">
              <Mono className="text-tx">{other}</Mono>
              <span className="ml-auto text-[12px] tabular-nums text-mut">{e.count} import{e.count === 1 ? "" : "s"}</span>
            </button>
            {open === k && (
              <p className="pb-2 text-[12px] text-mut">
                {dir === "out" ? "Uses" : "Takes"} <span className="font-mono text-tx">{e.names.slice(0, 8).join(", ") || "whole modules"}</span>.{" "}
                <a className="text-acc hover:underline" href={href.atlas(other)}>
                  Open {other}
                </a>
              </p>
            )}
          </li>
        );
      })}
    </ul>
  );
}

export function AreaInspector({ areaKey }: { areaKey: string }) {
  const q = useQuery({ queryKey: ["area", areaKey], queryFn: () => api.area(areaKey) });
  const [writing, setWriting] = useState(false);
  const [adding, setAdding] = useState(false);
  if (q.isPending) return <p className="text-mut">Loading {areaKey}…</p>;
  if (q.error) return <p className="text-bad">{q.error.message}</p>;
  const { area, incoming, outgoing, notes, sessions } = q.data;
  const purposeFrom = area.purposeFrom === "note" ? "From its concept note." : area.purposeFrom === "header" && area.tour[0] ? `From the header of ${area.tour[0].path}.` : "";
  return (
    <div className="flex flex-col gap-6">
      <div>
        <div className="flex items-center gap-2">
          <Mono className="text-[14px] font-semibold text-tx">{area.key}</Mono>
          <a href={href.graph(`area:${area.key}`)} className="ml-auto text-[12px] text-acc hover:underline">
            Open in graph
          </a>
          <a href={href.atlas()} className="text-[12px] text-mut hover:text-tx">
            All areas
          </a>
        </div>
        <p className={cn("mt-2 text-[15px] leading-[1.5]", area.purpose ? "text-tx" : "italic text-mut")}>{area.purpose || "No description yet."}</p>
        <div className="mt-2 flex flex-wrap items-center gap-3 text-[12px] text-mut">
          {purposeFrom && <span>{purposeFrom}</span>}
          {area.purposeFrom !== "note" && (
            <button type="button" className="text-acc hover:underline" onClick={() => setWriting(!writing)}>
              {area.purpose ? "Write a better description" : "Describe this area"}
            </button>
          )}
        </div>
        {writing && (
          <div className="mt-3">
            <NoteComposer initial={{ kind: "concept", title: `What ${area.key} is for`, anchors: `${area.key}/`, body: area.purpose }} onDone={() => setWriting(false)} />
          </div>
        )}
        <p className="mt-3 text-[12.5px] text-mut">
          {area.files} files, {area.lines.toLocaleString()} lines. {area.commits90} commits in 90 days
          {area.owners.length ? `, mostly by ${area.owners.map((o) => o.name).join(", ")}` : ""}.
        </p>
      </div>

      {area.tour.length > 0 && (
        <Section title="How it is put together">
          <ul className="flex flex-col gap-2.5">
            {area.tour.map((t) => (
              <li key={t.path}>
                <Mono className="text-tx">{t.path.slice(area.key.length + 1) || t.path}</Mono>
                <p className="text-[13px] leading-[1.45] text-mut">{t.summary}</p>
              </li>
            ))}
          </ul>
        </Section>
      )}

      {area.entry.length > 0 && (
        <Section title="Called from other areas">
          <ul className="flex flex-col gap-1">
            {area.entry.map((e) => (
              <li key={`${e.path}#${e.qualname}`} className="flex items-baseline gap-2">
                <Mono className="text-tx">{e.qualname}</Mono>
                <span className="truncate text-[12px] text-dim">
                  {e.path.split("/").pop()}:{e.line}
                </span>
                <span className="ml-auto flex-none text-[12px] tabular-nums text-mut">{e.callers} call sites</span>
              </li>
            ))}
          </ul>
        </Section>
      )}

      <Section
        title="What the team knows"
        aside={
          <button type="button" className="hover:text-tx" onClick={() => setAdding(!adding)}>
            {adding ? "Cancel" : "Add a note"}
          </button>
        }
      >
        {adding && (
          <div className="mb-3">
            <NoteComposer initial={{ kind: "gotcha", title: "", anchors: `${area.key}/`, body: "" }} onDone={() => setAdding(false)} />
          </div>
        )}
        {notes.length === 0 ? (
          <Empty title="No notes here yet">Decisions, rules and gotchas anchored in this area appear here and in agents' briefs.</Empty>
        ) : (
          <ul className="flex flex-col gap-2">
            {notes.map((n) => (
              <li key={n.slug}>
                <a href={href.notes(n.slug)} className="block rounded-md border border-line bg-panel px-3 py-2 hover:bg-hov">
                  <div className="flex items-center gap-2">
                    <KindTag kind={n.kind} />
                    <StatusText note={n} />
                  </div>
                  <p className="mt-1 text-[13px] font-medium text-tx">{n.title}</p>
                </a>
              </li>
            ))}
          </ul>
        )}
      </Section>

      <div className="grid grid-cols-2 gap-5 max-[480px]:grid-cols-1">
        <Section title="Uses">
          <EdgeList edges={outgoing} dir="out" />
        </Section>
        <Section title="Used by">
          <EdgeList edges={incoming} dir="in" />
        </Section>
      </div>

      <Section title="Agent work here">
        {sessions.length === 0 ? <p className="text-[12.5px] text-mut">No agent session edited this area recently.</p> : <ul className="flex flex-col gap-2">{sessions.slice(0, 5).map((s) => <SessionCard key={s.id} s={s} />)}</ul>}
      </Section>
    </div>
  );
}
