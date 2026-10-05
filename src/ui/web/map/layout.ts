/**
 * Map layout: a balanced mind map (top-level branches split left and right of the root) or a
 * left-to-right tree. Pure: text width comes from an injected `measure`, so tests run without a DOM.
 */
import type { MapNode } from "./model.ts";

export type LayoutMode = "balanced" | "tree";
export type Measure = (text: string, font: string) => number;

export interface Box {
  node: MapNode;
  x: number;
  y: number;
  w: number;
  h: number;
  /** 1 grows right of its parent, -1 left. */
  dir: 1 | -1;
  depth: number;
  label: string;
  sub: string;
  padL: number;
  /** Small marks at the right end (doc, diagram, lock, stale). */
  glyphs: number;
}

export interface LayoutOptions {
  mode: LayoutMode;
  collapsed: ReadonlySet<string>;
  measure: Measure;
  subline: (n: MapNode) => string;
  glyphs: (n: MapNode) => number;
}

export const GAP_X = 54;
export const GAP_Y = 12;
export const FONT_STACK = "Inter, -apple-system, 'Segoe UI', system-ui, sans-serif";
const MAX_LABEL = 44;
export const GLYPH_W = 15;

/** Rough text width for when there is no canvas (tests, server rendering). */
export const estimateWidth: Measure = (text, font) => {
  const px = Number(/(\d+(?:\.\d+)?)px/.exec(font)?.[1] ?? 13);
  return text.length * px * 0.56;
};

let ctx: CanvasRenderingContext2D | null | undefined;
/** Canvas text width in the browser, the estimate elsewhere. */
export const canvasMeasure: Measure = (text, font) => {
  if (ctx === undefined) ctx = typeof document !== "undefined" && typeof document.createElement === "function" ? (document.createElement("canvas").getContext?.("2d") ?? null) : null;
  if (!ctx) return estimateWidth(text, font);
  ctx.font = font;
  return ctx.measureText(text).width;
};

function sizeOf(n: MapNode, o: LayoutOptions): Omit<Box, "x" | "y" | "dir" | "depth" | "node"> {
  const root = n.id === "root";
  const typed = n.kind !== "topic";
  const label = n.label.length > MAX_LABEL ? `${n.label.slice(0, MAX_LABEL - 1)}…` : n.label;
  const sub = root ? "" : o.subline(n);
  const glyphs = root ? 0 : o.glyphs(n);
  const lw = o.measure(label, `${root ? "700 16px" : "500 13px"} ${FONT_STACK}`);
  const sw = sub ? o.measure(sub, `400 11.5px ${FONT_STACK}`) : 0;
  const padL = root ? 20 : typed ? 30 : 16;
  const w = Math.ceil(Math.max(lw, sw) + padL + (root ? 20 : 14) + glyphs * GLYPH_W);
  return { label, sub, padL, glyphs, w, h: root ? 46 : sub ? 46 : 32 };
}

/** Boxes keyed by node id, root centred on the origin (balanced) or at the left edge (tree). */
export function layoutMap(root: MapNode, o: LayoutOptions): Map<string, Box> {
  const boxes = new Map<string, Box>();
  const sizes = new Map<string, ReturnType<typeof sizeOf>>();
  const spans = new Map<string, number>();
  const sz = (n: MapNode) => {
    let s = sizes.get(n.id);
    if (!s) sizes.set(n.id, (s = sizeOf(n, o)));
    return s;
  };
  const kids = (n: MapNode) => (n.id !== "root" && o.collapsed.has(n.id) ? [] : n.children);
  const span = (n: MapNode): number => {
    const hit = spans.get(n.id);
    if (hit !== undefined) return hit;
    const k = kids(n);
    const v = Math.max(sz(n).h, k.reduce((a, c) => a + span(c), 0) + Math.max(0, k.length - 1) * GAP_Y);
    spans.set(n.id, v);
    return v;
  };
  const stack = (list: MapNode[]) => list.reduce((a, c) => a + span(c), 0) + Math.max(0, list.length - 1) * GAP_Y;
  const place = (n: MapNode, x: number, top: number, dir: 1 | -1, depth: number) => {
    const s = sz(n);
    const total = span(n);
    boxes.set(n.id, { ...s, node: n, x: dir === 1 ? x : x - s.w, y: top + total / 2 - s.h / 2, dir, depth });
    const k = kids(n);
    let y = top + (total - stack(k)) / 2;
    const cx = dir === 1 ? x + s.w + GAP_X : x - s.w - GAP_X;
    for (const c of k) {
      place(c, cx, y, dir, depth + 1);
      y += span(c) + GAP_Y;
    }
  };

  const rs = sz(root);
  const top = root.children;
  let right = top;
  const left: MapNode[] = [];
  if (o.mode === "balanced" && top.length > 1) {
    // Fill the right side until it holds half the height, the rest go left.
    const total = stack(top);
    let acc = 0;
    right = [];
    for (const c of top) {
      if (acc < total / 2 || !right.length) {
        right.push(c);
        acc += span(c) + GAP_Y;
      } else left.push(c);
    }
  }
  const rx = o.mode === "balanced" ? -rs.w / 2 : 0;
  boxes.set("root", { ...rs, node: root, x: rx, y: -rs.h / 2, dir: 1, depth: 0 });
  let y = -stack(right) / 2;
  for (const c of right) {
    place(c, rx + rs.w + GAP_X, y, 1, 1);
    y += span(c) + GAP_Y;
  }
  y = -stack(left) / 2;
  for (const c of left) {
    place(c, rx - GAP_X, y, -1, 1);
    y += span(c) + GAP_Y;
  }
  return boxes;
}

export interface View {
  x: number;
  y: number;
  k: number;
}

/** The view that fits every box into a `width × height` stage, keeping clear of the given insets. */
export function fitView(boxes: Map<string, Box>, width: number, height: number, inset = { top: 64, bottom: 110, left: 30, right: 30 }): View | null {
  if (!boxes.size) return null;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const b of boxes.values()) {
    minX = Math.min(minX, b.x - 20);
    minY = Math.min(minY, b.y - 30);
    maxX = Math.max(maxX, b.x + b.w + 20);
    maxY = Math.max(maxY, b.y + b.h);
  }
  const w = Math.max(1, width - inset.left - inset.right);
  const h = Math.max(1, height - inset.top - inset.bottom);
  const k = Math.min(1.2, Math.max(0.25, Math.min(w / (maxX - minX), h / (maxY - minY))));
  return { k, x: inset.left + (w - (maxX - minX) * k) / 2 - minX * k, y: inset.top + (h - (maxY - minY) * k) / 2 - minY * k };
}

export type Direction = "left" | "right" | "up" | "down";

/** The node an arrow key moves the selection to, following the side each box grows on. */
export function neighbor(boxes: Map<string, Box>, parentOf: (id: string) => MapNode | undefined, id: string, dir: Direction): string | null {
  const b = boxes.get(id);
  if (!b) return null;
  const n = b.node;
  if (id === "root") {
    if (dir === "up" || dir === "down") return null;
    const side = [...boxes.values()].filter((x) => x.depth === 1 && x.dir === (dir === "left" ? -1 : 1));
    return side[0]?.node.id ?? null;
  }
  const parent = parentOf(id);
  const outward = (dir === "right" && b.dir === 1) || (dir === "left" && b.dir === -1);
  const inward = (dir === "left" && b.dir === 1) || (dir === "right" && b.dir === -1);
  if (inward) return parent?.id ?? null;
  if (outward) return n.children[0]?.id ?? null;
  if (!parent) return null;
  const sibs = parent.children.filter((c) => boxes.get(c.id)?.dir === b.dir);
  const i = sibs.findIndex((c) => c.id === id);
  return sibs[i + (dir === "up" ? -1 : 1)]?.id ?? null;
}
