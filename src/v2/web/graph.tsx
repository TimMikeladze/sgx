import { useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { areaOf } from "../area-key.ts";
import { api, type GraphNode, type Neighbourhood } from "./api.ts";
import { agentName, ago, Button, cn, Empty, go, href, Markdown, Mono, Section, type Route } from "./ui.tsx";

type Kind = GraphNode["kind"];

export const KIND: Record<Kind, { label: string; dot: string }> = {
  area: { label: "Area", dot: "bg-acc" },
  file: { label: "File", dot: "bg-[color-mix(in_srgb,var(--acc)_60%,var(--mut))]" },
  symbol: { label: "Symbol", dot: "bg-[color-mix(in_srgb,var(--acc)_35%,var(--mut))]" },
  note: { label: "Note", dot: "bg-warn" },
  doc: { label: "Document", dot: "bg-info" },
  concept: { label: "Concept", dot: "bg-info" },
  commit: { label: "Commit", dot: "bg-mut" },
  person: { label: "Person", dot: "bg-tx" },
  pr: { label: "Pull request", dot: "bg-info" },
  review: { label: "Review", dot: "bg-acc" },
  session: { label: "Agent session", dot: "bg-ok" },
};

const BAND_TONE: Record<Neighbourhood["groups"][number]["band"], string> = { knowledge: "var(--info)", code: "var(--acc)", history: "var(--mut)", work: "var(--ok)" };

export function KindDot({ kind, className }: { kind: Kind; className?: string }) {
  return <span aria-hidden className={cn("inline-block size-[8px] flex-none rounded-full", KIND[kind].dot, className)} />;
}

interface Line {
  key: string;
  d: string;
  stroke: string;
  dashed?: boolean;
  from?: string;
  to?: string;
  group?: string;
}

/** Curves from the focus to each relation group, and between neighbours that are related to each other. */
function useConnectors(box: RefObject<HTMLDivElement | null>, hood: Neighbourhood | undefined) {
  const [lines, setLines] = useState<Line[]>([]);
  const measure = useCallback(() => {
    const el = box.current;
    if (!el || !hood) return setLines([]);
    if (getComputedStyle(el).getPropertyValue("--connectors").trim() === "off") return setLines([]);
    const o = el.getBoundingClientRect();
    const rect = (sel: string): DOMRect | null => el.querySelector(sel)?.getBoundingClientRect() ?? null;
    const focus = rect("[data-focus]");
    if (!focus) return;
    const out: Line[] = [];
    const fx = focus.left - o.left;
    const fy = focus.top - o.top;
    for (const g of hood.groups) {
      const r = rect(`[data-group="${CSS.escape(g.key)}"]`);
      if (!r) continue;
      const gx = r.left - o.left;
      const gy = r.top - o.top;
      let d: string;
      if (g.band === "history" || g.band === "code") {
        const left = g.band === "history";
        const sx = left ? fx : fx + focus.width;
        const sy = fy + focus.height / 2;
        const tx = left ? gx + r.width : gx;
        const ty = gy + 14;
        const dx = (tx - sx) / 2;
        d = `M${sx},${sy} C${sx + dx},${sy} ${tx - dx},${ty} ${tx},${ty}`;
      } else {
        const up = g.band === "knowledge";
        const sx = fx + focus.width / 2;
        const sy = up ? fy : fy + focus.height;
        const tx = gx + r.width / 2;
        const ty = up ? gy + r.height : gy;
        const dy = (ty - sy) / 2;
        d = `M${sx},${sy} C${sx},${sy + dy} ${tx},${ty - dy} ${tx},${ty}`;
      }
      out.push({ key: `g:${g.key}`, d, stroke: BAND_TONE[g.band], dashed: g.inferred, group: g.key });
    }
    for (const l of hood.links) {
      const a = rect(`[data-node="${CSS.escape(l.from)}"]`);
      const b = rect(`[data-node="${CSS.escape(l.to)}"]`);
      if (!a || !b) continue;
      const ax = a.left - o.left + a.width / 2;
      const bx = b.left - o.left + b.width / 2;
      const sy = a.top - o.top + a.height / 2;
      const ty = b.top - o.top + b.height / 2;
      let d: string;
      if (Math.abs(ax - bx) < 60) {
        // Same column: leave and enter on the side that faces the focus, bulging into the gap.
        const inward = ax > o.width / 2 ? -1 : 1;
        const x = inward < 0 ? Math.min(a.left, b.left) - o.left : Math.max(a.right, b.right) - o.left;
        const bulge = inward * Math.min(70, 18 + Math.abs(ty - sy) / 6);
        d = `M${x},${sy} C${x + bulge},${sy} ${x + bulge},${ty} ${x},${ty}`;
      } else {
        const sx = ax < bx ? a.right - o.left : a.left - o.left;
        const tx = ax < bx ? b.left - o.left : b.right - o.left;
        const dx = Math.max(40, Math.abs(tx - sx) / 2) * (ax < bx ? 1 : -1);
        d = `M${sx},${sy} C${sx + dx},${sy} ${tx - dx},${ty} ${tx},${ty}`;
      }
      out.push({ key: `l:${l.from}>${l.to}>${l.rel}`, d, stroke: "var(--dim)", dashed: l.inferred, from: l.from, to: l.to });
    }
    setLines(out);
  }, [box, hood]);
  useLayoutEffect(() => {
    measure();
    const el = box.current;
    if (!el) return;
    const ro = new ResizeObserver(() => measure());
    ro.observe(el);
    return () => ro.disconnect();
  }, [measure, box]);
  return lines;
}

function GroupBox({ g, hood, hover, setHover, onShowAll }: { g: Neighbourhood["groups"][number]; hood: Neighbourhood; hover: string | null; setHover: (id: string | null) => void; onShowAll?: () => void }) {
  const linked = useMemo(() => {
    if (!hover) return null;
    const s = new Set<string>();
    for (const l of hood.links) {
      if (l.from === hover) s.add(l.to);
      if (l.to === hover) s.add(l.from);
    }
    return s;
  }, [hover, hood.links]);
  return (
    <div data-group={g.key} className="w-full min-w-0 rounded-lg border border-line bg-panel">
      <div className="flex items-baseline gap-2 border-b border-line px-3 py-1.5">
        <h3 className="truncate text-[12.5px] font-semibold text-tx">{g.title}</h3>
        <span className="ml-auto flex-none text-[11.5px] tabular-nums text-mut">
          {g.total > g.ids.length && onShowAll ? (
            <button type="button" className="text-acc hover:underline" onClick={onShowAll}>
              {g.ids.length} of {g.total}, show all
            </button>
          ) : (
            g.total
          )}
          {g.inferred ? ", inferred" : ""}
        </span>
      </div>
      <ul className="py-1">
        {g.ids.map((id) => {
          const n = hood.nodes[id];
          if (!n) return null;
          const dim = hover && hover !== id && linked && !linked.has(id);
          const lit = hover === id || linked?.has(id);
          return (
            <li key={id}>
              <a
                href={href.graph(id)}
                data-node={id}
                onPointerEnter={() => setHover(id)}
                onPointerLeave={() => setHover(null)}
                onFocus={() => setHover(id)}
                onBlur={() => setHover(null)}
                className={cn("flex items-start gap-2 px-3 py-1 hover:bg-hov focus-visible:bg-hov", dim && "opacity-40", lit && "bg-hov")}
              >
                <KindDot kind={n.kind} className={cn("mt-[6px]", n.tone === "ok" && "live-pulse")} />
                <span className="min-w-0 flex-1">
                  <span className={cn("block truncate text-[12.5px] leading-[1.35]", n.kind === "file" || n.kind === "symbol" || n.kind === "area" ? "font-mono text-[12px] text-tx" : "text-tx", n.tone === "warn" && "text-warn", n.tone === "bad" && "text-bad")}>{n.label}</span>
                  <span className="block truncate text-[11.5px] leading-[1.3] text-dim">
                    {[g.labels[id], n.kind === "commit" || n.kind === "session" ? ago(n.ts ?? 0) : "", n.kind === "symbol" || n.kind === "commit" || n.kind === "session" || n.kind === "note" ? n.sub : ""].filter(Boolean).join(", ")}
                  </span>
                </span>
              </a>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function SearchBox({ initial }: { initial?: string }) {
  const [text, setText] = useState(initial ?? "");
  const [q, setQ] = useState("");
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setQ(text.trim()), 180);
    return () => clearTimeout(t);
  }, [text]);
  const res = useQuery({ queryKey: ["graph-search", q], queryFn: () => api.graphSearch(q), enabled: q.length > 1 });
  return (
    <div className="relative w-full max-w-[640px]">
      <input
        value={text}
        onChange={(e) => (setText(e.target.value), setOpen(true))}
        onFocus={() => setOpen(true)}
        onBlur={() => setTimeout(() => setOpen(false), 150)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            const first = res.data?.[0];
            go(href.graph(first ? first.id : text.trim()));
            setOpen(false);
          }
        }}
        placeholder="Find a file, symbol, commit, person, note, session or review"
        aria-label="Find a node"
        className="h-[34px] w-full rounded-md border border-line bg-panel px-3 text-[13px] outline-none placeholder:text-dim focus:border-acc"
      />
      {open && q.length > 1 && (res.data?.length ?? 0) > 0 && (
        <ul className="absolute z-30 mt-1 max-h-[60vh] w-full overflow-y-auto rounded-lg border border-line bg-panel py-1">
          {res.data!.map((n) => (
            <li key={n.id}>
              <a href={href.graph(n.id)} onMouseDown={(e) => e.preventDefault()} onClick={() => setOpen(false)} className="flex items-start gap-2 px-3 py-1.5 hover:bg-hov">
                <KindDot kind={n.kind} className="mt-[6px]" />
                <span className="min-w-0">
                  <span className="block truncate text-[13px] text-tx">{n.label}</span>
                  <span className="block truncate text-[11.5px] text-dim">
                    {KIND[n.kind].label}, {n.sub}
                  </span>
                </span>
              </a>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function Detail({ hood }: { hood: Neighbourhood }) {
  const f = hood.focus;
  const d = hood.detail as Record<string, any>;
  const open: { label: string; to: string }[] = [];
  if (f.kind === "area") open.push({ label: "Open in atlas", to: href.atlas(f.label) });
  if (f.kind === "file" || f.kind === "symbol") open.push({ label: "Open its area in the atlas", to: href.atlas(areaOf(String(d.path ?? f.label))) });
  if (f.kind === "note") open.push({ label: "Review this note", to: href.notes(f.id.slice(5)) });
  if (f.kind === "session") open.push({ label: "Open the session timeline", to: href.session(f.id.slice(8)) });
  let body: ReactNode = null;
  switch (f.kind) {
    case "commit":
      body = (
        <>
          <p className="text-[12.5px] text-mut">
            <Mono>{String(d.sha).slice(0, 12)}</Mono> by {d.author}, {ago(d.ts)}
            {d.coAuthors?.length ? `, with ${d.coAuthors.map((c: any) => c.name).join(", ")}` : ""}
          </p>
          {/* Commit bodies are wrapped at 72 columns; Markdown joins the lines back into paragraphs. */}
          {d.body && <Markdown text={String(d.body).replace(/\n*Co-Authored-By:[^\n]*/gi, "").trim()} className="mt-2" />}
          <Section title="Files" className="mt-4">
            <ul className="flex flex-col gap-0.5">
              {(d.files as any[]).slice(0, 24).map((x) => (
                <li key={x.path} className="flex items-baseline gap-2">
                  <a href={href.graph(`file:${x.path}`)} className="truncate font-mono text-[12px] text-tx hover:underline">
                    {x.path}
                  </a>
                  <span className="ml-auto flex-none text-[11.5px] tabular-nums text-dim">
                    +{x.insertions} −{x.deletions}
                  </span>
                </li>
              ))}
            </ul>
          </Section>
        </>
      );
      break;
    case "symbol":
      body = (
        <>
          <p className="text-[12.5px] text-mut">
            {d.kind} in <Mono>{d.path}</Mono>, lines {d.line} to {d.end}
            {d.exported ? ", exported" : ""}
          </p>
          {d.signature && <pre className="mt-2 overflow-x-auto rounded-md border border-line bg-bg px-3 py-2 font-mono text-[12px] text-tx">{d.signature}</pre>}
          {d.doc && <Markdown text={d.doc} className="mt-2" />}
          {d.commitsFrom === "file" && <p className="mt-2 text-[12px] text-dim">No commit was mapped to this symbol's lines; commits shown are its file's.</p>}
        </>
      );
      break;
    case "file":
      body = (
        <>
          {d.summary && <p className="text-[14px] leading-[1.5] text-tx">{d.summary}</p>}
          <p className="mt-2 text-[12.5px] text-mut">
            {d.lang || "text"}, {Number(d.lines).toLocaleString()} lines, {d.symbols} top-level symbols, {d.tests} test file{d.tests === 1 ? "" : "s"} reach it.
          </p>
        </>
      );
      break;
    case "area":
      body = (
        <>
          <p className="text-[14px] leading-[1.5] text-tx">{d.purpose || "No description yet."}</p>
          <p className="mt-2 text-[12.5px] text-mut">
            {d.files} files, {Number(d.lines).toLocaleString()} lines, {d.commits90} commits in 90 days.
          </p>
          {d.tour?.length > 0 && (
            <Section title="How it is put together" className="mt-4">
              <ul className="flex flex-col gap-2">
                {d.tour.map((t: any) => (
                  <li key={t.path}>
                    <a href={href.graph(`file:${t.path}`)} className="font-mono text-[12px] text-tx hover:underline">
                      {t.path.split("/").pop()}
                    </a>
                    <p className="text-[12.5px] text-mut">{t.summary}</p>
                  </li>
                ))}
              </ul>
            </Section>
          )}
        </>
      );
      break;
    case "note":
      body = (
        <>
          <p className="text-[12.5px] text-mut">
            {d.kind}, {d.status}
            {d.freshness !== "current" ? `, code ${d.freshness === "changed" ? "changed since written" : "gone"}` : ""}
            {d.by ? `, by ${d.by}` : ""}
          </p>
          <Markdown text={d.body || "No body."} className="mt-2" />
        </>
      );
      break;
    case "session":
      body = (
        <>
          <p className="text-[12.5px] text-mut">
            {agentName(d.agent)}
            {d.branch ? ` on ${d.branch}` : ""}, {d.state === "working" ? "working now" : `ended ${ago(d.ended)}`}, {d.prompts} prompts, tests {d.tests.passed} of {d.tests.run} passed
          </p>
          <p className="mt-2 text-[13.5px] leading-[1.5] text-tx">{d.intent}</p>
          {d.outcome && (
            <Section title="How it ended" className="mt-4">
              <Markdown text={String(d.outcome).slice(0, 1200)} />
            </Section>
          )}
        </>
      );
      break;
    case "review":
      body = (
        <>
          <p className="text-[12.5px] text-mut">
            {d.verdict} by {d.by}, base {d.base}, head {String(d.head).slice(0, 7)}. Tests {d.checks.passed} passed, {d.checks.failed} failed, {d.checks.notRun} not run.
          </p>
          {d.comment && <Markdown text={d.comment} className="mt-2" />}
          {d.body && (
            <details className="mt-3">
              <summary className="cursor-pointer text-[12.5px] text-acc">The packet as saved</summary>
              <Markdown text={d.body} className="mt-2 text-[12.5px]" />
            </details>
          )}
        </>
      );
      break;
    case "person":
      body = d.agent ? (
        <p className="text-[13px] text-mut">
          {agentName(d.agent)}: {d.sessions} sessions in this repository, co-author of {d.commits} commits.
        </p>
      ) : d.login ? (
        <p className="text-[13px] text-mut">GitHub user {d.login}.</p>
      ) : (
        <p className="text-[13px] text-mut">
          {d.email}: {d.commits} commits from {d.first ? new Date(d.first).toISOString().slice(0, 10) : "?"} to {d.last ? new Date(d.last).toISOString().slice(0, 10) : "?"}, +{Number(d.insertions).toLocaleString()} −{Number(d.deletions).toLocaleString()} lines.
        </p>
      );
      break;
    case "pr":
      body = (
        <>
          <p className="text-[12.5px] text-mut">
            {d.state}
            {d.review_decision ? `, ${String(d.review_decision).toLowerCase().replaceAll("_", " ")}` : ""}, +{d.additions} −{d.deletions}
          </p>
          {d.body && <Markdown text={String(d.body).slice(0, 1500)} className="mt-2" />}
          {d.checks?.length > 0 && <p className="mt-2 text-[12.5px] text-mut">Checks: {d.checks.map((c: any) => `${c.name} ${c.conclusion || c.status}`).join(", ")}</p>}
          {d.url && (
            <a href={d.url} target="_blank" rel="noreferrer" className="mt-2 inline-block text-[12.5px] text-acc hover:underline">
              Open on GitHub
            </a>
          )}
        </>
      );
      break;
    default:
      body = d.description ? <Markdown text={String(d.description)} /> : null;
  }
  return (
    <div>
      <div className="flex items-center gap-2 text-[12px] text-mut">
        <KindDot kind={f.kind} />
        {KIND[f.kind].label}
      </div>
      <h2 className={cn("mt-1 text-[16px] font-semibold leading-[1.35] text-tx", (f.kind === "file" || f.kind === "symbol" || f.kind === "area") && "font-mono text-[14px]")}>{f.label}</h2>
      <div className="mt-3">{body}</div>
      <div className="mt-4 flex flex-wrap gap-2">
        {open.map((o) => (
          <Button key={o.to} onClick={() => go(o.to)}>
            {o.label}
          </Button>
        ))}
        <CopyMermaid id={f.id} />
      </div>
    </div>
  );
}

/** The neighbourhood as a Mermaid flowchart, for a doc or a PR description. */
function CopyMermaid({ id }: { id: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <Button
      onClick={() =>
        void api.graphMermaid(id).then(async (t) => {
          await navigator.clipboard.writeText(t);
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        })
      }
    >
      {copied ? "Copied" : "Copy as Mermaid"}
    </Button>
  );
}

function Start() {
  const o = useQuery({ queryKey: ["overview"], queryFn: api.overview });
  const agents = [...new Set((o.data?.sessions ?? []).map((s) => s.agent))];
  return (
    <div className="mx-auto mt-8 grid max-w-[980px] grid-cols-2 gap-6 max-[760px]:grid-cols-1">
      <Section title="Areas">
        <ul className="flex flex-col">
          {(o.data?.atlas.areas ?? []).slice(0, 10).map((a) => (
            <li key={a.key}>
              <a href={href.graph(`area:${a.key}`)} className="block rounded-md px-2 py-1 hover:bg-hov">
                <Mono className="text-tx">{a.key}</Mono> <span className="text-[12px] text-dim">{a.files} files</span>
              </a>
            </li>
          ))}
        </ul>
      </Section>
      <div className="flex flex-col gap-6">
        <Section title="Agents">
          <ul className="flex flex-col">
            {agents.map((a) => (
              <li key={a}>
                <a href={href.graph(`person:agent:${a}`)} className="block rounded-md px-2 py-1 text-[13px] text-tx hover:bg-hov">
                  {agentName(a)}
                </a>
              </li>
            ))}
          </ul>
        </Section>
        <Section title="Recent agent sessions">
          <ul className="flex flex-col">
            {(o.data?.sessions ?? []).slice(0, 6).map((s) => (
              <li key={s.id}>
                <a href={href.graph(`session:${s.id}`)} className="block truncate rounded-md px-2 py-1 text-[13px] text-tx hover:bg-hov">
                  {s.intent.replace(/\s+/g, " ") || s.id}
                </a>
              </li>
            ))}
          </ul>
        </Section>
      </div>
    </div>
  );
}

export function GraphPage({ route }: { route: Route }) {
  const id = route.params.get("id") ?? "";
  // "Show all" lifts the per-group caps for the node in focus; moving to another node starts capped again.
  const [allFor, setAllFor] = useState<string | null>(null);
  const all = allFor === id;
  const q = useQuery({ queryKey: ["graph", id, all], queryFn: () => api.graph(id, all), enabled: !!id, placeholderData: (prev) => prev });
  const [trail, setTrail] = useState<{ id: string; label: string }[]>([]);
  const [hover, setHover] = useState<string | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const hood = q.data;
  useEffect(() => {
    if (!q.data || q.isPlaceholderData) return;
    const f = q.data.focus;
    setTrail((t) => {
      const at = t.findIndex((x) => x.id === f.id);
      return at >= 0 ? t.slice(0, at + 1) : [...t, { id: f.id, label: f.label }].slice(-8);
    });
  }, [q.data, q.isPlaceholderData]);
  const lines = useConnectors(box, hood);
  const bands = (band: string) => hood?.groups.filter((g) => g.band === band) ?? [];

  return (
    <div className="flex min-w-0 flex-col gap-4 px-6 py-5 max-[760px]:px-4">
      <div className="flex flex-wrap items-center gap-3">
        <h1 className="text-[15px] font-semibold">Graph</h1>
        <SearchBox key={id} />
      </div>
      {trail.length > 1 && (
        <nav aria-label="Where you came from" className="flex flex-wrap items-center gap-1 text-[12px] text-mut">
          {trail.map((t, i) => (
            <span key={t.id} className="flex items-center gap-1">
              {i > 0 && <span aria-hidden>/</span>}
              <a href={href.graph(t.id)} className={cn("max-w-[220px] truncate hover:text-tx", i === trail.length - 1 && "text-tx")}>
                {t.label}
              </a>
            </span>
          ))}
        </nav>
      )}
      {!id && (
        <>
          <p className="max-w-[80ch] text-[13.5px] text-mut">Everything sgx knows is connected here: areas, files and symbols, the notes and documents about them, the commits and people that changed them, saved reviews and pull requests, and the agent sessions that worked on them. Pick a starting point or search.</p>
          <Start />
        </>
      )}
      {id && q.error && <Empty title={`Nothing in the graph matches "${id}"`}>Search for a path, a symbol, a commit message, a person or a note.</Empty>}
      {hood && id && (
        <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_380px] gap-6 max-[1200px]:grid-cols-1">
          <div ref={box} className="relative min-w-0 [--connectors:on] max-[900px]:[--connectors:off]">
            <svg className="pointer-events-none absolute inset-0 h-full w-full overflow-visible" aria-hidden>
              {lines.map((l) => {
                const lit = hover && (l.from === hover || l.to === hover);
                const dim = hover && !lit && !l.group;
                // Cross-links between neighbours stay faint until a row is hovered; the group connectors carry the structure.
                // A link between two neighbours only means something next to the row it starts from, so it is drawn on hover.
                if (!l.group && !lit) return null;
                return <path key={l.key} d={l.d} fill="none" stroke={lit ? "var(--acc)" : l.stroke} strokeWidth={lit ? 1.8 : 1.4} strokeDasharray={l.dashed ? "5 4" : undefined} opacity={l.group ? (dim ? 0.3 : 0.55) : 0.95} />;
              })}
            </svg>
            <div className="relative grid gap-x-16 gap-y-8 [grid-template-areas:'k_k_k'_'h_f_c'_'w_w_w'] grid-cols-[minmax(0,1fr)_minmax(220px,300px)_minmax(0,1fr)] max-[900px]:grid-cols-1 max-[900px]:[grid-template-areas:'f'_'k'_'c'_'h'_'w'] max-[900px]:gap-y-4">
              <div className="flex flex-wrap items-end justify-center gap-4 [grid-area:k]">
                {bands("knowledge").map((g) => (
                  <div key={g.key} className="w-[300px] max-w-full">
                    <GroupBox g={g} hood={hood} hover={hover} setHover={setHover} onShowAll={() => setAllFor(id)} />
                  </div>
                ))}
              </div>
              <div className="flex flex-col gap-4 [grid-area:h]">
                {bands("history").map((g) => (
                  <GroupBox key={g.key} g={g} hood={hood} hover={hover} setHover={setHover} onShowAll={() => setAllFor(id)} />
                ))}
              </div>
              <div data-focus className="self-center rounded-lg border border-acc bg-accbg px-4 py-3 [grid-area:f]">
                <div className="flex items-center gap-2 text-[11.5px] text-mut">
                  <KindDot kind={hood.focus.kind} />
                  {KIND[hood.focus.kind].label}
                </div>
                <p className={cn("mt-1 text-[14px] font-semibold leading-[1.35] text-tx", (hood.focus.kind === "file" || hood.focus.kind === "symbol" || hood.focus.kind === "area") && "break-all font-mono text-[13px]")}>{hood.focus.label}</p>
                <p className="mt-1 text-[12px] leading-[1.4] text-mut">{hood.focus.sub}</p>
                <p className="mt-2 text-[11.5px] text-dim">
                  {Object.keys(hood.nodes).length} connected items in {hood.groups.length} groups
                </p>
              </div>
              <div className="flex flex-col gap-4 [grid-area:c]">
                {bands("code").map((g) => (
                  <GroupBox key={g.key} g={g} hood={hood} hover={hover} setHover={setHover} onShowAll={() => setAllFor(id)} />
                ))}
              </div>
              <div className="flex flex-wrap items-start justify-center gap-4 [grid-area:w]">
                {bands("work").map((g) => (
                  <div key={g.key} className="w-[340px] max-w-full">
                    <GroupBox g={g} hood={hood} hover={hover} setHover={setHover} onShowAll={() => setAllFor(id)} />
                  </div>
                ))}
              </div>
            </div>
            <p className="mt-6 text-[12px] text-mut">
              Above: what the team wrote down. Left: history. Right: code. Below: agent work. Each line joins the item in the middle to one group; a dashed line is inferred, such as a session matched to the commits it probably made. Dots: indigo for code, amber for notes, blue for documents and pull requests, grey for commits, white for people, green for agent sessions. Hover a row to see what else on the page it connects to; select it to move there.
            </p>
          </div>
          <aside className="min-w-0 border-l border-line pl-6 max-[1200px]:border-l-0 max-[1200px]:border-t max-[1200px]:pl-0 max-[1200px]:pt-5">
            <Detail hood={hood} />
          </aside>
        </div>
      )}
    </div>
  );
}
