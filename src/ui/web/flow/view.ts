/** Pure FlowView -> xyflow translation. No DOM and no layout, so it stays unit-testable. */
import type { FlowEdge, FlowNode, FlowView } from "@/lib/api";

/** xyflow constrains node data to an index-signature type, so the row travels as an intersection. */
export type RfNodeData = FlowNode & Record<string, unknown>;
export type RfEdgeData = FlowEdge & Record<string, unknown>;

export interface RfNode {
  id: string;
  type: FlowNode["kind"];
  position: { x: number; y: number };
  data: RfNodeData;
  parentId?: string;
  extent?: "parent";
  /** Placeholder until ELK measures it; kept so the first paint is not zero-sized. */
  width: number;
  height: number;
}

export interface RfEdge {
  id: string;
  source: string;
  target: string;
  label?: string;
  animated: boolean;
  style: { stroke: string; strokeWidth: number; strokeDasharray?: string };
  data: RfEdgeData;
}

export const NODE_SIZE: Record<FlowNode["kind"], { width: number; height: number }> = {
  module: { width: 210, height: 64 },
  file: { width: 190, height: 52 },
  symbol: { width: 210, height: 58 },
};

function edgeStroke(edge: FlowEdge): string {
  if (edge.flags.includes("cycle") || edge.flags.includes("violation")) return "var(--bad)";
  if (edge.kind === "declares") return "var(--mut)";
  return "var(--line)";
}

export function toReactFlow(view: FlowView): { nodes: RfNode[]; edges: RfEdge[] } {
  const nodes: RfNode[] = view.nodes.map((node) => ({
    id: node.id,
    type: node.kind,
    position: { x: 0, y: 0 },
    data: node as RfNodeData,
    ...(node.parent ? { parentId: node.parent, extent: "parent" as const } : {}),
    ...NODE_SIZE[node.kind],
  }));

  const edges: RfEdge[] = view.edges.map((edge) => ({
    id: edge.id,
    source: edge.source,
    target: edge.target,
    label: edge.count > 1 ? String(edge.count) : undefined,
    animated: false,
    style: {
      stroke: edgeStroke(edge),
      strokeWidth: Math.min(3, 0.8 + Math.log2(edge.count + 1) * 0.5),
      // Anything the resolver was unsure about reads as a dashed, provisional line.
      ...(edge.confidence < 0.9 || edge.kind === "declares" ? { strokeDasharray: "4 3" } : {}),
    },
    data: edge as RfEdgeData,
  }));

  return { nodes, edges };
}
