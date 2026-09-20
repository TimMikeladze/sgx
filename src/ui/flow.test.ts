import { expect, test } from "bun:test";
import { makeTempRepo } from "../../test/helpers/repo.ts";
import { openGraph } from "../db/graph.ts";
import { indexRepo } from "../index/indexer.ts";
import { flowView } from "./flow.ts";

/** Two modules that import each other, plus a third that only consumes. */
async function cycleRepo() {
  const repo = await makeTempRepo();
  await repo.write("src/a/one.ts", 'import { two } from "../b/two"; export function one() { return two(); }');
  await repo.write("src/b/two.ts", 'import { one } from "../a/one"; export function two() { return one(); }');
  await repo.write("src/c/three.ts", 'import { two } from "../b/two"; export function three() { return two(); }');
  return repo;
}

test("architecture lens collapses modules and lifts imports to the visible level", async () => {
  const repo = await cycleRepo();
  try {
    const graph = openGraph(repo.root);
    try {
      await indexRepo(graph);
      const view = flowView(graph, { lens: "architecture" });

      expect(view.lens).toBe("architecture");
      expect(view.layout).toEqual({ direction: "RIGHT", grouped: true });

      const ids = view.nodes.map((n) => n.id);
      expect(ids).toContain("mod:src/a");
      expect(ids).toContain("mod:src/b");
      expect(ids).toContain("mod:src/c");
      // Nothing is expanded, so no file nodes and no parents.
      expect(view.nodes.every((n) => n.kind === "module")).toBe(true);
      expect(view.nodes.every((n) => n.parent === undefined)).toBe(true);

      const a = view.nodes.find((n) => n.id === "mod:src/a")!;
      expect(a.flags).toContain("collapsed");
      expect(a.flags).toContain("cycle");
      expect(a.metrics.files).toBe(1);

      const c = view.nodes.find((n) => n.id === "mod:src/c")!;
      expect(c.flags).not.toContain("cycle");

      const ab = view.edges.find((e) => e.source === "mod:src/a" && e.target === "mod:src/b")!;
      expect(ab.kind).toBe("imports");
      expect(ab.count).toBeGreaterThan(0);
      expect(ab.flags).toContain("cycle");

      const cb = view.edges.find((e) => e.source === "mod:src/c" && e.target === "mod:src/b")!;
      expect(cb.flags).not.toContain("cycle");

      expect(flowView(graph, { lens: "architecture" })).toEqual(view);
    } finally { graph.close(); }
  } finally { await repo.cleanup(); }
});

test("expanding a module reveals its files and drops edges to file level", async () => {
  const repo = await cycleRepo();
  try {
    const graph = openGraph(repo.root);
    try {
      await indexRepo(graph);
      const view = flowView(graph, { lens: "architecture", expand: ["src/a", "src/b"] });

      const one = view.nodes.find((n) => n.id === "file:src/a/one.ts")!;
      expect(one.kind).toBe("file");
      expect(one.parent).toBe("mod:src/a");
      expect(view.nodes.find((n) => n.id === "mod:src/a")!.flags).not.toContain("collapsed");

      // Both ends expanded: the edge lands file to file.
      expect(view.edges.some((e) => e.source === "file:src/a/one.ts" && e.target === "file:src/b/two.ts")).toBe(true);
      // src/c stayed collapsed, so its edge stays lifted to the module box.
      expect(view.edges.some((e) => e.source === "mod:src/c" && e.target === "file:src/b/two.ts")).toBe(true);
      expect(view.nodes.some((n) => n.id === "file:src/c/three.ts")).toBe(false);
    } finally { graph.close(); }
  } finally { await repo.cleanup(); }
});

test("an unknown lens is rejected", async () => {
  const repo = await cycleRepo();
  try {
    const graph = openGraph(repo.root);
    try {
      await indexRepo(graph);
      expect(() => flowView(graph, { lens: "nope" as never })).toThrow(/unknown lens/);
    } finally { graph.close(); }
  } finally { await repo.cleanup(); }
});
