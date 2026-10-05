/**
 * The map itself: one SVG of boxes and curved links with pan (drag, wheel), zoom (pinch, ⌘-wheel),
 * fit and reveal. The view lives in a ref and is written straight to the viewport transform, so
 * panning never re-renders the nodes; the parent drives it through the imperative handle.
 */
import { useEffect, useImperativeHandle, useRef, useState, type ReactNode, type Ref } from "react";
import { canvasMeasure, fitView, FONT_STACK, GLYPH_W, type Box, type View } from "./layout";
import { branchColor, colorOf, countAll, KIND, SETTLED, type MapNode, type TreeIndex } from "./model";
import { ICON_PATH } from "./ui";

export interface CanvasHandle {
  fit: (animate?: boolean) => void;
  reveal: (id: string, force?: boolean) => void;
  zoomBy: (f: number) => void;
  startEdit: (id: string) => void;
}

export interface NodeMarks {
  selected: string;
  context: ReadonlySet<string>;
  /** Nodes outside the active lens. */
  dimmed: (n: MapNode) => boolean;
  pending: ReadonlySet<string>;
  steps: Map<string, { n: number; status: string }>;
  branches: Map<string, { n: number; running: number }>;
  edited: (n: MapNode) => boolean;
  stale: Map<string, "changed" | "dangling">;
  reading: ReadonlySet<string>;
  fresh: ReadonlySet<string>;
  added: ReadonlySet<string>;
  collapsed: ReadonlySet<string>;
}

export interface Marker {
  node: string;
  live: boolean;
  why: string;
}

interface Props {
  boxes: Map<string, Box>;
  tree: TreeIndex;
  marks: NodeMarks;
  marker: Marker | null;
  trail: string[];
  /** Space the overlays take, kept clear when fitting. */
  inset: { top: number; bottom: number; left: number; right: number };
  onSelect: (id: string, add: boolean) => void;
  onToggleFold: (id: string) => void;
  onRename: (id: string, label: string) => void;
  onPan: () => void;
  ref?: Ref<CanvasHandle>;
  children?: ReactNode;
}

const reducedMotion = () => typeof matchMedia !== "undefined" && matchMedia("(prefers-reduced-motion: reduce)").matches;
const WHY: Record<string, string> = { read: "reading", edit: "editing", focus: "working here", reading: "reading", editing: "editing", attached: "wrote this" };

/** The nearest box on screen for a node hidden under a folded ancestor. */
function visibleAncestor(boxes: Map<string, Box>, tree: TreeIndex, id: string): string | undefined {
  for (let n = tree.byId.get(id); n; n = tree.parent.get(n.id)) if (boxes.has(n.id)) return n.id;
  return undefined;
}

function NodeBox({ b, tree, marks }: { b: Box; tree: TreeIndex; marks: NodeMarks }) {
  const n = b.node;
  const id = n.id;
  const root = id === "root";
  const kind = n.kind;
  const color = root ? "var(--tx)" : colorOf(tree, n);
  const cls = ["map-node"];
  if (!root && marks.dimmed(n)) cls.push("dim");
  if (kind === "idea" && n.status === "rejected") cls.push("rejected");
  if (n.flags.includes("suggested")) cls.push("faint");
  if (marks.reading.has(id)) cls.push("reading");
  if (marks.pending.has(id)) cls.push("pending");
  if (marks.fresh.has(id)) cls.push("fresh");
  const selected = id === marks.selected;
  const inContext = !selected && marks.context.has(id);
  const open = (kind === "idea" && n.status === "proposed") || (kind === "decision" && n.status === "open") || n.flags.includes("suggested");
  const fill = root ? "var(--tx)" : kind === "topic" ? "var(--panel)" : `color-mix(in srgb, ${color} var(--m-tint), var(--panel))`;
  const stroke = selected || inContext ? "var(--tx)" : marks.added.has(id) ? "var(--acc)" : root ? "var(--tx)" : kind === "topic" ? "var(--line)" : color;
  const textY = b.sub ? 16 : b.h / 2;
  const step = marks.steps.get(id);
  const bc = marks.branches.get(id);
  const folded = marks.collapsed.has(id);
  const stale = marks.stale.get(id);
  const lock = n.flags.includes("frozen") ? "frozen" : n.flags.includes("ask-first") ? "ask-first" : null;
  const glyphs: { key: string; title: string; el: ReactNode }[] = [];
  if (n.doc) glyphs.push({ key: "doc", title: "Has an explanation", el: <text textAnchor="middle" style={{ fontSize: 11, fill: "var(--dim)" }}>¶</text> });
  if (n.mermaid) glyphs.push({ key: "dia", title: "Has a diagram", el: <text textAnchor="middle" style={{ fontSize: 11, fill: "var(--dim)" }}>◇</text> });
  if (lock)
    glyphs.push({
      key: "lock",
      title: lock === "frozen" ? "Frozen: agents may not edit its code" : "Ask first: agents ask before editing its code",
      el: (
        <g transform="translate(-5.5,-6)" style={{ color: "var(--m-decision)" }}>
          <path d="M3.5 5.5V4a2.5 2.5 0 0 1 5 0v1.5" fill="none" stroke="currentColor" strokeWidth="1.3" />
          <rect x="2" y="5.5" width="8" height="5.5" rx="1.2" fill={lock === "frozen" ? "currentColor" : "none"} stroke="currentColor" strokeWidth="1.2" />
        </g>
      ),
    });
  if (stale) glyphs.push({ key: "stale", title: stale === "dangling" ? "An anchor no longer exists" : "Anchored code changed since the note was written", el: <text textAnchor="middle" style={{ fontSize: 13, fontWeight: 700, fill: "var(--warn)" }}>~</text> });
  const gx0 = b.w - 12 - (glyphs.length - 1) * GLYPH_W;

  return (
    <g className={cls.join(" ")} transform={`translate(${b.x},${b.y})`} data-id={id} role="button" aria-label={`${KIND[kind].name}: ${n.label}`} aria-pressed={selected}>
      <rect className="map-ping" x={-3} y={-3} width={b.w + 6} height={b.h + 6} rx={10} />
      <rect
        className="map-box"
        width={b.w}
        height={b.h}
        rx={root ? 23 : 7}
        strokeWidth={selected ? 2 : inContext ? 1.5 : 1}
        strokeDasharray={inContext ? "4 3" : open ? "4 3" : undefined}
        style={{ fill, stroke }}
      />
      {kind === "topic" && !root && <rect x={b.dir === 1 ? 0 : b.w - 4} y={0} width={4} height={b.h} rx={2} style={{ fill: color }} />}
      {kind !== "topic" && (
        <g transform={`translate(15,${textY})`}>
          <path d={ICON_PATH[kind]} strokeWidth={1.5} strokeLinejoin="round" style={{ fill: n.status === SETTLED[kind] ? color : "var(--panel)", stroke: color }}>
            <title>{`${KIND[kind].name}${n.status ? ` (${n.status})` : ""}`}</title>
          </path>
          {kind === "task" && n.status === "done" && <path d="M-2.2,0 L-.5,1.8 L2.4,-1.8" fill="none" strokeWidth={1.4} style={{ stroke: "var(--panel)" }} />}
        </g>
      )}
      <text className="map-label" x={b.padL} y={textY} style={root ? { fontSize: 16, fontWeight: 700, fill: "var(--bg)" } : { fontSize: 13, fontWeight: 500 }}>
        {b.label}
      </text>
      {b.sub && (
        <text x={b.padL} y={32} style={{ fontSize: 11.5, fill: kind === "decision" && n.status === "decided" ? color : "var(--mut)" }}>
          {b.sub}
        </text>
      )}
      {glyphs.map((g, i) => (
        <g key={g.key} transform={`translate(${gx0 + i * GLYPH_W},${textY})`}>
          <title>{g.title}</title>
          {g.el}
        </g>
      ))}
      {step && (
        <g transform={`translate(${b.dir === 1 ? -2 : b.w + 2},-2)`}>
          <title>{`Plan step ${step.n} (${step.status.replace("_", " ")})`}</title>
          <circle
            r={8}
            strokeWidth={1.5}
            style={{
              fill: step.status === "pending" ? "var(--panel)" : step.status === "completed" ? "var(--m-done)" : "var(--acc)",
              stroke: step.status === "completed" ? "var(--m-done)" : step.status === "in_progress" ? "var(--acc)" : "var(--mut)",
            }}
          />
          <text y={0.5} textAnchor="middle" style={{ fontSize: 10, fontWeight: 700, fill: step.status === "pending" ? "var(--mut)" : "var(--panel)" }}>
            {step.n}
          </text>
        </g>
      )}
      {bc && (
        <text
          x={b.dir === 1 ? b.w + (n.children.length && !root ? 26 : 8) : -(n.children.length && !root ? 26 : 8)}
          y={b.h / 2}
          textAnchor={b.dir === 1 ? "start" : "end"}
          style={{ fontSize: 11, fontWeight: 600, fill: bc.running ? "var(--acc)" : "var(--mut)" }}
        >
          <title>{`${bc.n} branch${bc.n > 1 ? "es" : ""}${bc.running ? `, ${bc.running} running` : ""}`}</title>⑂{bc.n}
        </text>
      )}
      {!root && marks.edited(n) && (
        <circle cx={b.dir === 1 ? b.w - 2 : 2} cy={2} r={4} style={{ fill: "var(--acc)" }}>
          <title>Edited by the agent recently</title>
        </circle>
      )}
      {n.children.length > 0 && !root && (
        <g data-toggle={id} transform={`translate(${b.dir === 1 ? b.w + 10 : -10},${b.h / 2})`} className="cursor-pointer">
          <title>{folded ? `Show ${countAll(n)} inside` : "Fold"}</title>
          <circle r={8.5} strokeWidth={1.25} style={{ stroke: color, fill: folded ? color : "var(--panel)" }} />
          <text y={0.5} textAnchor="middle" style={{ fontSize: 10.5, fontWeight: 700, fill: folded ? "var(--panel)" : color }}>
            {folded ? String(countAll(n)) : "−"}
          </text>
        </g>
      )}
    </g>
  );
}

export function MapCanvas({ boxes, tree, marks, marker, trail, inset, onSelect, onToggleFold, onRename, onPan, ref, children }: Props) {
  const stage = useRef<HTMLDivElement>(null);
  const viewport = useRef<SVGGElement>(null);
  const view = useRef<View>({ x: 0, y: 0, k: 1 });
  const anim = useRef(0);
  const [editing, setEditing] = useState<{ id: string; label: string; style: React.CSSProperties } | null>(null);
  const latest = useRef({ boxes, inset, onPan });
  latest.current = { boxes, inset, onPan };

  const apply = () => viewport.current?.setAttribute("transform", `translate(${view.current.x},${view.current.y}) scale(${view.current.k})`);
  const animateTo = (target: View) => {
    cancelAnimationFrame(anim.current);
    if (reducedMotion()) {
      view.current = target;
      apply();
      return;
    }
    const from = { ...view.current };
    const t0 = performance.now();
    const step = (t: number) => {
      const p = Math.min(1, (t - t0) / 380);
      const e = 1 - Math.pow(1 - p, 3);
      view.current = { x: from.x + (target.x - from.x) * e, y: from.y + (target.y - from.y) * e, k: from.k + (target.k - from.k) * e };
      apply();
      if (p < 1) anim.current = requestAnimationFrame(step);
    };
    anim.current = requestAnimationFrame(step);
  };
  const rect = () => stage.current?.getBoundingClientRect() ?? { width: 800, height: 600, left: 0, top: 0 };

  useImperativeHandle(ref, () => ({
    fit(animate = true) {
      const r = rect();
      const v = fitView(latest.current.boxes, r.width, r.height, latest.current.inset);
      if (!v) return;
      if (animate) animateTo(v);
      else {
        view.current = v;
        apply();
      }
    },
    reveal(id, force = false) {
      const b = latest.current.boxes.get(id);
      if (!b) return;
      const r = rect();
      const { k, x, y } = view.current;
      const sx = b.x * k + x;
      const sy = b.y * k + y;
      const { top, bottom } = latest.current.inset;
      if (force || sx < 40 || sx + b.w * k > r.width - 40 || sy < top || sy + b.h * k > r.height - bottom)
        animateTo({ k, x: r.width / 2 - (b.x + b.w / 2) * k, y: (r.height + top - bottom) / 2 - (b.y + b.h / 2) * k });
    },
    zoomBy(f) {
      const r = rect();
      const mx = r.width / 2;
      const my = r.height / 2;
      const v = view.current;
      const k = Math.min(2.5, Math.max(0.2, v.k * f));
      animateTo({ k, x: mx - (mx - v.x) * (k / v.k), y: my - (my - v.y) * (k / v.k) });
    },
    startEdit(id) {
      const b = latest.current.boxes.get(id);
      if (!b || id === "root") return;
      const { k, x, y } = view.current;
      setEditing({
        id,
        label: b.node.label,
        style: { left: b.x * k + x - 2, top: b.y * k + y - 2, width: Math.max(200, b.w * k + 40), height: Math.max(32, b.h * k) + 4 },
      });
    },
  }));

  // Wheel: scroll pans, pinch or ⌘-scroll zooms around the pointer. Non-passive so the page does not scroll.
  useEffect(() => {
    const el = stage.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if ((e.target as Element).closest("[data-overlay]")) return;
      e.preventDefault();
      cancelAnimationFrame(anim.current);
      const r = el.getBoundingClientRect();
      const mx = e.clientX - r.left;
      const my = e.clientY - r.top;
      const v = view.current;
      if (e.ctrlKey || e.metaKey) {
        const k = Math.min(2.5, Math.max(0.2, v.k * Math.exp(-e.deltaY * 0.01)));
        view.current = { k, x: mx - (mx - v.x) * (k / v.k), y: my - (my - v.y) * (k / v.k) };
      } else {
        view.current = { ...v, x: v.x - e.deltaX, y: v.y - e.deltaY };
        latest.current.onPan();
      }
      apply();
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);

  useEffect(apply);

  const drag = useRef<{ x: number; y: number; vx: number; vy: number; moved: boolean } | null>(null);

  const links: ReactNode[] = [];
  for (const [id, b] of boxes) {
    const parent = tree.parent.get(id);
    const p = parent && boxes.get(parent.id);
    if (!p) continue;
    const x1 = b.dir === 1 ? p.x + p.w : p.x;
    const y1 = p.y + p.h / 2;
    const x2 = b.dir === 1 ? b.x : b.x + b.w;
    const y2 = b.y + b.h / 2;
    const mx = (x1 + x2) / 2;
    links.push(
      <path
        key={id}
        d={`M${x1},${y1} C${mx},${y1} ${mx},${y2} ${x2},${y2}`}
        fill="none"
        opacity={0.6}
        strokeWidth={Math.max(1.1, 2.6 - b.depth * 0.45)}
        style={{ stroke: branchColor(tree, id) }}
      />,
    );
  }

  // Trail: oldest to newest, collapsed onto what is visible.
  const pts = trail
    .map((id) => visibleAncestor(boxes, tree, id))
    .filter((id, i, a): id is string => !!id && id !== a[i - 1])
    .map((id) => boxes.get(id)!)
    .filter(Boolean);
  const centre = (b: Box) => [b.x + b.w / 2, b.y + b.h / 2] as const;
  const markerId = marker ? visibleAncestor(boxes, tree, marker.node) : undefined;
  const mb = markerId ? boxes.get(markerId) : undefined;
  const flagText = marker ? (marker.live ? `Claude · ${WHY[marker.why] ?? "here"}` : "Claude was here") : "";
  const flagW = flagText ? canvasMeasure(flagText, `600 10.5px ${FONT_STACK}`) + 14 : 0;

  return (
    <div
      ref={stage}
      tabIndex={0}
      aria-label="Mind map"
      className="map-stage relative h-full min-h-0 overflow-hidden outline-none"
      onPointerDown={(e) => {
        if ((e.target as Element).closest(".map-node, [data-overlay], input")) return;
        drag.current = { x: e.clientX, y: e.clientY, vx: view.current.x, vy: view.current.y, moved: false };
        e.currentTarget.setPointerCapture(e.pointerId);
      }}
      onPointerMove={(e) => {
        const d = drag.current;
        if (!d) return;
        if (!d.moved && Math.hypot(e.clientX - d.x, e.clientY - d.y) > 3) {
          d.moved = true;
          e.currentTarget.classList.add("dragging");
          cancelAnimationFrame(anim.current);
          onPan();
        }
        if (d.moved) {
          view.current = { ...view.current, x: d.vx + e.clientX - d.x, y: d.vy + e.clientY - d.y };
          apply();
        }
      }}
      onPointerUp={(e) => {
        drag.current = null;
        e.currentTarget.classList.remove("dragging");
      }}
    >
      <svg
        className="relative z-[1] block size-full select-none"
        role="tree"
        aria-label="Map topics"
        onClick={(e) => {
          const t = e.target as Element;
          const toggle = t.closest("[data-toggle]");
          if (toggle) return onToggleFold(toggle.getAttribute("data-toggle")!);
          const node = t.closest(".map-node");
          if (node) onSelect(node.getAttribute("data-id")!, e.shiftKey || e.metaKey);
        }}
        onDoubleClick={(e) => {
          const node = (e.target as Element).closest(".map-node");
          const id = node?.getAttribute("data-id");
          if (id && id !== "root") {
            const b = boxes.get(id);
            if (!b) return;
            const { k, x, y } = view.current;
            setEditing({ id, label: b.node.label, style: { left: b.x * k + x - 2, top: b.y * k + y - 2, width: Math.max(200, b.w * k + 40), height: Math.max(32, b.h * k) + 4 } });
          }
        }}
      >
        <g ref={viewport}>
          <g>{links}</g>
          <g>
            {pts.length > 1 && (
              <>
                <path className="map-trail" d={pts.map((b, i) => `${i ? "L" : "M"}${centre(b).join(",")}`).join(" ")} />
                {pts.slice(0, -1).map((b, i) => (
                  <circle key={i} cx={centre(b)[0]} cy={centre(b)[1]} r={3} opacity={0.4} style={{ fill: "var(--acc)" }} />
                ))}
              </>
            )}
          </g>
          <g>
            {[...boxes.values()].map((b) => (
              <NodeBox key={b.node.id} b={b} tree={tree} marks={marks} />
            ))}
          </g>
          {mb && marker && (
            <g className={`map-marker pointer-events-none ${marker.live ? "live" : "idle"}`} transform={`translate(${mb.x},${mb.y})`}>
              <rect className="map-halo" x={-5} y={-5} width={mb.w + 10} height={mb.h + 10} rx={11} />
              {/* The flag rides on the top edge, clear of a plan-step badge in the corner. */}
              <g transform={`translate(${mb.dir === 1 ? (marks.steps.has(mb.node.id) ? 14 : 10) : mb.w - (marks.steps.has(mb.node.id) ? 14 : 10) - flagW},-13)`}>
                <rect width={flagW} height={16} rx={4} style={{ fill: "var(--acc)" }} />
                <text x={7} y={8.5} style={{ fill: "var(--on-acc)", fontSize: 10.5, fontWeight: 600, dominantBaseline: "central", fontFamily: "var(--sans)" }}>
                  {flagText}
                </text>
              </g>
            </g>
          )}
        </g>
      </svg>
      {editing && (
        <input
          autoFocus
          defaultValue={editing.label}
          aria-label="Topic label"
          className="absolute z-[5] rounded-md border-2 border-tx bg-panel px-2.5 text-[13px] font-medium text-tx shadow-lg outline-none"
          style={editing.style}
          onFocus={(e) => e.currentTarget.select()}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === "Enter") e.currentTarget.blur();
            if (e.key === "Escape") {
              e.currentTarget.value = editing.label;
              e.currentTarget.blur();
            }
          }}
          onBlur={(e) => {
            const label = e.currentTarget.value.trim();
            const { id, label: was } = editing;
            setEditing(null);
            stage.current?.focus({ preventScroll: true });
            if (label && label !== was) onRename(id, label);
          }}
        />
      )}
      {children}
    </div>
  );
}
