import { expect, test } from "bun:test";

// elkjs decides whether to export its main-thread worker by sniffing for `document`.
// A browser has one; Bun does not, so shim it to exercise the same path the app takes.
(globalThis as { document?: unknown }).document ??= {};

import { layoutFlow } from "./layout.ts";
import { toReactFlow } from "./view.ts";
import type { FlowView } from "@/lib/api";

const nested: FlowView = {
  epoch: 1, lens: "architecture", seed: null, truncated: false,
  nodes: [
    { id: "mod:a", kind: "module", label: "a", metrics: { degree: 1, files: 1 }, flags: [] },
    { id: "mod:b", kind: "module", label: "b", metrics: { degree: 1, files: 1 }, flags: [] },
    { id: "file:a/one.ts", kind: "file", label: "one.ts", parent: "mod:a", metrics: { degree: 1 }, flags: [] },
    { id: "file:b/two.ts", kind: "file", label: "two.ts", parent: "mod:b", metrics: { degree: 1 }, flags: [] },
  ],
  edges: [{ id: "e1", source: "file:a/one.ts", target: "file:b/two.ts", kind: "imports", count: 1, confidence: 1, flags: [] }],
  layout: { direction: "RIGHT", grouped: true },
};

const staged: FlowView = {
  epoch: 1, lens: "feature", seed: null, truncated: false,
  nodes: [0, 1, 2].map((stage) => ({
    id: `sym:@s${stage}`, kind: "symbol" as const, label: `s${stage}`, stage,
    metrics: { degree: 1 }, flags: stage === 0 ? (["entry"] as const).slice() : [],
  })),
  edges: [
    { id: "a", source: "sym:@s0", target: "sym:@s1", kind: "calls", count: 1, confidence: 1, flags: [] },
    { id: "b", source: "sym:@s1", target: "sym:@s2", kind: "calls", count: 1, confidence: 1, flags: [] },
  ],
  layout: { direction: "RIGHT", grouped: false },
};

test("ELK sizes containers around their children and keeps child coordinates parent-relative", async () => {
  const { nodes, edges } = toReactFlow(nested);
  const laid = await layoutFlow(nodes, edges, "RIGHT");

  const parent = laid.find((n) => n.id === "mod:a")!;
  const child = laid.find((n) => n.id === "file:a/one.ts")!;

  // The container grew past its placeholder size to hold the child.
  expect(parent.width).toBeGreaterThan(0);
  expect(parent.height).toBeGreaterThanOrEqual(child.height);
  // xyflow expects child positions relative to the parent, so they stay small and non-negative.
  expect(child.position.x).toBeGreaterThanOrEqual(0);
  expect(child.position.y).toBeGreaterThanOrEqual(0);
  expect(child.position.x).toBeLessThan(parent.width);
});

test("a staged lens lays entry points left of what they call", async () => {
  const { nodes, edges } = toReactFlow(staged);
  const laid = await layoutFlow(nodes, edges, "RIGHT");
  const x = (id: string) => laid.find((n) => n.id === id)!.position.x;

  expect(x("sym:@s0")).toBeLessThan(x("sym:@s1"));
  expect(x("sym:@s1")).toBeLessThan(x("sym:@s2"));
});

test("laying out an empty view is a no-op", async () => {
  expect(await layoutFlow([], [], "RIGHT")).toEqual([]);
});
