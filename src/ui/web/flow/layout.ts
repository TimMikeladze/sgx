/** ELK is the only engine that lays children out inside parents, which the architecture lens needs. */
import type { ELK, ElkNode } from "elkjs/lib/elk-api";
import { NODE_SIZE, type RfEdge, type RfNode } from "./view.ts";

/**
 * Loaded lazily so only the /flow route pays for elkjs, and wired to elkjs's own
 * main-thread `FakeWorker` explicitly. `elk.bundled.js` cannot be used here: it is a
 * browserify bundle whose internal `require("./elk-worker.min.js")` expects its own
 * inlined module registry, so once another bundler re-resolves that to the real file —
 * which exports no `Worker` — constructing ELK throws.
 */
let elk: ELK | null = null;

async function engine(): Promise<ELK> {
  if (!elk) {
    const [{ default: ElkConstructor }, workerModule] = await Promise.all([
      import("elkjs/lib/elk-api.js"),
      // elk-worker.d.ts declares a circular `export type Worker = Worker`, so describe the shape here.
      import("elkjs/lib/elk-worker.js") as unknown as Promise<{ Worker?: new () => unknown; default?: new () => unknown }>,
    ]);
    const FakeWorker = workerModule.Worker ?? workerModule.default;
    if (!FakeWorker) throw new Error("elkjs did not export its main-thread worker");
    elk = new ElkConstructor({ workerFactory: () => new FakeWorker() as never });
  }
  return elk;
}

export async function layoutFlow(nodes: RfNode[], edges: RfEdge[], direction: "RIGHT" | "DOWN"): Promise<RfNode[]> {
  if (nodes.length === 0) return nodes;

  const children = new Map<string, ElkNode[]>();
  const roots: ElkNode[] = [];
  for (const node of nodes) {
    const size = NODE_SIZE[node.data.kind];
    const entry: ElkNode = {
      id: node.id,
      width: size.width,
      height: size.height,
      children: [],
      // A staged lens pins each node to its BFS distance, so the diagram reads as a pipeline.
      layoutOptions: node.data.stage === undefined ? {} : { "elk.layered.layering.layerId": String(node.data.stage) },
    };
    children.set(node.id, entry.children!);
    const siblings = node.parentId ? children.get(node.parentId) : undefined;
    if (siblings) siblings.push(entry);
    else roots.push(entry);
  }

  const laid = await (await engine()).layout({
    id: "root",
    layoutOptions: {
      "elk.algorithm": "layered",
      "elk.direction": direction,
      "elk.hierarchyHandling": "INCLUDE_CHILDREN",
      "elk.layered.spacing.nodeNodeBetweenLayers": "56",
      "elk.spacing.nodeNode": "24",
      "elk.padding": "[top=34,left=16,bottom=16,right=16]",
    },
    children: roots,
    edges: edges.map((edge) => ({ id: edge.id, sources: [edge.source], targets: [edge.target] })),
  });

  const boxes = new Map<string, { x: number; y: number; width: number; height: number }>();
  const walk = (node: ElkNode) => {
    for (const child of node.children ?? []) {
      boxes.set(child.id, { x: child.x ?? 0, y: child.y ?? 0, width: child.width ?? 0, height: child.height ?? 0 });
      walk(child);
    }
  };
  walk(laid);

  // ELK reports child coordinates relative to the parent, which is what xyflow expects.
  return nodes.map((node) => {
    const box = boxes.get(node.id);
    return box ? { ...node, position: { x: box.x, y: box.y }, width: box.width, height: box.height } : node;
  });
}
