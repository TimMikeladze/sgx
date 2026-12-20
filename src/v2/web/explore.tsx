/** Explore (docs/v2/ui.md): the file tree, the project page, an area, a file or symbol with its source, and every other kind of thing. */
import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { ActivityTimeline } from "./activity-chart.tsx";
import { api, type AreaDetail, type AreaEdge, type Neighbourhood, type Overview, type Source, type TreeFile } from "./api.ts";
import { AskExamples, AskField } from "./ask.tsx";
import { CodeView } from "./code.tsx";
import { Connections, NodeRow } from "./connections.tsx";
import { FlowMap, type FlowNode } from "./flowmap.tsx";
import { kindCounts } from "./memory.tsx";
import { DecideInline, NoteComposer, SessionItem } from "./shared.tsx";
import { AgentText, agentName, ago, Block, Button, cn, CopyButton, Empty, Failed, go, href, InlineMd, KIND, KindDot, LiveDot, Loading, Markdown, Mono, plainText, plural, Rows, Toggle, type Route } from "./ui.tsx";

// -- the file tree

interface Dir {
  name: string;
  path: string;
  dirs: Map<string, Dir>;
  files: TreeFile[];
  notes: number;
  working: boolean;
}

function buildTree(files: TreeFile[]): Dir {
  const root: Dir = { name: "", path: "", dirs: new Map(), files: [], notes: 0, working: false };
  for (const f of files) {
    const segs = f.path.split("/");
    let d = root;
    d.notes += f.notes;
    d.working ||= f.working.length > 0;
    for (let i = 0; i < segs.length - 1; i++) {
      const name = segs[i]!;
      if (!d.dirs.has(name)) d.dirs.set(name, { name, path: segs.slice(0, i + 1).join("/"), dirs: new Map(), files: [], notes: 0, working: false });
      d = d.dirs.get(name)!;
      d.notes += f.notes;
      d.working ||= f.working.length > 0;
    }
    d.files.push(f);
  }
  return root;
}

/** Which folders are open survives leaving Explore and coming back. */
const openDirs = new Set<string>();

function Chevron({ open }: { open: boolean }) {
  return (
    <svg aria-hidden viewBox="0 0 8 8" className={cn("size-[8px] flex-none text-dim transition-transform", open && "rotate-90")}>
      <path d="M2 1l4 3-4 3z" fill="currentColor" />
    </svg>
  );
}

function Marks({ notes, working }: { notes: number; working: boolean }) {
  return (
    <span className="ml-auto flex flex-none items-center gap-1.5 pl-2">
      {notes > 0 && (
        <span className="text-[11px] font-semibold tabular-nums text-note" title={`${plural(notes, "note")} anchored here`}>
          {notes}
        </span>
      )}
      {working && (
        <span title="An agent working now has edited this">
          <LiveDot live />
        </span>
      )}
    </span>
  );
}

function TreeDir({ dir, depth, current, areas, bump }: { dir: Dir; depth: number; current: string; areas: Set<string>; bump: () => void }) {
  const open = openDirs.has(dir.path);
  const isArea = areas.has(dir.path);
  const selected = current === `area:${dir.path}`;
  const toggle = () => {
    if (open && !isArea) openDirs.delete(dir.path);
    else if (open && selected) openDirs.delete(dir.path);
    else openDirs.add(dir.path);
    bump();
    if (isArea && !selected) go(href.area(dir.path));
  };
  return (
    <li>
      <button type="button" onClick={toggle} aria-expanded={open} title={isArea ? `${dir.path}: an area` : dir.path} className={cn("flex h-[22px] w-full items-center gap-1.5 pr-2 text-left hover:bg-raise", selected && "bg-raise")} style={{ paddingLeft: 10 + depth * 13 }}>
        <Chevron open={open} />
        <span className={cn("truncate font-mono text-[12px] text-tx", isArea && "font-semibold")}>{dir.name}</span>
        <Marks notes={dir.notes} working={dir.working} />
      </button>
      {open && <TreeLevel dir={dir} depth={depth + 1} current={current} areas={areas} bump={bump} />}
    </li>
  );
}

function TreeLevel({ dir, depth, current, areas, bump }: { dir: Dir; depth: number; current: string; areas: Set<string>; bump: () => void }) {
  const dirs = [...dir.dirs.values()].sort((a, b) => a.name.localeCompare(b.name));
  return (
    <ul>
      {dirs.map((d) => (
        <TreeDir key={d.path} dir={d} depth={depth} current={current} areas={areas} bump={bump} />
      ))}
      {dir.files.map((f) => (
        <li key={f.path}>
          <a href={href.file(f.path)} aria-current={current === f.path ? "page" : undefined} className={cn("flex h-[22px] items-center pr-2 hover:bg-raise", current === f.path && "bg-raise")} style={{ paddingLeft: 10 + depth * 13 + 14 }}>
            <span className={cn("truncate font-mono text-[12px]", current === f.path ? "text-tx" : "text-mut")}>{f.path.slice(f.path.lastIndexOf("/") + 1)}</span>
            <Marks notes={f.notes} working={f.working.length > 0} />
          </a>
        </li>
      ))}
    </ul>
  );
}

function Tree({ current, project, areas, onNavigate }: { current: string; project: string; areas: Set<string>; onNavigate: () => void }) {
  const q = useQuery({ queryKey: ["tree"], queryFn: api.tree });
  const [, setTick] = useState(0);
  const [filter, setFilter] = useState("");
  const root = useMemo(() => buildTree(q.data ?? []), [q.data]);
  // The file being read, or the area being looked at, is always visible in the tree.
  const path = current.startsWith("area:") ? `${current.slice(5)}/x` : current;
  useEffect(() => {
    const segs = path.split("/");
    for (let i = 1; i < segs.length; i++) openDirs.add(segs.slice(0, i).join("/"));
    setTick((t) => t + 1);
  }, [path]);
  const text = filter.trim().toLowerCase();
  const hits = text ? (q.data ?? []).filter((f) => f.path.toLowerCase().includes(text)).slice(0, 200) : [];
  return (
    <div className="flex h-full min-h-0 flex-col" onClick={(e) => (e.target as HTMLElement).closest("a") && onNavigate()}>
      <div className="flex-none border-b border-line px-2.5 py-2.5">
        <input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Filter files" aria-label="Filter files" className="h-[28px] w-full rounded-md border border-line bg-pane px-2 text-[12.5px] outline-none placeholder:text-dim focus:border-mut" />
      </div>
      <nav aria-label="Files" className="scroll-thin min-h-0 flex-1 overflow-y-auto py-1.5">
        {q.isPending && <p className="px-3 py-2 text-[12.5px] text-mut">Reading the index…</p>}
        {text ? (
          <ul>
            {hits.length === 0 && <li className="px-3 py-2 text-[12.5px] text-mut">No indexed file has "{filter.trim()}" in its path.</li>}
            {hits.map((f) => (
              <li key={f.path}>
                <a href={href.file(f.path)} className={cn("flex items-center px-3 py-1 hover:bg-raise", current === f.path && "bg-raise")}>
                  <span className="min-w-0">
                    <span className="block truncate font-mono text-[12px] text-tx">{f.path.slice(f.path.lastIndexOf("/") + 1)}</span>
                    <span className="block truncate font-mono text-[11px] text-dim">{f.path.slice(0, Math.max(0, f.path.lastIndexOf("/")))}</span>
                  </span>
                  <Marks notes={f.notes} working={f.working.length > 0} />
                </a>
              </li>
            ))}
          </ul>
        ) : (
          <>
            <a href={href.home()} aria-current={current === "" ? "page" : undefined} className={cn("flex h-[22px] items-center px-2.5 font-mono text-[12px] font-semibold text-tx hover:bg-raise", current === "" && "bg-raise")}>
              {project || "project"}
            </a>
            <TreeLevel dir={root} depth={0} current={current} areas={areas} bump={() => setTick((t) => t + 1)} />
          </>
        )}
      </nav>
      {q.data && (
        <p className="flex-none border-t border-line px-3 py-2 text-[11.5px] text-dim">
          {plural(q.data.length, "file")}. Amber: notes. Green: an agent editing now.
        </p>
      )}
    </div>
  );
}

// -- layout shared by every thing

/** The middle and the right column. At narrow widths the right column drops under the middle and the page scrolls as one. */
function Columns({ header, children, side, fill }: { header: ReactNode; children: ReactNode; side?: ReactNode; fill?: boolean }) {
  return (
    <div className={cn("grid h-full min-h-0 max-[1180px]:block max-[1180px]:overflow-y-auto", side ? "grid-cols-[minmax(0,1fr)_296px]" : "grid-cols-1")}>
      <div className="flex min-h-0 min-w-0 flex-col bg-pane">
        {header}
        <div data-scroll className={cn("scroll-thin min-h-0 flex-1", fill ? "overflow-auto" : "overflow-y-auto max-[1180px]:overflow-visible")}>
          {children}
        </div>
      </div>
      {side && <aside className="scroll-thin min-h-0 min-w-0 overflow-y-auto border-l border-line py-4 max-[1180px]:overflow-visible max-[1180px]:border-l-0 max-[1180px]:border-t">{side}</aside>}
    </div>
  );
}

function Crumbs({ project, parts, onOpenTree }: { project: string; parts: { label: string; to?: string }[]; onOpenTree: () => void }) {
  return (
    <div className="flex items-center gap-1.5 text-[12px] text-mut">
      <button type="button" onClick={onOpenTree} className="mr-1 hidden h-[24px] rounded-md border border-line px-2 text-[12px] font-medium text-tx max-[900px]:inline-flex max-[900px]:items-center">
        Files
      </button>
      <a href={href.home()} className="font-mono hover:text-tx">
        {project || "project"}
      </a>
      {parts.map((p, i) => (
        <span key={i} className="flex min-w-0 items-center gap-1.5">
          <span aria-hidden className="text-dim">
            /
          </span>
          {p.to ? (
            <a href={p.to} className="truncate font-mono hover:text-tx">
              {p.label}
            </a>
          ) : (
            <span className="truncate font-mono text-tx">{p.label}</span>
          )}
        </span>
      ))}
    </div>
  );
}

type View = "main" | "connections";

function ViewTabs({ id, view, main }: { id: string; view: View; main: string }) {
  return (
    <Toggle
      label="View"
      value={view}
      onChange={(v) => go(href.thing(id, v === "connections" ? { view: "connections" } : undefined))}
      options={[
        { id: "main", label: main },
        { id: "connections", label: "Connections" },
      ]}
    />
  );
}

const BAND_ORDER = ["knowledge", "code", "work", "history"] as const;

/** The thing's neighbours as lists: the right column of every code page. */
function Neighbours({ hood, skip, onShowAll }: { hood: Neighbourhood; skip?: string[]; onShowAll: () => void }) {
  const groups = BAND_ORDER.flatMap((b) => hood.groups.filter((g) => g.band === b && !skip?.includes(g.key)));
  if (!groups.length) return <p className="px-4 text-[12.5px] text-mut">Nothing else in the index is connected to this.</p>;
  return (
    <>
      {groups.map((g) => (
        <section key={g.key}>
          <div className="flex items-baseline gap-2 px-4 pb-1">
            <h2 className="truncate text-[12.5px] font-semibold text-tx">{g.title}</h2>
            <span className="ml-auto flex-none text-[11.5px] tabular-nums text-mut">
              {g.total > g.ids.length ? (
                <button type="button" className="underline decoration-line underline-offset-2 hover:text-tx" onClick={onShowAll}>
                  {g.ids.length} of {g.total}, show all
                </button>
              ) : (
                g.total
              )}
              {g.inferred ? ", inferred" : ""}
            </span>
          </div>
          <div className="px-1">
            {g.ids.map((nid) => (
              <NodeRow key={nid} id={nid} hood={hood} group={g} dense />
            ))}
          </div>
        </section>
      ))}
    </>
  );
}

function WriteNote({ anchor, kind = "gotcha", title = "" }: { anchor: string; kind?: "gotcha" | "concept"; title?: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="px-4">
      {open ? <NoteComposer initial={{ kind, title, anchors: anchor, body: "" }} onDone={() => setOpen(false)} /> : <Button onClick={() => setOpen(true)}>Write a note about this</Button>}
    </div>
  );
}

function useHood(id: string) {
  // "Show all" lifts the per-group caps for the thing in focus; moving to another starts capped again.
  const [allFor, setAllFor] = useState<string | null>(null);
  const all = allFor === id;
  const q = useQuery({ queryKey: ["graph", id, all], queryFn: () => api.graph(id, all), placeholderData: (prev) => prev });
  return { q, showAll: () => setAllFor(id) };
}

// -- the project

type Lens = "structure" | "activity" | "knowledge";
const LENSES: { id: Lens; label: string }[] = [
  { id: "structure", label: "Structure" },
  { id: "activity", label: "Activity" },
  { id: "knowledge", label: "Knowledge" },
];
const LEGEND: Record<Lens, string> = {
  structure:
    "Each box is an area of the code, and an arrow points to an area it imports. Entry points are on the left. Further right, or lower in a column, are the foundations the rest imports. The amber count is the notes anchored there. At rest a box shows the arrows no longer chain already implies and leaves out imports made by tests; hover a box for all of its imports, counted. A green dot means an agent working now has edited files there. Select an area to open it.",
  activity: "Shading is commits in the last 90 days. A green dot means an agent working now has edited files there.",
  knowledge: "Each box counts the notes anchored in it: decisions, rules, gotchas, concepts and open questions. An orange outline means a note's code changed since it was written.",
};

function areaNodes(o: Overview, lens: Lens): FlowNode[] {
  const max = Math.max(1, ...o.atlas.areas.map((a) => a.commits90));
  return o.atlas.areas.map((a) => {
    const live = a.working.length ? `${a.working.map(agentName).join(", ")} working here now` : undefined;
    const base = { id: a.key, title: a.key, desc: plainText(a.purpose), ...(live ? { live } : {}) };
    if (lens === "activity") return { ...base, heat: a.commits90 / max, foot: `${plural(a.commits90, "commit")} in 90 days${a.sessions14 ? `, ${plural(a.sessions14, "agent session")} in 14` : ""}`, short: plural(a.commits90, "commit") };
    if (lens === "knowledge") {
      const n = Object.values(a.notes).reduce((s, v) => s + (v ?? 0), 0);
      return { ...base, tone: a.notesChanged > 0 ? ("stale" as const) : ("plain" as const), foot: n ? Object.entries(a.notes).map(([k, v]) => plural(v ?? 0, k)).join(", ") : "no notes yet", short: n ? plural(n, "note") : "" };
    }
    const n = Object.values(a.notes).reduce((s, v) => s + (v ?? 0), 0);
    return { ...base, foot: plural(a.files, "file"), short: plural(a.files, "file"), ...(n ? { mark: plural(n, "note") } : {}) };
  });
}

/** Short enough for a pill; the full reason is the row's tooltip. */
const NEED_LABEL: Record<Overview["needs"][number]["kind"], string> = {
  overlap: "Overlap",
  question: "Question",
  stale: "Stale",
  unverified: "Untested",
  proposed: "Proposed",
};

function NeedsYou({ needs }: { needs: Overview["needs"] }) {
  const shown = needs.slice(0, 8);
  const notes = needs.filter((n) => n.link.note).length;
  return (
    <Block
      title={needs.length ? `Needs you (${needs.length})` : "Needs you"}
      aside={
        notes > 0 && (
          <a href={href.note(undefined, "review")} className="font-medium text-tx underline decoration-line underline-offset-[3px] hover:decoration-tx">
            Review {notes === 1 ? "it" : `all ${notes}`}
          </a>
        )
      }
    >
      {needs.length === 0 ? (
        <Empty title="Nothing waits on you">Questions agents ask, proposed notes and changes that ended untested show up here.</Empty>
      ) : (
        <Rows>
          {shown.map((n, i) => (
            <li key={i}>
              <a href={n.link.note ? href.note(n.link.note, "review") : n.link.session ? href.session(n.link.session) : href.review()} title={`${n.title}: ${n.detail}`} className="flex h-[32px] items-center gap-2 px-3 hover:bg-raise">
                <span className={cn("inline-flex h-[18px] w-[66px] flex-none items-center justify-center rounded-full text-[11px] font-medium", n.kind === "question" || n.kind === "overlap" ? "bg-[color-mix(in_srgb,var(--bad)_12%,var(--pane))] text-bad" : n.kind === "stale" || n.kind === "unverified" ? "bg-[color-mix(in_srgb,var(--warn)_12%,var(--pane))] text-warn" : "bg-notebg text-note")}>{NEED_LABEL[n.kind]}</span>
                <span className="min-w-0 flex-1 truncate text-[13px] text-tx">{n.title}</span>
              </a>
              {n.kind === "question" && n.link.note && <DecideInline slug={n.link.note} className="px-3 pb-2" />}
            </li>
          ))}
        </Rows>
      )}
      {needs.length > shown.length && <p className="mt-1.5 text-[12px] text-mut">And {needs.length - shown.length} more in Memory.</p>}
    </Block>
  );
}

/**
 * Where the memory stands, as three sentences: what is written down, whether it reached agents, and
 * which busy areas have nothing written. Each is a way into the section that holds the detail.
 */
function MemoryStrip({ o }: { o: Overview }) {
  const m = o.memory;
  const wiring = useQuery({ queryKey: ["wiring"], queryFn: api.wiring, staleTime: 60_000 });
  const wired = (wiring.data ?? []).filter((h) => h.wired).map((h) => h.host);
  const unwired = (wiring.data ?? []).filter((h) => !h.wired).map((h) => h.host);
  const list = (xs: string[]): string => (xs.length < 2 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`);
  const cell = "flex min-w-0 flex-col px-3.5 py-2.5";
  const title = "text-[13.5px] font-semibold leading-[1.3] text-tx";
  const more = "mt-auto pt-1.5 text-[12px] font-medium text-tx underline decoration-line underline-offset-[3px] hover:decoration-tx";
  return (
    <section aria-label="The state of the project's memory" className="grid grid-cols-3 divide-x divide-line overflow-hidden rounded-lg border border-line max-[1000px]:grid-cols-1 max-[1000px]:divide-x-0 max-[1000px]:divide-y">
      <div className={cell}>
        <h2 className={title}>{m.notes ? `${plural(m.notes, "note")} written down` : "Nothing written down yet"}</h2>
        <p className="mt-0.5 text-[12px] leading-[1.45] text-mut">
          {m.notes ? (
            <>
              <span className="font-medium text-note">{kindCounts(m.byKind)}</span>, about {m.areasWithNotes} of {plural(m.areas, "area")}. {m.proposed ? `${m.accepted} accepted, ${m.proposed} proposed by agents.` : "All accepted."}
            </>
          ) : (
            "A note is a decision, rule, gotcha or concept the code does not say, kept as Markdown in .sgx/notes."
          )}
        </p>
        <a href={href.note(undefined, "all")} className={more}>
          {m.notes ? "Read them" : "Write the first note"}
        </a>
      </div>
      <div className={cell}>
        <h2 className={title}>{m.shown.sessions ? `${plural(m.shown.notes, "note")} reached ${plural(m.shown.sessions, "agent session")}` : "No note reached an agent lately"}</h2>
        <p className="mt-0.5 text-[12px] leading-[1.45] text-mut">
          In the last two days, through the hooks. {wiring.data ? (wired.length ? `${list(wired)} ${wired.length === 1 ? "is" : "are"} wired${unwired.length ? `; ${list(unwired)} ${unwired.length === 1 ? "is" : "are"} not` : ""}.` : "No agent host is wired yet: run sgx init.") : ""}
        </p>
        <a href={href.session()} className={more}>
          See what agents get
        </a>
      </div>
      <div className={cell}>
        <h2 className={title}>{o.gaps.length ? `${plural(o.gaps.length, "busy area")} with nothing written` : "Every busy area has a note"}</h2>
        <p className="mt-0.5 text-[12px] leading-[1.45] text-mut">
          {o.gaps.length ? (
            <>
              No decision, rule or gotcha is anchored in{" "}
              {o.gaps.slice(0, 4).map((g, i) => (
                <span key={g.key}>
                  {i > 0 && ", "}
                  <a href={href.area(g.key)} className="font-mono text-[12px] text-tx hover:underline" title={`${plural(g.commits90, "commit")} in 90 days${g.sessions14 ? `, ${plural(g.sessions14, "agent session")} in 14` : ""}`}>
                    {g.key}
                  </a>
                </span>
              ))}
              {o.gaps.length > 4 ? ` and ${o.gaps.length - 4} more` : ""}.
            </>
          ) : (
            "Areas with commits or agent sessions lately all have a decision, rule or gotcha anchored in them."
          )}
        </p>
        <a href={href.note(undefined, "all")} className={more}>
          See every area
        </a>
      </div>
    </section>
  );
}

function ThisWeek({ o }: { o: Overview }) {
  const d = o.digest;
  const sessions = d.sessions.reduce((s, x) => s + x.count, 0);
  return (
    <Block title="This week" aside={<CopyButton label="Copy as Markdown" get={() => api.digestMarkdown(7)} className="h-[22px] border-0 bg-transparent px-0 font-normal text-mut hover:bg-transparent hover:text-tx" />}>
      <div className="text-[12.5px] leading-[1.6] text-mut">
        <p>
          <span className="text-tx">{plural(sessions, "agent session")}</span>
          {d.sessions.length ? ` (${d.sessions.map((x) => `${agentName(x.agent)} ${x.count}`).join(", ")})` : ""}, <span className="text-tx">{plural(d.commits.total, "commit")}</span>
          {d.commits.total ? `, ${d.commits.agent} co-authored by an agent` : ""}.
        </p>
        <p>
          <span className="text-tx">{plural(d.notesAdded.length, "note")} added</span>, {plural(d.questions.length, "open question")}, {plural(d.stale.length, "accepted note")} to re-check.
        </p>
        {d.areas.length > 0 && (
          <p>
            Busiest:{" "}
            {d.areas.slice(0, 3).map((a, i) => (
              <span key={a.key}>
                {i > 0 && ", "}
                <a href={href.area(a.key)} className="font-mono text-[12px] text-tx hover:underline">
                  {a.key}
                </a>
              </span>
            ))}
            .
          </p>
        )}
      </div>
    </Block>
  );
}

/** Teammates' agent sessions from the relay: what they are on now, so two agents don't edit the same code. */
function Teammates({ o }: { o: Overview }) {
  const relay = o.relay!;
  const working = o.team.filter((s) => s.state === "working");
  const ended = o.team.filter((s) => s.state !== "working").sort((a, b) => b.ended - a.ended).slice(0, 4);
  return (
    <Block title="Teammates' agents" aside={<span title={relay.url}>{relay.error ? <span className="text-bad">relay unreachable</span> : relay.fetched ? `synced ${ago(relay.fetched)}` : "not synced yet"}</span>}>
      {relay.error && <p className="mb-2 text-[12px] text-bad">{relay.error}</p>}
      {working.length + ended.length === 0 ? (
        <Empty title="No teammate sessions in the last day">Clones that ran `sgx relay join {relay.url}` show up here while their agents work.</Empty>
      ) : (
        <Rows>
          {[...working, ...ended].map((s) => (
            <li key={`${s.client}:${s.id}`} className="px-3 py-2">
              <div className="flex items-baseline gap-2 text-[12px]">
                <LiveDot live={s.state === "working"} />
                <span className="font-medium text-tx">{s.person}</span>
                <span className="text-mut">{agentName(s.agent)}</span>
                {s.branch && <Mono className="text-dim">{s.branch}</Mono>}
                <span className="ml-auto text-dim">{s.state === "working" ? "working now" : ago(s.ended)}</span>
              </div>
              <p className="mt-0.5 truncate text-[12.5px] text-tx">{s.intent || "No prompt recorded"}</p>
              {s.files.length > 0 && (
                <p className="mt-0.5 truncate font-mono text-[11.5px] text-mut">
                  {s.files.slice(0, 3).join(", ")}
                  {s.files.length > 3 ? ` and ${s.files.length - 3} more` : ""}
                </p>
              )}
            </li>
          ))}
        </Rows>
      )}
    </Block>
  );
}

function Project({ o, onOpenTree }: { o: Overview; onOpenTree: () => void }) {
  const [lens, setLens] = useState<Lens>("structure");
  const [full, setFull] = useState(false);
  const working = o.sessions.filter((s) => s.state === "working");
  const recent = o.sessions.filter((s) => s.state !== "working").slice(0, 5);
  const summary = o.atlas.project.summary;
  const nodes = useMemo(() => areaNodes(o, lens), [o, lens]);
  return (
    <Columns
      header={null}
      side={
        <div className="flex flex-col gap-4 px-4">
          <NeedsYou needs={o.needs} />
          <Block title={working.length ? `Agents (${working.length} working now)` : "Agents"} aside={<a href={href.session()} className="hover:text-tx">All sessions</a>}>
            {working.length + recent.length === 0 ? (
              <Empty title="No agent sessions found">sgx reads the transcripts Claude Code and Codex write for this repository. Run an agent here and it shows up within a few seconds.</Empty>
            ) : (
              <Rows>
                {[...working, ...recent].map((s) => (
                  <li key={s.id}>
                    <SessionItem s={s} />
                  </li>
                ))}
              </Rows>
            )}
          </Block>
          {o.relay && <Teammates o={o} />}
          <ThisWeek o={o} />
        </div>
      }
    >
      <div className="flex flex-col gap-4 px-5 py-4 max-[760px]:px-4">
        <header>
          <Crumbs project={o.atlas.project.name} parts={[]} onOpenTree={onOpenTree} />
          <p className={cn("mt-2.5 max-w-[86ch] text-[14px] leading-[1.5] text-tx", !full && "line-clamp-3")}>{summary ? <InlineMd text={summary} /> : "This repository has no README summary yet."}</p>
          {summary.length > 300 && (
            <button type="button" onClick={() => setFull(!full)} aria-expanded={full} className="mt-1 text-[12.5px] text-mut underline decoration-line underline-offset-[3px] hover:text-tx">
              {full ? "Show less" : "Read the whole summary"}
            </button>
          )}
          <div className="mt-4 max-w-[760px]">
            <AskField large />
            <AskExamples className="mt-2.5" />
          </div>
        </header>
        <MemoryStrip o={o} />
        <Block title="How it is built" aside={<Toggle label="Map lens" value={lens} options={LENSES} onChange={setLens} />}>
          <FlowMap nodes={nodes} edges={o.atlas.edges} unit="area" countHidden={lens === "structure"} onSelect={(k) => k && go(href.area(k))} label={`Map of ${o.atlas.project.name}: ${o.atlas.areas.length} areas and the imports between them`} className="h-[480px] max-[760px]:h-[420px]" />
          <p className="mt-2 max-w-[92ch] text-[12.5px] text-mut">{LEGEND[lens]}</p>
        </Block>
        {o.activity.length > 0 && (
          <Block title="Who worked on it, last 30 days">
            <div className="rounded-md border border-line px-2 pt-2">
              <ActivityTimeline items={o.activity} onSelect={(id) => go(href.to(id))} />
            </div>
            <p className="mt-2 max-w-[92ch] text-[12.5px] text-mut">Bars are agent sessions from their first to last event, at least three hours wide so a short one stays visible. Dots are commits, coloured by whether an agent co-authored them. Select one to open it.</p>
          </Block>
        )}
      </div>
    </Columns>
  );
}

// -- an area

function EdgeList({ edges, dir }: { edges: AreaEdge[]; dir: "in" | "out" }) {
  const [open, setOpen] = useState<string | null>(null);
  if (!edges.length) return <p className="text-[12.5px] text-mut">{dir === "out" ? "Imports nothing from other areas." : "No other area imports it."}</p>;
  return (
    <ul>
      {edges.slice(0, 12).map((e) => {
        const other = dir === "out" ? e.to : e.from;
        const k = `${e.from}>${e.to}`;
        return (
          <li key={k} className="border-b border-line2 last:border-b-0">
            <button type="button" onClick={() => setOpen(open === k ? null : k)} aria-expanded={open === k} className="flex w-full items-baseline gap-2 py-1.5 text-left">
              <Mono className="text-tx">{other}</Mono>
              <span className="ml-auto text-[12px] tabular-nums text-mut">{plural(e.count, "import")}</span>
            </button>
            {open === k && (
              <p className="pb-2 text-[12px] text-mut">
                {dir === "out" ? "Uses" : "Takes"} <span className="font-mono text-tx">{e.names.slice(0, 8).join(", ") || "whole modules"}</span>.{" "}
                <a className="text-tx underline underline-offset-2" href={href.area(other)}>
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

const MAP_FILES = 24;

function AreaMain({ d }: { d: AreaDetail }) {
  const { area } = d;
  const [writing, setWriting] = useState(false);
  const code = d.files.filter((f) => !f.test);
  const mapped = code.slice(0, MAP_FILES);
  const rel = (p: string): string => (area.key !== "(root)" && p.startsWith(`${area.key}/`) ? p.slice(area.key.length + 1) : p);
  const nodes: FlowNode[] = mapped.map((f) => ({ id: f.path, title: rel(f.path), desc: plainText(f.summary), foot: plural(f.lines, "line"), short: plural(f.lines, "line"), ...(f.notes ? { mark: plural(f.notes, "note") } : {}) }));
  const purposeFrom = area.purposeFrom === "note" ? "From its concept note." : area.purposeFrom === "header" && area.tour[0] ? `From the header comment of ${area.tour[0].path}.` : "";
  return (
    <div className="flex flex-col gap-5 px-5 py-4 max-[760px]:px-4">
      <div>
        <p className={cn("max-w-[68ch] text-[14px] leading-[1.45]", area.purpose ? "text-tx" : "italic text-mut")}>{area.purpose ? <InlineMd text={area.purpose} /> : "No description yet."}</p>
        <p className="mt-2 text-[12.5px] text-mut">
          {purposeFrom}{" "}
          {area.purposeFrom !== "note" && (
            <button type="button" className="text-tx underline underline-offset-2" onClick={() => setWriting(!writing)}>
              {area.purpose ? "Write a better description" : "Describe this area"}
            </button>
          )}
        </p>
        {writing && (
          <div className="mt-3 max-w-[640px]">
            <NoteComposer initial={{ kind: "concept", title: `What ${area.key} is for`, anchors: `${area.key}/`, body: area.purpose }} onDone={() => setWriting(false)} />
          </div>
        )}
        <p className="mt-2 text-[12.5px] text-mut">
          {plural(area.files, "file")}, {plural(area.lines, "line")}. {plural(area.commits90, "commit")} in 90 days
          {area.owners.length ? `, mostly by ${area.owners.map((o) => o.name).join(", ")}` : ""}.
        </p>
      </div>

      {mapped.length > 0 && (
        <Block title="How it is put together">
          <FlowMap nodes={nodes} edges={d.edges} unit="file" countHidden onSelect={(p) => p && go(href.file(p))} label={`Files of ${area.key} and the imports among them`} className={mapped.length <= 6 ? "h-[340px]" : mapped.length <= 14 ? "h-[480px] max-[760px]:h-[400px]" : "h-[540px] max-[760px]:h-[420px]"} />
          <p className="mt-2 max-w-[92ch] text-[12.5px] text-mut">
            Each box is a file with the first sentence of its header comment, and an arrow points to a file it imports. Entry points are on the left; files further right are the foundations the rest of the area imports. Select a file to read it.
            {code.length > mapped.length ? ` The map draws the ${MAP_FILES} most imported of ${code.length} files; all of them are listed below.` : ""}
          </p>
        </Block>
      )}

      <Block title="Files">
        <div className="overflow-x-auto rounded-md border border-line">
          <table className="w-full min-w-[560px] text-left text-[12.5px]">
            <thead className="border-b border-line text-mut">
              <tr>
                <th className="px-3 py-1.5 font-medium">File</th>
                <th className="px-3 py-1.5 font-medium">What it is</th>
                <th className="px-3 py-1.5 text-right font-medium">Lines</th>
                <th className="px-3 py-1.5 text-right font-medium">Imported by</th>
              </tr>
            </thead>
            <tbody>
              {d.files.map((f) => (
                <tr key={f.path} className="border-b border-line2 last:border-b-0 hover:bg-raise">
                  <td className="whitespace-nowrap px-3 py-1.5 align-top">
                    <a href={href.file(f.path)} className="font-mono text-[12px] text-tx hover:underline">
                      {rel(f.path)}
                    </a>
                    {f.test && <span className="ml-2 text-[11.5px] text-dim">test</span>}
                    {f.notes > 0 && <span className="ml-2 text-[11.5px] font-semibold text-note">{plural(f.notes, "note")}</span>}
                  </td>
                  <td className="px-3 py-1.5 align-top text-[13px] leading-[1.4] text-mut">{f.summary && <InlineMd text={f.summary} />}</td>
                  <td className="px-3 py-1.5 text-right align-top tabular-nums text-mut">{f.lines.toLocaleString()}</td>
                  <td className="px-3 py-1.5 text-right align-top tabular-nums text-mut">{f.importers || ""}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Block>

      {area.entry.length > 0 && (
        <Block title="Called from other areas">
          <ul className="max-w-[720px]">
            {area.entry.map((e) => (
              <li key={`${e.path}#${e.qualname}`} className="flex items-baseline gap-2 border-b border-line2 py-1 last:border-b-0">
                <a href={href.symbol(e.path, e.qualname)} className="font-mono text-[12px] text-tx hover:underline">
                  {e.qualname}
                </a>
                <span className="truncate font-mono text-[11.5px] text-dim">
                  {e.path.split("/").pop()}:{e.line}
                </span>
                <span className="ml-auto flex-none text-[12px] tabular-nums text-mut">{plural(e.callers, "call site")}</span>
              </li>
            ))}
          </ul>
        </Block>
      )}

      <div className="grid max-w-[720px] grid-cols-2 gap-6 max-[560px]:grid-cols-1">
        <Block title="Uses">
          <EdgeList edges={d.outgoing} dir="out" />
        </Block>
        <Block title="Used by">
          <EdgeList edges={d.incoming} dir="in" />
        </Block>
      </div>
    </div>
  );
}

function AreaThing({ id, view, project, onOpenTree }: { id: string; view: View; project: string; onOpenTree: () => void }) {
  const key = id.slice(5);
  const area = useQuery({ queryKey: ["area", key], queryFn: () => api.area(key) });
  const { q: hood, showAll } = useHood(id);
  const header = (
    <div className="flex flex-none flex-wrap items-center gap-3 border-b border-line px-5 py-2 max-[760px]:px-4">
      <Crumbs project={project} parts={[{ label: key }]} onOpenTree={onOpenTree} />
      <div className="ml-auto">
        <ViewTabs id={id} view={view} main="Overview" />
      </div>
    </div>
  );
  if (area.error) return <Columns header={header}><Failed>{area.error.message}</Failed></Columns>;
  if (view === "connections")
    return (
      <Columns header={header}>
        <div className="px-5 py-4 max-[760px]:px-4">{hood.data ? <Connections hood={hood.data} onShowAll={showAll} /> : <Loading>Collecting what is connected to {key}…</Loading>}</div>
      </Columns>
    );
  return (
    <Columns
      header={header}
      side={
        <div className="flex flex-col gap-5">
          <WriteNote anchor={`${key}/`} />
          {hood.data ? <Neighbours hood={hood.data} skip={["files", "uses", "used-by"]} onShowAll={showAll} /> : <p className="px-4 text-[12.5px] text-mut">Collecting what is connected…</p>}
        </div>
      }
    >
      {area.data ? <AreaMain d={area.data} /> : <Loading>Reading {key}…</Loading>}
    </Columns>
  );
}

// -- a file or a symbol

const SYMBOL_ABBR: Record<string, string> = { function: "fn", method: "fn", class: "class", interface: "iface", type: "type", const: "const", variable: "var", enum: "enum", struct: "struct", trait: "trait", module: "mod" };

function Outline({ source, selected }: { source: Source; selected?: string }) {
  if (!source.symbols.length) return null;
  return (
    <section>
      <div className="flex items-baseline gap-2 px-4 pb-1">
        <h2 className="text-[12.5px] font-semibold text-tx">Outline</h2>
        <span className="ml-auto text-[11.5px] text-mut">callers</span>
      </div>
      <ul className="px-1">
        {source.symbols.map((s) => (
          <li key={`${s.qualname}:${s.line}`}>
            <a href={href.symbol(source.path, s.qualname)} aria-current={selected === s.qualname ? "true" : undefined} className={cn("flex items-baseline gap-2 py-[3px] pr-3 hover:bg-raise", selected === s.qualname && "bg-raise")} style={{ paddingLeft: 12 + s.depth * 12 }}>
              <span className="w-[34px] flex-none text-[11px] text-dim">{SYMBOL_ABBR[s.kind] ?? s.kind.slice(0, 5)}</span>
              <span className={cn("truncate font-mono text-[12px]", s.exported ? "text-tx" : "text-mut")}>{s.name}</span>
              <span className="ml-auto flex-none text-[11.5px] tabular-nums text-dim">{s.callers || ""}</span>
            </a>
          </li>
        ))}
      </ul>
    </section>
  );
}

function CodeThing({ id, view, line, project, onOpenTree }: { id: string; view: View; line?: number; project: string; onOpenTree: () => void }) {
  const isSymbol = id.startsWith("sym:");
  const rest = id.slice(id.indexOf(":") + 1);
  const hash = isSymbol ? rest.indexOf("#") : -1;
  const path = hash < 0 ? rest : rest.slice(0, hash);
  const qualname = hash < 0 ? undefined : rest.slice(hash + 1);
  const source = useQuery({ queryKey: ["source", path], queryFn: () => api.source(path), retry: false });
  const { q: hood, showAll } = useHood(id);
  const src = source.data;
  const sym = qualname && src ? src.symbols.find((s) => s.qualname === qualname) : undefined;
  const area = src?.area ?? "";
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dir = path.slice(0, Math.max(0, path.lastIndexOf("/")));
  const inArea = area && area !== "(root)" && dir.startsWith(area) ? dir.slice(area.length + 1) : area ? "" : dir;
  const d = (hood.data?.detail ?? {}) as Record<string, any>;
  const header = (
    <div className="flex-none border-b border-line px-5 py-2 max-[760px]:px-4">
      <div className="flex flex-wrap items-center gap-3">
        <Crumbs
          project={project}
          parts={[...(area ? [{ label: area, to: href.area(area) }] : []), ...(inArea ? [{ label: inArea }] : []), { label: name, ...(qualname ? { to: href.file(path) } : {}) }, ...(qualname ? [{ label: qualname }] : [])]}
          onOpenTree={onOpenTree}
        />
        <div className="ml-auto">
          <ViewTabs id={id} view={view} main="Code" />
        </div>
      </div>
      {src?.summary && (
        <p className="mt-1.5 max-w-[86ch] text-[13px] leading-[1.4] text-tx">
          <InlineMd text={src.summary} />
        </p>
      )}
      {src && (
        <p className="mt-1 text-[12px] text-mut">
          {src.lang || "text"}, {plural(src.lines, "line")}, {plural(src.symbols.filter((s) => !s.depth).length, "top-level symbol")}
          {src.notes.length ? <span className="font-semibold text-note">, {plural(src.notes.length, "note")}</span> : ""}
          {!isSymbol && d.tests !== undefined ? `, ${d.tests ? plural(d.tests, "test file") + (d.tests === 1 ? " reaches" : " reach") + " it" : "no test file reaches it"}` : ""}
        </p>
      )}
    </div>
  );
  if (view === "connections" || source.error)
    return (
      <Columns header={header}>
        <div className="px-5 py-4 max-[760px]:px-4">
          {source.error && view !== "connections" && <p className="mb-5 text-[12.5px] text-mut">{path} is not in the index, so there is no source to show. What sgx knows about it:</p>}
          {hood.data ? <Connections hood={hood.data} onShowAll={showAll} /> : hood.error ? <Empty title={`Nothing in the index matches ${id}`}>The file may have been deleted or renamed. Search for it with ⌘K.</Empty> : <Loading>Collecting what is connected…</Loading>}
        </div>
      </Columns>
    );
  return (
    <Columns
      fill
      header={header}
      side={
        <div className="flex flex-col gap-5">
          {sym && (
            <section className="px-4">
              <p className="text-[12px] text-mut">
                {sym.kind}
                {sym.exported ? ", exported" : ""}, lines {sym.line} to {sym.end}
              </p>
              {sym.signature && <pre className="scroll-thin mt-1.5 overflow-x-auto rounded-md border border-line bg-pane px-2.5 py-2 font-mono text-[12px] leading-[1.5] text-tx">{sym.signature}</pre>}
              {sym.doc && <Markdown text={sym.doc} className="small mt-2" />}
              {d.commitsFrom === "file" && <p className="mt-2 text-[12px] text-dim">No commit was mapped to this symbol's lines; the commits below are its file's.</p>}
            </section>
          )}
          <WriteNote anchor={qualname ? `${path}#${qualname}` : path} />
          {hood.data && isSymbol && <Neighbours hood={hood.data} onShowAll={showAll} />}
          {src && <Outline source={src} selected={qualname} />}
          {hood.data && !isSymbol && <Neighbours hood={hood.data} skip={["symbols", "area"]} onShowAll={showAll} />}
          {src && (
            <section className="px-4">
              <h2 className="pb-1 text-[12.5px] font-semibold text-tx">What an agent gets on opening this file</h2>
              <AgentText text={src.brief} empty="Nothing. No note is anchored to this file, so opening it adds no text to an agent's context." />
            </section>
          )}
        </div>
      }
    >
      {src ? <CodeView source={src} selected={qualname} line={line} /> : <Loading>Reading {path}…</Loading>}
    </Columns>
  );
}

// -- everything else: commits, people, pull requests, reviews, documents

function Detail({ hood }: { hood: Neighbourhood }) {
  const f = hood.focus;
  const d = hood.detail as Record<string, any>;
  switch (f.kind) {
    case "commit":
      return (
        <>
          <p className="text-[12.5px] text-mut">
            <Mono>{String(d.sha).slice(0, 12)}</Mono> by {d.author}, {ago(d.ts)}
            {d.coAuthors?.length ? `, with ${d.coAuthors.map((c: any) => c.name).join(", ")}` : ""}
          </p>
          {/* Commit bodies are wrapped at 72 columns; Markdown joins the lines back into paragraphs. */}
          {d.body && <Markdown text={String(d.body).replace(/\n*Co-Authored-By:[^\n]*/gi, "").trim()} className="mt-3" />}
          <Block title="Files it changed" className="mt-5 max-w-[720px]">
            <ul>
              {(d.files as any[]).slice(0, 40).map((x) => (
                <li key={x.path} className="flex items-baseline gap-2 border-b border-line2 py-1 last:border-b-0">
                  <a href={href.file(x.path)} className="truncate font-mono text-[12px] text-tx hover:underline">
                    {x.path}
                  </a>
                  <span className="ml-auto flex-none text-[11.5px] tabular-nums text-dim">
                    +{x.insertions} −{x.deletions}
                  </span>
                </li>
              ))}
            </ul>
          </Block>
        </>
      );
    case "note":
      return (
        <>
          <p className="text-[12.5px] text-mut">
            {d.kind}, {d.status}
            {d.freshness !== "current" ? `, code ${d.freshness === "changed" ? "changed since written" : "gone"}` : ""}
            {d.by ? `, by ${d.by}` : ""}
          </p>
          <Markdown text={d.body || "No body."} className="mt-3" />
        </>
      );
    case "session":
      return (
        <>
          <p className="text-[12.5px] text-mut">
            {agentName(d.agent)}
            {d.branch ? ` on ${d.branch}` : ""}, {d.state === "working" ? "working now" : `ended ${ago(d.ended)}`}, {plural(d.prompts, "prompt")}, tests {d.tests.passed} of {d.tests.run} passed
          </p>
          <p className="mt-3 max-w-[72ch] text-[14px] leading-[1.5] text-tx">{d.intent}</p>
        </>
      );
    case "review":
      return (
        <>
          <p className="text-[12.5px] text-mut">
            {d.verdict} by {d.by}, base {d.base}, head {String(d.head).slice(0, 7)}. Tests {d.checks.passed} passed, {d.checks.failed} failed, {d.checks.notRun} not run.
          </p>
          {d.comment && <Markdown text={d.comment} className="mt-3" />}
          {d.body && (
            <details className="mt-4">
              <summary className="cursor-pointer text-[12.5px] text-mut hover:text-tx">The packet as saved</summary>
              <Markdown text={d.body} className="small mt-2" />
            </details>
          )}
        </>
      );
    case "person":
      return d.agent ? (
        <p className="text-[13px] text-mut">
          {agentName(d.agent)}: {plural(d.sessions, "session")} in this repository, co-author of {plural(d.commits, "commit")}.
        </p>
      ) : d.login ? (
        <p className="text-[13px] text-mut">GitHub user {d.login}.</p>
      ) : (
        <p className="text-[13px] text-mut">
          {d.email}: {plural(d.commits, "commit")} from {d.first ? new Date(d.first).toISOString().slice(0, 10) : "?"} to {d.last ? new Date(d.last).toISOString().slice(0, 10) : "?"}, +{Number(d.insertions).toLocaleString()} −{Number(d.deletions).toLocaleString()} lines.
        </p>
      );
    case "pr":
      return (
        <>
          <p className="text-[12.5px] text-mut">
            {d.state}
            {d.review_decision ? `, ${String(d.review_decision).toLowerCase().replaceAll("_", " ")}` : ""}, +{d.additions} −{d.deletions}
          </p>
          {d.body && <Markdown text={String(d.body).slice(0, 1500)} className="mt-3" />}
          {d.checks?.length > 0 && <p className="mt-2 text-[12.5px] text-mut">Checks: {d.checks.map((c: any) => `${c.name} ${c.conclusion || c.status}`).join(", ")}</p>}
          {d.url && (
            <a href={d.url} target="_blank" rel="noreferrer" className="mt-2 inline-block text-[12.5px] text-tx underline underline-offset-2">
              Open on GitHub
            </a>
          )}
        </>
      );
    default:
      return d.description ? <Markdown text={String(d.description)} /> : null;
  }
}

function OtherThing({ id, project, onOpenTree }: { id: string; project: string; onOpenTree: () => void }) {
  const { q, showAll } = useHood(id);
  const hood = q.data;
  const f = hood?.focus;
  // A bare path or name in the address resolves to a thing; land on its own page.
  useEffect(() => {
    if (f && f.id !== id && !q.isPlaceholderData) history.replaceState(null, "", href.to(f.id)), window.dispatchEvent(new HashChangeEvent("hashchange"));
  }, [f, id, q.isPlaceholderData]);
  const header = (
    <div className="flex flex-none flex-wrap items-center gap-3 border-b border-line px-5 py-2 max-[760px]:px-4">
      <Crumbs project={project} parts={f ? [{ label: KIND[f.kind].label.toLowerCase() }] : []} onOpenTree={onOpenTree} />
    </div>
  );
  return (
    <Columns header={header}>
      <div className="px-5 py-4 max-[760px]:px-4">
        {q.isPending && <Loading>Looking up {id}…</Loading>}
        {q.error && <Empty title={`Nothing in the index matches "${id}"`}>Search for a path, a symbol, a commit message, a person or a note with ⌘K.</Empty>}
        {hood && f && (
          <>
            <div className="flex items-center gap-2 text-[12px] text-mut">
              <KindDot kind={f.kind} />
              {KIND[f.kind].label}
            </div>
            <h1 className={cn("mt-1 max-w-[70ch] leading-[1.3] text-tx", f.kind === "commit" || f.kind === "note" || f.kind === "doc" || f.kind === "pr" ? " text-[18px]" : "text-[14px] font-semibold")}>{f.label}</h1>
            <div className="mt-2">
              <Detail hood={hood} />
            </div>
            <div className="mt-4 flex flex-wrap gap-2">
              {f.kind === "note" && <Button onClick={() => go(href.note(f.id.slice(5)))}>Open in Memory</Button>}
              {f.kind === "session" && <Button onClick={() => go(href.session(f.id.slice(8)))}>Open the session</Button>}
              {f.kind === "doc" && <Button onClick={() => go(href.file(f.id.slice(4)))}>Read the file</Button>}
              <CopyButton label="Copy as Mermaid" get={() => api.graphMermaid(f.id)} />
            </div>
            <div className="mt-5">
              <Connections hood={hood} onShowAll={showAll} />
            </div>
          </>
        )}
      </div>
    </Columns>
  );
}

// -- the section

export function ExplorePage({ route }: { route: Route }) {
  const o = useQuery({ queryKey: ["overview"], queryFn: api.overview });
  const [treeOpen, setTreeOpen] = useState(false);
  const id = route.id;
  const kind = id.slice(0, Math.max(0, id.indexOf(":")));
  const view: View = route.params.get("view") === "connections" ? "connections" : "main";
  const line = Number(route.params.get("line")) || undefined;
  const project = o.data?.atlas.project.name ?? "";
  const areas = useMemo(() => new Set((o.data?.atlas.areas ?? []).map((a) => a.key)), [o.data]);
  const current = kind === "file" ? id.slice(5) : kind === "sym" ? id.slice(4).split("#")[0]! : kind === "area" ? id : "";
  const openTree = () => setTreeOpen(true);
  return (
    <div className="grid h-full min-h-0 grid-cols-[232px_minmax(0,1fr)] max-[900px]:grid-cols-1">
      <aside className={cn("min-h-0 border-r border-line bg-bg max-[900px]:hidden", treeOpen && "max-[900px]:fixed max-[900px]:inset-0 max-[900px]:z-40 max-[900px]:block max-[900px]:border-r-0")}>
        {treeOpen && (
          <div className="hidden border-b border-line px-2.5 py-2 max-[900px]:block">
            <Button onClick={() => setTreeOpen(false)}>Close</Button>
          </div>
        )}
        <div className={cn("h-full", treeOpen && "max-[900px]:h-[calc(100%-45px)]")}>
          <Tree current={current} project={project} areas={areas} onNavigate={() => setTreeOpen(false)} />
        </div>
      </aside>
      <div className="min-h-0 min-w-0">
        {!id ? (
          o.isPending ? (
            <Loading>Reading the index and agent transcripts…</Loading>
          ) : o.error ? (
            <Failed>Could not load the project: {o.error.message}</Failed>
          ) : (
            <Project o={o.data} onOpenTree={openTree} />
          )
        ) : kind === "area" ? (
          <AreaThing key={id} id={id} view={view} project={project} onOpenTree={openTree} />
        ) : kind === "file" || kind === "sym" ? (
          <CodeThing id={id} view={view} line={line} project={project} onOpenTree={openTree} />
        ) : (
          <OtherThing key={id} id={id} project={project} onOpenTree={openTree} />
        )}
      </div>
    </div>
  );
}
