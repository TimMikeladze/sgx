import { Handle, Position, type NodeProps } from "@xyflow/react";
import type { FlowNode } from "@/lib/api";
import { cn } from "@/lib/utils";

function Ports() {
  return (
    <>
      <Handle type="target" position={Position.Left} className="!h-1.5 !w-1.5 !border-0 !bg-dim" />
      <Handle type="source" position={Position.Right} className="!h-1.5 !w-1.5 !border-0 !bg-dim" />
    </>
  );
}

function shell(node: FlowNode) {
  return cn(
    "rounded-md border bg-panel px-2.5 py-1.5",
    node.flags.includes("cycle") ? "border-bad" : node.flags.includes("entry") ? "border-acc" : "border-line",
  );
}

/** A directory container; ELK lays its file children out inside it. */
export function ModuleNode({ data }: NodeProps & { data: FlowNode }) {
  return (
    <div className={cn(shell(data), "h-full w-full bg-side/60")}>
      <Ports />
      <div className="truncate font-mono text-[12px] font-medium">{data.label}</div>
      <div className="truncate font-mono text-[10.5px] text-dim">{data.sub}</div>
    </div>
  );
}

export function FileNode({ data }: NodeProps & { data: FlowNode }) {
  return (
    <div className={shell(data)}>
      <Ports />
      <div className="truncate font-mono text-[11.5px]">{data.label}</div>
      <div className="truncate font-mono text-[10.5px] text-dim">{data.sub}</div>
    </div>
  );
}

export function SymbolNode({ data }: NodeProps & { data: FlowNode }) {
  return (
    <div className={shell(data)}>
      <Ports />
      <div className="flex items-baseline gap-1.5">
        <span className="truncate font-mono text-[12px] font-medium">{data.label}</span>
        <span className="shrink-0 font-mono text-[10px] text-dim">{data.symbolKind}</span>
      </div>
      <div className="truncate font-mono text-[10.5px] text-mut">{data.sub}</div>
    </div>
  );
}

export const NODE_TYPES = { module: ModuleNode, file: FileNode, symbol: SymbolNode };
