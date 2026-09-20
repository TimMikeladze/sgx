import { expect, test } from "bun:test";
import { makeTempRepo } from "../../test/helpers/repo.ts";
import { openGraph } from "../db/graph.ts";
import { indexRepo } from "../index/indexer.ts";
import { modules } from "./api.ts";

test("directory matrix preserves internal imports and shows the file evidence for cycle cells", async () => {
  const repo = await makeTempRepo();
  try {
    await repo.write("src/a/one.ts", 'import { two } from "../b/two"; import { local } from "./local"; export function one() { return two() + local(); }');
    await repo.write("src/a/local.ts", "export function local() { return 1; }");
    await repo.write("src/b/two.ts", 'import { one } from "../a/one"; export function two() { return one(); }');
    await repo.write("src/c/three.ts", 'import { two } from "../b/two"; export function three() { return two(); }');
    const graph = openGraph(repo.root);
    try {
      await indexRepo(graph);
      const matrix = modules(graph);
      expect(matrix.cycles).toEqual([["src/a", "src/b"]]);
      expect(matrix.cells.find((c) => c.from === "src/a" && c.to === "src/a")?.count).toBeGreaterThan(0);
      expect(matrix.cells.find((c) => c.from === "src/c")?.cycle).toBe(false);
      for (const cell of matrix.cells) {
        expect(cell.edges.reduce((sum, edge) => sum + edge.count, 0)).toBe(cell.count);
        expect(cell.edges.length).toBeGreaterThan(0);
      }
      const cycle = matrix.cells.find((c) => c.from === "src/a" && c.to === "src/b")!;
      expect(cycle.cycle).toBe(true);
      expect(cycle.edges[0]).toMatchObject({ from: "src/a/one.ts", to: "src/b/two.ts" });
      expect(modules(graph)).toEqual(matrix);
    } finally { graph.close(); }
  } finally { await repo.cleanup(); }
});
