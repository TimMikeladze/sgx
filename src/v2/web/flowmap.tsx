/** The map: boxes in columns with arrows for imports, used for areas, for the files of an area, and for the reach of a change. */
import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as RPointerEvent } from "react";
import { columnsFor, layered, transitiveReduction } from "../layout.ts";
import { cn, LiveDot } from "./ui.tsx";

/**
 * The map (docs/v2/ui.md, "Maps"): boxes in columns, an arrow means "imports", further right is what
 * the rest is built on. The project page draws areas with it, an area page draws files, and Review
 * adds the callers that reach a change.
 */
export interface FlowNode {
  id: string;
  title: string;
  /** A sentence a person wrote about it: a purpose or a header comment. */
  desc?: string;
  foot?: string;
  /** What is written down about it ("5 notes"), set in the note hue ahead of the footer. */
  mark?: string;
  /** The footer when zoomed out and only the title fits. */
  short?: string;
  tone?: "plain" | "changed" | "reached" | "stale";
  /** 0 to 1: how strongly the box is shaded (commits, in the activity lens). */
  heat?: number;
  /** Who is working here now; shows the live dot. */
  live?: string;
  /** Not part of what the map is about right now. */
  quiet?: boolean;
}

export interface FlowEdge {
  from: string;
  to: string;
  count: number;
}

/** A caller relation drawn on top of the imports: `from` calls changed code in `to`. */
export interface FlowReach {
  from: string;
  to: string;
  n: number;
  label: string;
}

interface Props {
  nodes: FlowNode[];
  edges: FlowEdge[];
  reach?: FlowReach[];
  selected?: string | null;
  onSelect?: (id: string | null) => void;
  /** What one box is, for the hover card: "area" or "file". */
  unit: string;
  label: string;
  className?: string;
  /** Say on the box how many of its imports the resting drawing leaves out. */
  countHidden?: boolean;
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

const stroke = (n: number): number => Math.min(4, 1 + Math.log2(Math.max(1, n)) / 2);
type Tone = "out" | "in" | "reach" | "rest";
const TONE: Record<Tone, string> = { out: "var(--code)", in: "var(--mut)", reach: "var(--warn)", rest: "var(--dim)" };

export function FlowMap({ nodes: items, edges, reach, selected, onSelect, unit, label, className, countHidden }: Props) {
  const box = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ w: 800, h: 500 });
  const [view, setView] = useState({ x: 0, y: 0, k: 1 });
  const [hover, setHover] = useState<string | null>(null);
  const fitted = useRef("");
  const drag = useRef<{ x: number; y: number; vx: number; vy: number; moved: boolean } | null>(null);
  const keys = useMemo(() => items.map((n) => n.id), [items]);
  const keyList = keys.join("\n");
  const inMap = useMemo(() => {
    const set = new Set(keys);
    return edges.filter((e) => set.has(e.from) && set.has(e.to));
  }, [edges, keyList]);
  const reduced = useMemo(() => transitiveReduction(inMap), [inMap]);
  const cols = columnsFor(items.length, size.w, size.h);
  // Ranked by the same reduced edges that are drawn at rest, so those arrows run left to right.
  const layout = useMemo(() => layered(keys, reduced, cols), [keyList, reduced, cols]);
  const { nodes, width: GW, height: GH, nodeW: W, nodeH: H } = layout;
  const pos = useMemo(() => new Map(nodes.map((n) => [n.key, n])), [nodes]);
  const byId = useMemo(() => new Map(items.map((n) => [n.id, n])), [items]);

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
    // The page scrolls on a plain wheel; ctrl or ⌘ wheel (and a trackpad pinch) zooms the map.
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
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
  }, []);

  const onDown = (e: RPointerEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).closest("[data-node], [data-controls]")) return;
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
    if (d && !d.moved && selected) onSelect?.(null);
  };

  const focus = hover ?? selected ?? null;
  const neighbours = useMemo(() => {
    if (!focus) return null;
    const s = new Set([focus]);
    for (const e of inMap) {
      if (e.from === focus) s.add(e.to);
      if (e.to === focus) s.add(e.from);
    }
    for (const r of reach ?? []) {
      if (r.from === focus) s.add(r.to);
      if (r.to === focus) s.add(r.from);
    }
    return s;
  }, [focus, inMap, reach]);
  const maxCount = Math.max(1, ...inMap.map((e) => e.count));
  // Text keeps its size on screen while the boxes shrink: two lines of description, then one, and
  // zoomed out only the title, drawn large; the hover card carries the rest.
  const small = view.k < 0.6;
  const inv = 1 / Math.min(1, view.k);
  const descLines = view.k >= 0.74 ? 2 : 1;

  // At rest only the arrows no longer chain already implies are drawn (a transitive reduction), and
  // of those only the forward ones: into a column further right, or to the box right below. An arrow
  // that loops down a column's side or points back (a cycle) can't be followed without the box
  // highlighted, so those wait for a hover.
  const forward = (e: { from: string; to: string }): boolean => {
    const a = pos.get(e.from);
    const b = pos.get(e.to);
    if (!a || !b) return false;
    return b.x > a.x + 1 || (Math.abs(b.x - a.x) <= 1 && b.y > a.y && b.y - a.y < H * 1.6);
  };
  const shown = useMemo(() => {
    if (focus) return inMap.filter((e) => e.from === focus || e.to === focus);
    const out = reduced.filter(forward);
    // A box that imports something always shows one arrow, even a loop down its column, so it never
    // looks unconnected; its heaviest import is the one drawn.
    for (const k of keys) {
      if (out.some((e) => e.from === k)) continue;
      const own = reduced.filter((e) => e.from === k).sort((x, y) => y.count - x.count);
      if (own[0]) out.push(own[0]);
    }
    return out;
  }, [focus, inMap, reduced, pos, keyList]);

  // Spread each box's arrow ends down its side, ordered by where the other end sits.
  const ends = new Map<string, number>();
  const spread = (list: FlowEdge[], side: "from" | "to") => {
    const by = new Map<string, FlowEdge[]>();
    for (const e of list) by.set(e[side], [...(by.get(e[side]) ?? []), e]);
    for (const [, l] of by) {
      const other = side === "from" ? "to" : "from";
      l.sort((x, y) => (pos.get(x[other])?.y ?? 0) - (pos.get(y[other])?.y ?? 0));
      l.forEach((e, i) => ends.set(`${side}:${e.from}>${e.to}`, l.length === 1 ? 0.5 : 0.25 + (0.5 * i) / (l.length - 1)));
    }
  };
  spread(shown, "from");
  spread(shown, "to");

  type Drawn = { key: string; d: string; mid: Pt; tone: Tone; opacity: number; w: number; label?: string; dashed?: boolean };
  const drawn: Drawn[] = [];
  for (const r of reach ?? []) {
    const a = pos.get(r.from);
    const b = pos.get(r.to);
    if (!a || !b) continue;
    const on = !focus || focus === r.from || focus === r.to;
    drawn.push({ key: `r:${r.from}>${r.to}`, ...geometry(a, b, W, H), tone: "reach", opacity: on ? 0.95 : 0.15, w: stroke(r.n) + 0.5, label: r.label });
  }
  for (const e of shown) {
    const a = pos.get(e.from);
    const b = pos.get(e.to);
    if (!a || !b) continue;
    const touches = !!focus && (e.from === focus || e.to === focus);
    const g = geometry(a, b, W, H, ends.get(`from:${e.from}>${e.to}`), ends.get(`to:${e.from}>${e.to}`));
    if (reach) {
      drawn.push({ key: e.from + e.to, ...g, tone: "rest", opacity: touches ? 0.5 : 0.1, w: 1 });
      continue;
    }
    // Direction is carried by the dash as well as the colour: solid out of the focused box, dashed into it.
    // Each count sits near the other box, so a crowd of arrows on the focused one doesn't stack its labels.
    if (focus) drawn.push({ key: e.from + e.to, d: g.d, mid: touches ? g.at(e.from === focus ? 0.78 : 0.22) : g.mid, tone: touches ? (e.from === focus ? "out" : "in") : "rest", opacity: touches ? 0.95 : 0.05, w: stroke(e.count), ...(touches ? { label: `${e.count}`, dashed: e.to === focus } : {}) });
    else drawn.push({ key: e.from + e.to, ...g, tone: "rest", opacity: 0.35 + 0.4 * Math.min(1, e.count / maxCount), w: stroke(e.count) });
  }
  // Highlighted arrows draw last so they sit above the faded ones.
  drawn.sort((a, b) => a.opacity - b.opacity);

  const hidden = (id: string): number => (focus ? 0 : inMap.filter((e) => e.from === id).length - shown.filter((e) => e.from === id).length);
  const footer = (n: FlowNode): string => {
    const h = countHidden ? hidden(n.id) : 0;
    return [n.foot, h > 0 ? `${h} more import${h === 1 ? "" : "s"}` : ""].filter(Boolean).join(", ");
  };
  const card = hover ? byId.get(hover) : undefined;
  const cardPos = hover ? pos.get(hover) : undefined;
  const uses = (id: string) => inMap.filter((e) => e.from === id).length;
  const usedBy = (id: string) => inMap.filter((e) => e.to === id).length;
  const zoom = (f: number) => setView((v) => ({ k: Math.min(2.5, Math.max(0.25, v.k * f)), x: size.w / 2 - ((size.w / 2 - v.x) * Math.min(2.5, Math.max(0.25, v.k * f))) / v.k, y: size.h / 2 - ((size.h / 2 - v.y) * Math.min(2.5, Math.max(0.25, v.k * f))) / v.k }));
  const minX = nodes.length ? Math.min(...nodes.map((n) => n.x)) : 0;
  const maxX = nodes.length ? Math.max(...nodes.map((n) => n.x)) : 0;
  const minY = nodes.length ? Math.min(...nodes.map((n) => n.y)) : 0;

  return (
    <div ref={box} className={cn("map-bg relative touch-pan-y overflow-hidden rounded-md border border-line select-none", className)} onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp} onPointerCancel={() => (drag.current = null)}>
      <svg width={size.w} height={size.h} className="block" role="img" aria-label={label}>
        <defs>
          {(Object.keys(TONE) as Tone[]).map((t) => (
            // Sized in user space: a stroke-relative head grows with a heavy arrow and stacks into a blob.
            <marker key={t} id={`arrow-${t}`} viewBox="0 0 10 10" refX="9" refY="5" markerUnits="userSpaceOnUse" markerWidth="12" markerHeight="12" orient="auto-start-reverse">
              <path d="M0,0 L10,5 L0,10 z" fill={TONE[t]} />
            </marker>
          ))}
        </defs>
        <g transform={`translate(${view.x},${view.y}) scale(${view.k})`}>
          {drawn.map((e) => (
            <path key={e.key} d={e.d} fill="none" className="map-edge" stroke={TONE[e.tone]} strokeWidth={e.w * inv} strokeDasharray={e.dashed ? `${6 * inv} ${4 * inv}` : undefined} opacity={e.opacity} markerEnd={`url(#arrow-${e.tone})`} />
          ))}
          {drawn
            .filter((e) => e.label)
            .map((e) => (
              <g key={`l${e.key}`} transform={`translate(${e.mid.x},${e.mid.y}) scale(${inv})`}>
                <rect x={-(e.label!.length * 3.5 + 7)} y={-9} width={e.label!.length * 7 + 14} height={18} rx={9} fill="var(--pane)" stroke={TONE[e.tone]} />
                <text textAnchor="middle" dy={4} fontSize={11} fontWeight={600} fill={e.tone === "rest" ? "var(--mut)" : TONE[e.tone]} style={{ fontFamily: "var(--sans)" }}>
                  {e.label}
                </text>
              </g>
            ))}
          {!reach && nodes.length > 1 && inMap.length > 0 && (
            <>
              {/* The two ends of the reading direction, on the canvas, so it reads without the caption. */}
              <text x={minX} y={minY - 14} fontSize={11 * inv} fill="var(--dim)" style={{ fontFamily: "var(--sans)" }}>
                Uses the rest
              </text>
              {maxX > minX && (
                <text x={maxX + W} y={minY - 14} textAnchor="end" fontSize={11 * inv} fill="var(--dim)" style={{ fontFamily: "var(--sans)" }}>
                  The rest is built on these
                </text>
              )}
            </>
          )}
          {nodes.map((p) => {
            const n = byId.get(p.key);
            if (!n) return null;
            const isSel = selected === n.id;
            const dim = neighbours ? !neighbours.has(n.id) : false;
            const heat = n.heat ? Math.round(n.heat * 24) : 0;
            return (
              <foreignObject key={n.id} x={p.x} y={p.y} width={W} height={H} className="map-node overflow-visible" opacity={dim ? 0.35 : n.quiet ? 0.62 : 1}>
                <div
                  data-node
                  role="button"
                  tabIndex={0}
                  aria-pressed={isSel}
                  aria-label={`${n.title}: ${n.desc || "no description yet"}`}
                  onPointerEnter={() => setHover(n.id)}
                  onPointerLeave={() => setHover(null)}
                  onFocus={() => setHover(n.id)}
                  onBlur={() => setHover(null)}
                  onClick={() => onSelect?.(n.id)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      onSelect?.(n.id);
                    }
                  }}
                  className={cn(
                    "flex h-full cursor-pointer flex-col rounded-md border px-2.5 py-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-code",
                    isSel ? "border-tx bg-raise" : n.tone === "changed" ? "border-code bg-[color-mix(in_srgb,var(--code)_12%,var(--pane))]" : n.tone === "reached" || n.tone === "stale" ? "border-warn bg-pane" : "border-line bg-pane hover:border-mut",
                  )}
                  style={heat && !isSel ? { background: `color-mix(in srgb, var(--code) ${heat}%, var(--pane))` } : undefined}
                >
                  <div className="flex items-center gap-1.5">
                    <span className="truncate font-mono font-semibold text-tx" style={{ fontSize: small ? Math.min(30, 13 / view.k) : 12 * inv }}>
                      {n.title}
                    </span>
                    {n.live && (
                      <span className="ml-auto flex items-center" title={n.live}>
                        <LiveDot live className={small ? "size-[14px]" : undefined} />
                      </span>
                    )}
                  </div>
                  {!small && (
                    <p className={cn("mt-0.5 overflow-hidden leading-[1.3]", descLines === 1 ? "truncate" : "line-clamp-2", n.desc ? "text-mut" : "italic text-dim")} style={{ fontSize: 12 * inv }}>
                      {n.desc || "No description yet"}
                    </p>
                  )}
                  <p className={cn("mt-auto truncate", n.tone === "changed" ? "font-medium text-code" : n.tone === "reached" || n.tone === "stale" ? "text-warn" : "text-dim")} style={{ fontSize: small ? Math.min(24, 11 / view.k) : 11 * inv }}>
                    {!small && n.mark && <span className="font-semibold text-note">{n.mark}, </span>}
                    {small ? (n.short ?? n.foot) : footer(n)}
                  </p>
                </div>
              </foreignObject>
            );
          })}
        </g>
      </svg>
      {card && cardPos && (
        <div
          className="pointer-events-none absolute z-20 w-[300px] rounded-md border border-line bg-pane px-3 py-2.5 shadow-[0_6px_24px_rgb(0_0_0/0.18)]"
          style={{
            left: Math.max(8, Math.min(size.w - 308, cardPos.x * view.k + view.x)),
            top: (cardPos.y + H) * view.k + view.y + 8 > size.h - 140 ? Math.max(8, cardPos.y * view.k + view.y - 138) : (cardPos.y + H) * view.k + view.y + 8,
          }}
        >
          <p className="font-mono text-[12.5px] font-semibold text-tx">{card.title}</p>
          <p className={cn("mt-1 line-clamp-4 text-[13px] leading-[1.4]", card.desc ? "text-tx" : "italic text-mut")}>{card.desc || "No description yet"}</p>
          <p className="mt-1.5 text-[12px] text-mut">
            {[card.mark, card.foot, `imports ${uses(card.id)} ${unit}${uses(card.id) === 1 ? "" : "s"}, imported by ${usedBy(card.id)}`].filter(Boolean).join(". ")}.
          </p>
          {card.live && <p className="mt-1 text-[12px] text-agent">{card.live}</p>}
        </div>
      )}
      <div data-controls className="absolute bottom-2 right-2 flex gap-1">
        {[
          { label: "Zoom in", text: "+", f: () => zoom(1.2) },
          { label: "Zoom out", text: "−", f: () => zoom(1 / 1.2) },
          { label: "Fit to view", text: "Fit", f: fit },
        ].map((b) => (
          <button key={b.label} type="button" aria-label={b.label} title={b.label} onClick={b.f} className="h-[26px] min-w-[26px] rounded-md border border-line bg-pane px-1.5 text-[12px] font-medium text-mut hover:text-tx">
            {b.text}
          </button>
        ))}
      </div>
    </div>
  );
}
