import { expect, test } from "bun:test";
import { estimateWidth, fitView, layoutMap, neighbor, type Box, type LayoutOptions } from "./layout.ts";
import { indexTree, subline, type MapNode } from "./model.ts";

let seq = 0;
const node = (label: string, children: MapNode[] = [], over: Partial<MapNode> = {}): MapNode => ({
  id: over.id ?? `n${++seq}`,
  parent: null,
  label,
  kind: "topic",
  status: "",
  note: "",
  options: [],
  chosen: "",
  flags: [],
  ownerAgent: "",
  createdBy: "agent",
  doc: "",
  mermaid: "",
  proposedNote: "",
  anchors: [],
  ...over,
  children,
});

const tree = node("project", [
  node("auth", [node("login", [], { id: "login" }), node("store")], { id: "auth" }),
  node("billing", [node("invoices")], { id: "billing" }),
  node("ui", [node("button"), node("form")], { id: "ui" }),
  node("cli", [], { id: "cli" }),
], { id: "root" });

const opts = (over: Partial<LayoutOptions> = {}): LayoutOptions => ({ mode: "balanced", collapsed: new Set(), measure: estimateWidth, subline, glyphs: () => 0, ...over });

const overlaps = (a: Box, b: Box) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

test("the balanced layout splits top-level branches across both sides of a centred root", () => {
  const boxes = layoutMap(tree, opts());
  const root = boxes.get("root")!;
  expect(root.x + root.w / 2).toBeCloseTo(0);
  const sides = tree.children.map((c) => boxes.get(c.id)!.dir);
  expect(sides).toContain(1);
  expect(sides).toContain(-1);
  // Children grow away from the root on their branch's side.
  expect(boxes.get("login")!.x).toBeGreaterThan(boxes.get("auth")!.x);
  for (const c of tree.children) {
    const b = boxes.get(c.id)!;
    if (b.dir === -1) expect(b.x + b.w).toBeLessThan(root.x);
  }
});

test("the tree layout puts every branch right of the root, and no two boxes overlap", () => {
  const boxes = layoutMap(tree, opts({ mode: "tree" }));
  expect([...boxes.values()].every((b) => b.dir === 1)).toBe(true);
  expect(boxes.get("root")!.x).toBe(0);
  const all = [...boxes.values()];
  for (let i = 0; i < all.length; i++) for (let j = i + 1; j < all.length; j++) expect(overlaps(all[i]!, all[j]!)).toBe(false);
});

test("a collapsed node hides its subtree; typed nodes get a status line and glyph room", () => {
  const boxes = layoutMap(tree, opts({ collapsed: new Set(["auth"]) }));
  expect(boxes.has("auth")).toBe(true);
  expect(boxes.has("login")).toBe(false);

  const decision = node("Session storage", [], { id: "d", kind: "decision", status: "open", options: [{ label: "Cookie" }, { label: "Redis" }] });
  const plain = layoutMap(node("p", [decision], { id: "root" }), opts()).get("d")!;
  const marked = layoutMap(node("p", [decision], { id: "root" }), opts({ glyphs: () => 2 })).get("d")!;
  expect(plain.sub).toBe("2 options, your call");
  expect(plain.h).toBeGreaterThan(32);
  expect(marked.w - plain.w).toBe(30);
});

test("fitView centres the map inside the stage's free area", () => {
  const boxes = layoutMap(tree, opts());
  const v = fitView(boxes, 1000, 700, { top: 60, bottom: 100, left: 30, right: 30 })!;
  const xs = [...boxes.values()].flatMap((b) => [b.x * v.k + v.x, (b.x + b.w) * v.k + v.x]);
  expect(Math.min(...xs)).toBeGreaterThanOrEqual(30);
  expect(Math.max(...xs)).toBeLessThanOrEqual(970);
  expect(fitView(new Map(), 100, 100)).toBeNull();
});

test("arrow keys follow each box's side: outward to a child, inward to the parent, up and down among siblings", () => {
  const boxes = layoutMap(tree, opts({ mode: "tree" }));
  const t = indexTree(tree);
  const parentOf = (id: string) => t.parent.get(id);
  expect(neighbor(boxes, parentOf, "root", "right")).toBe("auth");
  expect(neighbor(boxes, parentOf, "auth", "right")).toBe("login");
  expect(neighbor(boxes, parentOf, "login", "left")).toBe("auth");
  expect(neighbor(boxes, parentOf, "auth", "down")).toBe("billing");
  expect(neighbor(boxes, parentOf, "auth", "up")).toBeNull();
  expect(neighbor(boxes, parentOf, "cli", "right")).toBeNull();
});
