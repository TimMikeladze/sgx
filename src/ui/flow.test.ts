import { expect, test } from "bun:test";
import { copyFixture, makeTempRepo } from "../../test/helpers/repo.ts";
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

test("feature lens stages framework routes and bridges them into their handlers", async () => {
  const repo = await copyFixture("flavors");
  try {
    const graph = openGraph(repo.root);
    try {
      await indexRepo(graph);
      const view = flowView(graph, { lens: "feature" });

      expect(view.lens).toBe("feature");
      expect(view.layout).toEqual({ direction: "RIGHT", grouped: false });

      const route = view.nodes.find((n) => n.symbolKind === "route")!;
      expect(route.label).toBe("GET /users/:id");
      expect(route.stage).toBe(0);
      expect(route.flags).toContain("entry");
      expect(route.kind).toBe("symbol");

      // The route symbol has no calls edges of its own, so the lens bridges it
      // into the real handler declared in the same file.
      const bridge = view.edges.find((e) => e.kind === "declares" && e.source === route.id)!;
      const handler = view.nodes.find((n) => n.id === bridge.target)!;
      expect(handler.path).toBe("apps/api/app.py");
      expect(handler.stage).toBe(1);
      expect(handler.flags).not.toContain("entry");

      expect(flowView(graph, { lens: "feature" })).toEqual(view);
    } finally { graph.close(); }
  } finally { await repo.cleanup(); }
});

test("feature lens falls back to source roots when the repo has no framework routes", async () => {
  const repo = await copyFixture("mini");
  try {
    const graph = openGraph(repo.root);
    try {
      await indexRepo(graph);
      const view = flowView(graph, { lens: "feature" });

      // mini has no route/page symbols; `main` is exported and nothing calls it.
      const main = view.nodes.find((n) => n.label === "main")!;
      expect(main.stage).toBe(0);
      expect(main.flags).toContain("entry");
      expect(main.symbolKind).toBe("function");

      // main -> login: stage increases with call distance.
      const login = view.nodes.find((n) => n.label === "login")!;
      expect(login.stage).toBe(1);
      expect(view.edges.some((e) => e.source === main.id && e.target === login.id && e.kind === "calls")).toBe(true);

      // Stage is the distance to the *nearest* entry point, not to `main`:
      // testLogin is an entry too and calls validate directly.
      expect(view.nodes.find((n) => n.label === "testLogin")!.stage).toBe(0);
      expect(view.nodes.find((n) => n.label === "validate")!.stage).toBe(1);

      // `login` is reached from another file, so it is never an entry itself.
      expect(login.flags).not.toContain("entry");
    } finally { graph.close(); }
  } finally { await repo.cleanup(); }
});

test("feature lens seeds from one entry point and bounds by depth", async () => {
  const repo = await copyFixture("mini");
  try {
    const graph = openGraph(repo.root);
    try {
      await indexRepo(graph);
      const all = flowView(graph, { lens: "feature" });
      const main = all.nodes.find((n) => n.label === "main")!;

      const seeded = flowView(graph, { lens: "feature", seed: main.handle!, depth: 1 });
      expect(seeded.seed).toBe(main.handle!);
      expect(seeded.nodes.filter((n) => n.stage === 0)).toHaveLength(1);
      expect(seeded.nodes.every((n) => n.stage! <= 1)).toBe(true);

      // With one entry the chain is unambiguous: main -> login -> validate.
      const chain = flowView(graph, { lens: "feature", seed: main.handle!, depth: 3 });
      expect(chain.nodes.find((n) => n.label === "login")!.stage).toBe(1);
      expect(chain.nodes.find((n) => n.label === "validate")!.stage).toBe(2);
    } finally { graph.close(); }
  } finally { await repo.cleanup(); }
});
