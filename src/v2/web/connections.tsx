/** The connections diagram: the thing in focus, its neighbours in groups, and curves between the ones that are related. */
import { useCallback, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { Neighbourhood } from "./api.ts";
import { ago, cn, href, KIND, KindDot } from "./ui.tsx";

type Group = Neighbourhood["groups"][number];

const BAND_TONE: Record<Group["band"], string> = { knowledge: "var(--note)", code: "var(--code)", history: "var(--dim)", work: "var(--agent)" };
const CODE_KINDS = new Set(["file", "symbol", "area"]);

/** One neighbour as a row: what it is, its name, and how it relates to the thing in focus. */
export function NodeRow({ id, hood, group, dim, lit, onHover, dense }: { id: string; hood: Neighbourhood; group: Group; dim?: boolean; lit?: boolean; onHover?: (id: string | null) => void; dense?: boolean }) {
  const n = hood.nodes[id];
  if (!n) return null;
  const detail = [group.labels[id], n.kind === "commit" || n.kind === "session" ? ago(n.ts ?? 0) : "", n.kind === "symbol" || n.kind === "commit" || n.kind === "session" || n.kind === "note" ? n.sub : ""].filter(Boolean).join(", ");
  return (
    <a
      href={href.to(id)}
      data-node={id}
      onPointerEnter={() => onHover?.(id)}
      onPointerLeave={() => onHover?.(null)}
      onFocus={() => onHover?.(id)}
      onBlur={() => onHover?.(null)}
      className={cn("flex items-start gap-2 px-3 hover:bg-raise focus-visible:bg-raise", dense ? "py-[3px]" : "py-1", dim && "opacity-40", lit && "bg-raise")}
    >
      <KindDot kind={n.kind} className={cn("mt-[6px]", n.tone === "ok" && "live-pulse")} />
      <span className="min-w-0 flex-1">
        <span className={cn("block truncate leading-[1.35]", CODE_KINDS.has(n.kind) ? "font-mono text-[12px]" : "text-[12.5px]", n.tone === "warn" ? "text-warn" : n.tone === "bad" ? "text-bad" : "text-tx")}>{n.label}</span>
        {detail && <span className="block truncate text-[11.5px] leading-[1.3] text-dim">{detail}</span>}
      </span>
    </a>
  );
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
function useConnectors(box: RefObject<HTMLDivElement | null>, hood: Neighbourhood) {
  const [lines, setLines] = useState<Line[]>([]);
  const measure = useCallback(() => {
    const el = box.current;
    if (!el) return setLines([]);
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
      out.push({ key: `l:${l.from}>${l.to}>${l.rel}`, d, stroke: "var(--tx)", dashed: l.inferred, from: l.from, to: l.to });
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

function GroupBox({ g, hood, hover, setHover, onShowAll }: { g: Group; hood: Neighbourhood; hover: string | null; setHover: (id: string | null) => void; onShowAll: () => void }) {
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
    <div data-group={g.key} className="w-full min-w-0 rounded-md border border-line bg-pane">
      <div className="flex items-baseline gap-2 border-b border-line2 px-3 py-1.5">
        <h3 className="truncate text-[12.5px] font-semibold text-tx">{g.title}</h3>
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
      <div className="py-1">
        {g.ids.map((id) => (
          <NodeRow key={id} id={id} hood={hood} group={g} onHover={setHover} dim={!!hover && hover !== id && !!linked && !linked.has(id)} lit={hover === id || !!linked?.has(id)} />
        ))}
      </div>
    </div>
  );
}

/**
 * The thing in the middle and everything connected to it, placed by what it is: what was written
 * down above, history to the left, code to the right, agent work below.
 */
export function Connections({ hood, onShowAll }: { hood: Neighbourhood; onShowAll: () => void }) {
  const box = useRef<HTMLDivElement>(null);
  const [hover, setHover] = useState<string | null>(null);
  const lines = useConnectors(box, hood);
  const bands = (band: Group["band"]) => hood.groups.filter((g) => g.band === band);
  const f = hood.focus;
  return (
    <div>
      <div ref={box} className="relative min-w-0 [--connectors:on] max-[900px]:[--connectors:off]">
        <svg className="pointer-events-none absolute inset-0 h-full w-full overflow-visible" aria-hidden>
          {lines.map((l) => {
            const lit = hover && (l.from === hover || l.to === hover);
            // A link between two neighbours only means something next to the row it starts from, so it is drawn on hover.
            if (!l.group && !lit) return null;
            return <path key={l.key} d={l.d} fill="none" stroke={l.stroke} strokeWidth={lit ? 1.6 : 1.3} strokeDasharray={l.dashed ? "5 4" : undefined} opacity={l.group ? (hover ? 0.3 : 0.6) : 0.9} />;
          })}
        </svg>
        <div className="relative grid grid-cols-[minmax(0,1fr)_minmax(200px,280px)_minmax(0,1fr)] gap-x-14 gap-y-8 [grid-template-areas:'k_k_k'_'h_f_c'_'w_w_w'] max-[900px]:grid-cols-1 max-[900px]:gap-y-4 max-[900px]:[grid-template-areas:'f'_'k'_'c'_'h'_'w']">
          <div className="flex flex-wrap items-end justify-center gap-4 [grid-area:k]">
            {bands("knowledge").map((g) => (
              <div key={g.key} className="w-[300px] max-w-full">
                <GroupBox g={g} hood={hood} hover={hover} setHover={setHover} onShowAll={onShowAll} />
              </div>
            ))}
          </div>
          <div className="flex flex-col gap-4 [grid-area:h]">
            {bands("history").map((g) => (
              <GroupBox key={g.key} g={g} hood={hood} hover={hover} setHover={setHover} onShowAll={onShowAll} />
            ))}
          </div>
          <div data-focus className="self-center rounded-md border border-tx bg-raise px-3.5 py-3 [grid-area:f]">
            <div className="flex items-center gap-2 text-[11.5px] text-mut">
              <KindDot kind={f.kind} />
              {KIND[f.kind].label}
            </div>
            <p className={cn("mt-1 font-semibold leading-[1.35] text-tx", CODE_KINDS.has(f.kind) ? "break-all font-mono text-[12.5px]" : "text-[13px]")}>{f.label}</p>
            <p className="mt-1 text-[12px] leading-[1.4] text-mut">{f.sub}</p>
          </div>
          <div className="flex flex-col gap-4 [grid-area:c]">
            {bands("code").map((g) => (
              <GroupBox key={g.key} g={g} hood={hood} hover={hover} setHover={setHover} onShowAll={onShowAll} />
            ))}
          </div>
          <div className="flex flex-wrap items-start justify-center gap-4 [grid-area:w]">
            {bands("work").map((g) => (
              <div key={g.key} className="w-[340px] max-w-full">
                <GroupBox g={g} hood={hood} hover={hover} setHover={setHover} onShowAll={onShowAll} />
              </div>
            ))}
          </div>
        </div>
      </div>
      <p className="mt-5 max-w-[90ch] text-[12px] text-mut">
        Above: what was written down. Left: history. Right: code. Below: agent work. Each line joins the thing in the middle to one group; a dashed line is inferred, such as a session matched to the commits it probably made. Hover a row to see what else here it is connected to; select it to go there.
      </p>
    </div>
  );
}
