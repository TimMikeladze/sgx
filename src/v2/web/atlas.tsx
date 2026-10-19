import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as RPointerEvent } from "react";
import { transitiveReduction, columnsFor, layered } from "../layout.ts";
import type { Area, Atlas, ReviewPacket } from "./api.ts";
import { agentName, cn, LiveDot } from "./ui.tsx";

export type Lens = "structure" | "activity" | "knowledge" | "change";

export const LENSES: { id: Lens; label: string }[] = [
  { id: "structure", label: "Structure" },
  { id: "activity", label: "Activity" },
  { id: "knowledge", label: "Knowledge" },
];

export const LEGEND: Record<Lens, string> = {
  structure: "Each box is an area of the code, and an arrow points to an area it imports: further right, or lower in a column, is what the rest is built on. At rest a box shows its forward arrows (or its heaviest import, if none runs forward), leaving out arrows a longer chain implies and imports made by tests; hover a box for all of its imports, numbered. A green dot means an agent working now has edited files there.",
  activity: "Shading is commits in the last 90 days. A green dot means an agent working now has edited files there.",
  knowledge: "Counts are notes anchored in each area: decisions, rules, gotchas, concepts and open questions. Amber means a note's code changed since it was written.",
  change: "Filled areas hold the change. An amber arrow points from an area that calls changed code to the area it calls into, with the number of callers.",
};

interface Props {
  atlas: Atlas;
  lens: Lens;
  selected?: string | null;
  onSelect?: (key: string | null) => void;
  review?: ReviewPacket;
  className?: string;
  /** Zoom on plain wheel (the full-page atlas); elsewhere the page scrolls and ctrl/⌘-wheel zooms. */
  wheelZoom?: boolean;
}

interface Pt {
  x: number;
  y: number;
}

const PAD = 40;

/** `ay` and `by` place the ends along the boxes' sides (0..1 of the height), so arrows into one box don't share an arrowhead. */
function geometry(a: Pt, b: Pt, W: number, H: number, ay = 0.5, by = 0.5): { d: string; mid: Pt; at: (t: number) => Pt } {
  let p0: Pt, p1: Pt, p2: Pt, p3: Pt;
  if (b.x > a.x + 1) {
    p0 = { x: a.x + W, y: a.y + H * ay };
    p3 = { x: b.x, y: b.y + H * by };
    const dx = (p3.x - p0.x) / 2;
    p1 = { x: p0.x + dx, y: p0.y };
    p2 = { x: p3.x - dx, y: p3.y };
  } else if (b.x < a.x - 1) {
    // Points back against the reading direction: leave from the left, arc under, enter from the right.
    p0 = { x: a.x, y: a.y + H / 2 };
    p3 = { x: b.x + W, y: b.y + H / 2 };
    p1 = { x: p0.x - 70, y: p0.y + 46 };
    p2 = { x: p3.x + 70, y: p3.y + 46 };
  } else if (b.y > a.y && b.y - a.y < H * 1.6) {
    // The box right below in the same column: a short arrow down, which reads like one to the right.
    p0 = { x: a.x + W * ay, y: a.y + H };
    p3 = { x: b.x + W * by, y: b.y };
    p1 = { x: p0.x, y: p0.y + (p3.y - p0.y) / 2 };
    p2 = { x: p3.x, y: p3.y - (p3.y - p0.y) / 2 };
  } else {
    const side = a.y < b.y ? 1 : -1;
    p0 = { x: a.x, y: a.y + H / 2 + (side * H) / 4 };
    p3 = { x: b.x, y: b.y + H / 2 - (side * H) / 4 };
    p1 = { x: a.x - 64, y: p0.y };
    p2 = { x: b.x - 64, y: p3.y };
  }
  const at = (t: number): Pt => {
    const u = 1 - t;
    return { x: u * u * u * p0.x + 3 * u * u * t * p1.x + 3 * u * t * t * p2.x + t * t * t * p3.x, y: u * u * u * p0.y + 3 * u * u * t * p1.y + 3 * u * t * t * p2.y + t * t * t * p3.y };
  };
  return { d: `M${p0.x},${p0.y} C${p1.x},${p1.y} ${p2.x},${p2.y} ${p3.x},${p3.y}`, mid: at(0.5), at };
}

const width = (n: number): number => Math.min(4, 1 + Math.log2(Math.max(1, n)) / 2);

export function AtlasGraph({ atlas, lens, selected, onSelect, review, className, wheelZoom }: Props) {
  const box = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ w: 800, h: 500 });
  const [view, setView] = useState({ x: 0, y: 0, k: 1 });
  const [hover, setHover] = useState<string | null>(null);
  const fitted = useRef("");
  const drag = useRef<{ x: number; y: number; vx: number; vy: number; moved: boolean } | null>(null);
  const cols = columnsFor(atlas.areas.length, size.w, size.h);
  // Ranked by the same reduced edges that are drawn at rest, so those arrows run left to right.
  const layout = useMemo(() => layered(atlas.areas.map((a) => a.key), transitiveReduction(atlas.edges), cols), [atlas.areas, atlas.edges, cols]);
  const { nodes, width: GW, height: GH, nodeW: W, nodeH: H } = layout;
  const pos = useMemo(() => new Map(nodes.map((n) => [n.key, n])), [nodes]);
  const areas = useMemo(() => new Map(atlas.areas.map((a) => [a.key, a])), [atlas.areas]);

  const fit = useCallback(() => {
    const k = Math.min((size.w - 16) / (GW + 2 * PAD), (size.h - 16) / (GH + 2 * PAD), 1.15);
    setView({ k, x: (size.w - (GW + 2 * PAD) * k) / 2 + PAD * k, y: (size.h - (GH + 2 * PAD) * k) / 2 + PAD * k });
  }, [size, GW, GH]);

  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => e && setSize({ w: e.contentRect.width, h: e.contentRect.height }));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    const key = `${size.w}x${size.h}:${GW}x${GH}`;
    if (fitted.current !== key) {
      fitted.current = key;
      fit();
    }
  }, [size, GW, GH, fit]);

  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (!wheelZoom && !e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      const r = el.getBoundingClientRect();
      const px = e.clientX - r.left;
      const py = e.clientY - r.top;
      setView((v) => {
        const k = Math.min(2.5, Math.max(0.25, v.k * Math.exp(-e.deltaY * 0.0015)));
        return { k, x: px - ((px - v.x) * k) / v.k, y: py - ((py - v.y) * k) / v.k };
      });
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [wheelZoom]);

  const onDown = (e: RPointerEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).closest("[data-node]")) return;
    drag.current = { x: e.clientX, y: e.clientY, vx: view.x, vy: view.y, moved: false };
    (e.currentTarget as HTMLDivElement).setPointerCapture(e.pointerId);
  };
  const onMove = (e: RPointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d) return;
    const dx = e.clientX - d.x;
    const dy = e.clientY - d.y;
    if (Math.abs(dx) + Math.abs(dy) > 3) d.moved = true;
    setView((v) => ({ ...v, x: d.vx + dx, y: d.vy + dy }));
  };
  const onUp = () => {
    const d = drag.current;
    drag.current = null;
    if (d && !d.moved) onSelect?.(null);
  };

  const focus = hover ?? selected ?? null;
  const changed = useMemo(() => new Map((review?.areas ?? []).map((a) => [a.key, a])), [review]);
  const reachedBy = useMemo(() => {
    const m = new Map<string, number>();
    for (const r of review?.reach ?? []) m.set(r.from, (m.get(r.from) ?? 0) + r.callers);
    return m;
  }, [review]);
  const neighbours = useMemo(() => {
    if (!focus) return null;
    const s = new Set([focus]);
    for (const e of atlas.edges) {
      if (e.from === focus) s.add(e.to);
      if (e.to === focus) s.add(e.from);
    }
    return s;
  }, [focus, atlas.edges]);
  const maxCommits = Math.max(1, ...atlas.areas.map((a) => a.commits90));
  const maxCount = Math.max(1, ...atlas.edges.map((e) => e.count));
  const reduced = useMemo(() => transitiveReduction(atlas.edges), [atlas.edges]);
  // Zoomed out, a box shows only its name, drawn at a readable size; the hover card carries the rest.
  const small = view.k < 0.8;

  type Drawn = { key: string; d: string; mid: Pt; tone: "acc" | "info" | "warn" | "mut"; opacity: number; w: number; label?: string; dashed?: boolean };
  const drawn: Drawn[] = [];
  if (lens === "change") {
    for (const r of review?.reach ?? []) {
      const a = pos.get(r.from);
      const b = pos.get(r.to);
      if (!a || !b) continue;
      const g = geometry(a, b, W, H);
      const on = !focus || focus === r.from || focus === r.to;
      drawn.push({ key: `r:${r.from}>${r.to}`, ...g, tone: "warn", opacity: on ? 0.95 : 0.15, w: width(r.callers) + 0.5, label: `${r.callers} caller${r.callers === 1 ? "" : "s"}` });
    }
  }
  // At rest only the arrows no longer chain already implies are drawn (a transitive reduction), so
  // the picture is the layering; every import of a box is one hover away, numbered.
  // At rest only forward arrows: into a column further right, or to the box right below. An arrow
  // that loops down a column's side or points back (a cycle) can't be followed without the box
  // highlighted, so those wait for a hover.
  const forward = (e: { from: string; to: string }): boolean => {
    const a = pos.get(e.from);
    const b = pos.get(e.to);
    if (!a || !b) return false;
    return b.x > a.x + 1 || (Math.abs(b.x - a.x) <= 1 && b.y > a.y && b.y - a.y < H * 1.6);
  };
  const shown = useMemo(() => {
    if (focus) return atlas.edges.filter((e) => e.from === focus || e.to === focus);
    const out = reduced.filter(forward);
    // A box that imports something always shows one arrow, even a loop down its column, so it never
    // looks unconnected; its heaviest import is the one drawn.
    for (const a of atlas.areas) {
      if (out.some((e) => e.from === a.key)) continue;
      const own = reduced.filter((e) => e.from === a.key).sort((x, y) => y.count - x.count);
      if (own[0]) out.push(own[0]);
    }
    return out;
  }, [focus, atlas.edges, atlas.areas, reduced, pos]);
  // Spread each box's arrow ends down its side, ordered by where the other end sits.
  const ends = new Map<string, number>();
  const spread = (list: typeof atlas.edges, side: "from" | "to") => {
    const by = new Map<string, typeof atlas.edges>();
    for (const e of list) by.set(e[side], [...(by.get(e[side]) ?? []), e]);
    for (const [, l] of by) {
      const other = side === "from" ? "to" : "from";
      l.sort((x, y) => (pos.get(x[other])?.y ?? 0) - (pos.get(y[other])?.y ?? 0));
      l.forEach((e, i) => ends.set(`${side}:${e.from}>${e.to}`, l.length === 1 ? 0.5 : 0.25 + (0.5 * i) / (l.length - 1)));
    }
  };
  spread(shown, "from");
  spread(shown, "to");
  for (const e of shown) {
    const a = pos.get(e.from);
    const b = pos.get(e.to);
    if (!a || !b) continue;
    const touches = focus && (e.from === focus || e.to === focus);
    const g = geometry(a, b, W, H, ends.get(`from:${e.from}>${e.to}`), ends.get(`to:${e.from}>${e.to}`));
    if (lens === "change") {
      drawn.push({ key: e.from + e.to, ...g, tone: "mut", opacity: touches ? 0.5 : 0.06, w: 1 });
      continue;
    }
    // Direction is carried by the dash as well as the colour: solid out of the focused area, dashed into it.
    // Each count sits near the other area, so a crowd of arrows on the focused box doesn't stack its labels.
    if (focus) drawn.push({ key: e.from + e.to, d: g.d, mid: touches ? g.at(e.from === focus ? 0.78 : 0.22) : g.mid, tone: touches ? (e.from === focus ? "acc" : "info") : "mut", opacity: touches ? 0.95 : 0.05, w: width(e.count), ...(touches ? { label: `${e.count}`, dashed: e.to === focus } : {}) });
    else drawn.push({ key: e.from + e.to, ...g, tone: "mut", opacity: 0.3 + 0.35 * Math.min(1, e.count / maxCount), w: width(e.count) });
  }
  // Highlighted arrows draw last so they sit above the faded ones.
  drawn.sort((a, b) => a.opacity - b.opacity);

  const footer = (a: Area): string => {
    if (lens === "activity") return `${a.commits90} commit${a.commits90 === 1 ? "" : "s"} in 90 days${a.sessions14 ? `, ${a.sessions14} agent session${a.sessions14 === 1 ? "" : "s"} in 14` : ""}`;
    if (lens === "knowledge") {
      const n = Object.values(a.notes).reduce((s, v) => s + (v ?? 0), 0);
      return n ? Object.entries(a.notes).map(([k, v]) => `${v} ${k}${v === 1 ? "" : "s"}`).join(", ") : "no notes yet";
    }
    if (lens === "change") {
      const c = changed.get(a.key);
      if (c) return c.symbols ? `${c.symbols} symbol${c.symbols === 1 ? "" : "s"} changed in ${c.files} file${c.files === 1 ? "" : "s"}` : `${c.files} file${c.files === 1 ? "" : "s"} changed, no symbols`;
      const r = reachedBy.get(a.key);
      return r ? `${r} caller${r === 1 ? "" : "s"} into the change` : "";
    }
    // A box whose imports aren't all drawn says so, so a missing arrow isn't read as "doesn't import".
    const hidden = focus ? 0 : atlas.edges.filter((e) => e.from === a.key).length - shown.filter((e) => e.from === a.key).length;
    return `${a.files} file${a.files === 1 ? "" : "s"}${hidden > 0 ? ` · ${hidden} more import${hidden === 1 ? "" : "s"} on hover` : ""}`;
  };
  // The import counts are for the hover card: at rest the drawing shows the reduced arrows, and a
  // count on the box that doesn't match them reads as a mistake.
  const counts = (a: Area): string => {
    const uses = atlas.edges.filter((e) => e.from === a.key).length;
    const used = atlas.edges.filter((e) => e.to === a.key).length;
    return `imports ${uses} area${uses === 1 ? "" : "s"}, imported by ${used}`;
  };

  const shortFooter = (a: Area): string => {
    if (lens === "knowledge") {
      const n = Object.values(a.notes).reduce((s, v) => s + (v ?? 0), 0);
      return n ? `${n} note${n === 1 ? "" : "s"}` : "";
    }
    if (lens === "activity") return `${a.commits90} commits`;
    if (lens === "change") {
      const c = changed.get(a.key);
      if (c) return c.symbols ? `${c.symbols} changed` : `${c.files} file${c.files === 1 ? "" : "s"}`;
      const r = reachedBy.get(a.key);
      return r ? `${r} caller${r === 1 ? "" : "s"}` : "";
    }
    return `${a.files} files`;
  };
  const card = hover ? areas.get(hover) : undefined;
  const cardPos = hover ? pos.get(hover) : undefined;

  return (
    <div
      ref={box}
      className={cn("canvas-bg relative overflow-hidden rounded-lg border border-line select-none touch-none", className)}
      onPointerDown={onDown}
      onPointerMove={onMove}
      onPointerUp={onUp}
      onPointerCancel={() => (drag.current = null)}
    >
      <svg width={size.w} height={size.h} className="block" role="img" aria-label={`Atlas of ${atlas.project.name}: ${atlas.areas.length} areas and the imports between them`}>
        <defs>
          {(["acc", "info", "warn", "mut"] as const).map((t) => (
            // Sized in user space: a stroke-relative head grows with a heavy arrow and stacks into a blob.
            <marker key={t} id={`arrow-${t}`} viewBox="0 0 10 10" refX="9" refY="5" markerUnits="userSpaceOnUse" markerWidth="12" markerHeight="12" orient="auto-start-reverse">
              <path d="M0,0 L10,5 L0,10 z" fill={`var(--${t === "mut" ? "dim" : t})`} />
            </marker>
          ))}
        </defs>
        <g transform={`translate(${view.x},${view.y}) scale(${view.k})`}>
          {drawn.map((e) => (
            <path key={e.key} d={e.d} fill="none" className="atlas-edge" stroke={`var(--${e.tone === "mut" ? "dim" : e.tone})`} strokeWidth={e.w / Math.min(1, view.k)} strokeDasharray={e.dashed ? `${6 / Math.min(1, view.k)} ${4 / Math.min(1, view.k)}` : undefined} opacity={e.opacity} markerEnd={`url(#arrow-${e.tone})`} />
          ))}
          {drawn
            .filter((e) => e.label)
            .map((e) => (
              <g key={`l${e.key}`} transform={`translate(${e.mid.x},${e.mid.y}) scale(${1 / Math.min(1, view.k)})`}>
                <rect x={-(e.label!.length * 3.6 + 7)} y={-9} width={e.label!.length * 7.2 + 14} height={18} rx={9} fill="var(--panel)" stroke={`var(--${e.tone === "mut" ? "line" : e.tone})`} />
                <text textAnchor="middle" dy={4} fontSize={11} fontWeight={600} fill={`var(--${e.tone === "mut" ? "mut" : e.tone})`} style={{ fontFamily: "var(--sans)" }}>
                  {e.label}
                </text>
              </g>
            ))}
          {lens === "structure" && nodes.length > 0 && (
            <>
              {/* The two ends of the reading direction, on the canvas, so it reads without the caption. */}
              <text x={Math.min(...nodes.map((n) => n.x))} y={Math.min(...nodes.map((n) => n.y)) - 14} fontSize={11 / Math.min(1, view.k)} fill="var(--dim)" style={{ fontFamily: "var(--sans)" }}>
                Uses the rest →
              </text>
              <text x={Math.max(...nodes.map((n) => n.x)) + W} y={Math.min(...nodes.map((n) => n.y)) - 14} textAnchor="end" fontSize={11 / Math.min(1, view.k)} fill="var(--dim)" style={{ fontFamily: "var(--sans)" }}>
                ← The rest is built on these
              </text>
            </>
          )}
          {nodes.map((n) => {
            const a = areas.get(n.key);
            if (!a) return null;
            const isSel = selected === a.key;
            const dim = neighbours ? !neighbours.has(a.key) : false;
            const heat = lens === "activity" ? Math.round((a.commits90 / maxCommits) * 22) : 0;
            const c = lens === "change" ? changed.get(a.key) : undefined;
            const reached = lens === "change" && !c && reachedBy.has(a.key);
            const stale = lens === "knowledge" && a.notesChanged > 0;
            return (
              <foreignObject key={a.key} x={n.x} y={n.y} width={W} height={H} className="atlas-node overflow-visible" opacity={dim ? 0.35 : lens === "change" && !c && !reached && review ? 0.5 : 1}>
                <div
                  data-node
                  role="button"
                  tabIndex={0}
                  aria-pressed={isSel}
                  aria-label={`${a.key}: ${a.purpose || "no description yet"}`}
                  onPointerEnter={() => setHover(a.key)}
                  onPointerLeave={() => setHover(null)}
                  onFocus={() => setHover(a.key)}
                  onBlur={() => setHover(null)}
                  onClick={() => onSelect?.(isSel ? null : a.key)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      onSelect?.(isSel ? null : a.key);
                    }
                  }}
                  className={cn(
                    "flex h-full cursor-pointer flex-col rounded-lg border px-2.5 py-2 text-left outline-none",
                    isSel ? "border-acc bg-accbg" : c ? "border-acc bg-accbg" : reached ? "border-warn bg-panel" : stale ? "border-warn bg-panel" : "border-line bg-panel hover:border-mut",
                    "focus-visible:ring-2 focus-visible:ring-acc",
                  )}
                  style={heat && !isSel ? { background: `color-mix(in srgb, var(--acc) ${heat}%, var(--panel))` } : undefined}
                >
                  <div className="flex items-center gap-1.5">
                    <span className="truncate font-mono font-semibold text-tx" style={{ fontSize: small ? Math.min(30, 13 / view.k) : 12 }}>
                      {a.key}
                    </span>
                    {a.working.length > 0 && (
                      <span className="ml-auto flex items-center gap-1 font-medium text-ok" title={`${a.working.map(agentName).join(", ")} working here now`}>
                        <LiveDot live className={small ? "size-[14px]" : undefined} />
                      </span>
                    )}
                  </div>
                  {!small && <p className={cn("mt-0.5 line-clamp-2 text-[11.5px] leading-[1.35]", a.purpose ? "text-mut" : "italic text-dim")}>{a.purpose || "No description yet"}</p>}
                  <p className={cn("mt-auto truncate", c ? "font-medium text-acc" : reached || stale ? "text-warn" : "text-dim")} style={{ fontSize: small ? Math.min(24, 11 / view.k) : 11 }}>
                    {small ? shortFooter(a) : footer(a)}
                  </p>
                </div>
              </foreignObject>
            );
          })}
        </g>
      </svg>
      {card && cardPos && (
        <div
          className="pointer-events-none absolute z-20 w-[300px] rounded-lg border border-line bg-panel px-3 py-2.5"
          style={{
            left: Math.max(8, Math.min(size.w - 308, cardPos.x * view.k + view.x)),
            top: (cardPos.y + H) * view.k + view.y + 8 > size.h - 130 ? Math.max(8, cardPos.y * view.k + view.y - 128) : (cardPos.y + H) * view.k + view.y + 8,
          }}
        >
          <p className="font-mono text-[12.5px] font-semibold text-tx">{card.key}</p>
          <p className={cn("mt-1 line-clamp-3 text-[12.5px] leading-[1.45]", card.purpose ? "text-tx" : "italic text-mut")}>{card.purpose || "No description yet"}</p>
          <p className="mt-1.5 text-[12px] text-mut">{lens === "structure" ? `${footer(card)} · ${counts(card)}` : footer(card)}</p>
          {card.working.length > 0 && <p className="mt-1 text-[12px] text-ok">{card.working.map(agentName).join(", ")} working here now</p>}
        </div>
      )}
      <div className="absolute right-2 top-2 flex gap-1" onPointerDown={(e) => e.stopPropagation()}>
        {[
          { label: "Zoom in", text: "+", f: () => setView((v) => ({ k: Math.min(2.5, v.k * 1.2), x: size.w / 2 - ((size.w / 2 - v.x) * Math.min(2.5, v.k * 1.2)) / v.k, y: size.h / 2 - ((size.h / 2 - v.y) * Math.min(2.5, v.k * 1.2)) / v.k })) },
          { label: "Zoom out", text: "−", f: () => setView((v) => ({ k: Math.max(0.25, v.k / 1.2), x: size.w / 2 - ((size.w / 2 - v.x) * Math.max(0.25, v.k / 1.2)) / v.k, y: size.h / 2 - ((size.h / 2 - v.y) * Math.max(0.25, v.k / 1.2)) / v.k })) },
          { label: "Fit to view", text: "Fit", f: fit },
        ].map((b) => (
          <button key={b.label} type="button" aria-label={b.label} title={b.label} onClick={b.f} className="h-[26px] min-w-[26px] rounded-md border border-line bg-panel px-1.5 text-[12px] font-medium text-mut hover:text-tx">
            {b.text}
          </button>
        ))}
      </div>
    </div>
  );
}
