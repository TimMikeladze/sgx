import { expect, test } from "bun:test";
import type { GraphView } from "@/lib/api";
import { graphArrays } from "./graph.tsx";

const view: GraphView = {
  epoch: 4,
  seed: "@alpha",
  depth: 1,
  limit: 10,
  kinds: ["calls"],
  truncated: false,
  nodes: [
    { handle: "@alpha", name: "alpha", qualname: "alpha", kind: "function", path: "src/a.ts", line: 1, degree: 5 },
    { handle: "@beta", name: "beta", qualname: "beta", kind: "class", path: "src/b.ts", line: 2, degree: 1 },
  ],
  links: [{ source: "@alpha", target: "@beta", kind: "calls", confidence: 1 }],
};

test("graphArrays packs stable Cosmos.gl point and link buffers", () => {
  const first = graphArrays(view);
  const again = graphArrays(view);
  expect([...first.positions]).toEqual([...again.positions]);
  expect([...first.links]).toEqual([0, 1]);
  expect(first.colors).toHaveLength(8);
  expect(first.sizes).toHaveLength(2);
  expect(first.sizes[0]!).toBeGreaterThan(first.sizes[1]!);
});

