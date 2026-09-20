import { expect, test } from "bun:test";
import type { FlowView } from "@/lib/api";
import { toReactFlow } from "./view.ts";

const view: FlowView = {
  epoch: 4,
  lens: "architecture",
  seed: null,
  truncated: false,
  nodes: [
    { id: "mod:src/a", kind: "module", label: "src/a", sub: "2 files", metrics: { degree: 3, files: 2 }, flags: ["cycle"] },
    { id: "file:src/a/one.ts", kind: "file", label: "one.ts", parent: "mod:src/a", path: "src/a/one.ts", metrics: { degree: 1 }, flags: [] },
    { id: "sym:@beta", kind: "symbol", symbolKind: "function", label: "beta", handle: "@beta", path: "src/b.ts", line: 2, stage: 1, metrics: { degree: 2 }, flags: ["entry"] },
  ],
  edges: [
    { id: "a->b", source: "mod:src/a", target: "sym:@beta", kind: "imports", count: 4, confidence: 1, flags: ["cycle"] },
    { id: "b->a", source: "sym:@beta", target: "file:src/a/one.ts", kind: "calls", count: 1, confidence: 0.5, flags: [] },
  ],
  layout: { direction: "RIGHT", grouped: true },
};

test("toReactFlow maps containment, node types and edge styling", () => {
  const { nodes, edges } = toReactFlow(view);

  const child = nodes.find((n) => n.id === "file:src/a/one.ts")!;
  expect(child.parentId).toBe("mod:src/a");
  expect(child.extent).toBe("parent");
  expect(child.type).toBe("file");

  const module = nodes.find((n) => n.id === "mod:src/a")!;
  expect(module.parentId).toBeUndefined();
  expect(module.data.flags).toContain("cycle");

  // The original FlowNode travels on the node, so the inspector reads real data.
  expect(nodes.find((n) => n.id === "sym:@beta")!.data.handle).toBe("@beta");

  const cycle = edges.find((e) => e.id === "a->b")!;
  expect(cycle.animated).toBe(false);
  expect(cycle.label).toBe("4");
  expect(cycle.style?.stroke).toBe("var(--bad)");

  // Low confidence must read as uncertain.
  expect(edges.find((e) => e.id === "b->a")!.style?.strokeDasharray).toBeTruthy();
});

test("toReactFlow is stable for the same view", () => {
  expect(toReactFlow(view)).toEqual(toReactFlow(view));
});
