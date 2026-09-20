import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { Background, ReactFlow, ReactFlowProvider, type NodeMouseHandler } from "@xyflow/react";
import { ExternalLink } from "lucide-react";
import { useEffect, useState } from "react";
import { Empty, ErrorNote, FileLink, HandlePill, Panel } from "@/components/bits";
import { Button } from "@/components/ui/button";
import { layoutFlow } from "@/flow/layout";
import { NODE_TYPES } from "@/flow/nodes";
import { toReactFlow, type RfEdge, type RfNode } from "@/flow/view";
import { api, type FlowLens, type FlowNode } from "@/lib/api";
import { fmt } from "@/lib/format";
import { cn } from "@/lib/utils";

const LENSES: { value: FlowLens; label: string; blurb: string }[] = [
  { value: "architecture", label: "Architecture", blurb: "Modules and the imports between them. Select a module to expand it." },
  { value: "feature", label: "Feature flow", blurb: "Entry points on the left, the call chain flowing right." },
];

function Inspector({ node, onExpand, expanded }: { node: FlowNode | undefined; onExpand: (module: string) => void; expanded: boolean }) {
  if (!node) return <Empty>Select a node to inspect it.</Empty>;
  const module = node.kind === "module" ? node.label : undefined;
  return (
    <div className="flex flex-col gap-3 p-3">
      <div>
        {node.handle && <div className="mb-1.5"><HandlePill handle={node.handle} /></div>}
        <div className="break-words font-mono text-[13px] font-medium">{node.label}</div>
        <div className="font-mono text-[10.5px] text-dim">{node.symbolKind ?? node.kind}</div>
      </div>
      {node.path && <FileLink path={node.path} line={node.line} />}
      <dl className="grid grid-cols-2 gap-2 border-y border-line2 py-2 text-center">
        <div><dt className="text-[10.5px] text-dim">Degree</dt><dd className="font-mono text-[13px]">{fmt(node.metrics.degree)}</dd></div>
        <div>
          <dt className="text-[10.5px] text-dim">{node.metrics.files !== undefined ? "Files" : "Stage"}</dt>
          <dd className="font-mono text-[13px]">{fmt(node.metrics.files ?? node.stage ?? 0)}</dd>
        </div>
      </dl>
      <div className="flex flex-wrap gap-1.5">
        {module && <Button variant="secondary" onClick={() => onExpand(module)}>{expanded ? "Collapse" : "Expand"}</Button>}
        {node.handle && <Button asChild><Link to="/symbol/$handle" params={{ handle: node.handle }}><ExternalLink />Open symbol</Link></Button>}
      </div>
    </div>
  );
}

export function FlowPage({ lens, expand, seed, depth }: { lens: FlowLens; expand: string; seed: string; depth: number }) {
  const navigate = useNavigate();
  const expandList = expand.split(",").filter(Boolean);
  const [selected, setSelected] = useState<string | null>(null);
  const [graph, setGraph] = useState<{ nodes: RfNode[]; edges: RfEdge[] } | null>(null);

  const update = (next: Partial<{ lens: FlowLens; expand: string; seed: string; depth: number }>) =>
    navigate({ to: "/flow", search: { lens, expand, seed, depth, ...next }, replace: true });

  const query = useQuery({
    queryKey: ["flow", lens, expand, seed, depth],
    queryFn: () => api.flow(lens, { expand: expandList, seed: seed || undefined, depth }),
    placeholderData: (previous) => previous,
  });
  const data = query.data;

  useEffect(() => {
    if (!data) return;
    let stale = false;
    const mapped = toReactFlow(data);
    void layoutFlow(mapped.nodes, mapped.edges, data.layout.direction).then((nodes) => {
      if (!stale) setGraph({ nodes, edges: mapped.edges });
    });
    return () => {
      stale = true;
    };
  }, [data]);

  useEffect(() => {
    if (selected && data && !data.nodes.some((node) => node.id === selected)) setSelected(null);
  }, [data, selected]);

  const selectedNode = data?.nodes.find((node) => node.id === selected);
  const onNodeClick: NodeMouseHandler = (_event, node) => setSelected(node.id);
  const toggleExpand = (module: string) => {
    const next = expandList.includes(module) ? expandList.filter((m) => m !== module) : [...expandList, module];
    void update({ expand: next.join(",") });
  };

  return (
    <main className="flex flex-col gap-3 p-4 max-[760px]:p-3">
      <div className="flex flex-wrap items-center gap-2">
        <div role="group" aria-label="Lens" className="flex overflow-hidden rounded-md border border-line bg-panel">
          {LENSES.map((option) => (
            <button
              key={option.value}
              aria-pressed={lens === option.value}
              onClick={() => void update({ lens: option.value, expand: "", seed: "" })}
              className={cn("border-l border-line px-2.5 py-1 text-[11.5px] text-mut first:border-l-0", lens === option.value && "bg-hov text-tx")}
            >
              {option.label}
            </button>
          ))}
        </div>
        {lens === "feature" && (
          <label className="flex items-center gap-1.5 text-[11.5px] text-mut">
            Depth
            <select value={depth} onChange={(event) => void update({ depth: Number(event.target.value) })} className="h-7 rounded-md border border-line bg-panel px-2 font-mono text-[12px] text-tx">
              {[1, 2, 3, 4, 5, 6].map((value) => <option key={value}>{value}</option>)}
            </select>
          </label>
        )}
        <span className="text-[11.5px] text-dim">{LENSES.find((option) => option.value === lens)!.blurb}</span>
        {data && <span className="ml-auto font-mono text-[10.5px] text-dim">epoch {data.epoch} · {fmt(data.nodes.length)} nodes · {fmt(data.edges.length)} edges{data.truncated ? " · bounded" : ""}</span>}
      </div>

      {query.isError ? (
        <Panel title="Flow"><ErrorNote error={query.error} /></Panel>
      ) : !data ? (
        <Panel title="Flow"><Empty>Building the view…</Empty></Panel>
      ) : data.nodes.length === 0 ? (
        <Panel title="Flow"><Empty>Nothing to show for this lens yet.</Empty></Panel>
      ) : (
        <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_270px] gap-3 max-[980px]:grid-cols-1">
          <div className="h-[620px] overflow-hidden rounded-lg border border-line bg-panel max-[760px]:h-[440px]">
            <ReactFlowProvider>
              <ReactFlow
                nodes={graph?.nodes ?? []}
                edges={graph?.edges ?? []}
                nodeTypes={NODE_TYPES}
                onNodeClick={onNodeClick}
                onPaneClick={() => setSelected(null)}
                fitView
                minZoom={0.15}
                aria-label={`${lens} lens with ${data.nodes.length} nodes and ${data.edges.length} relationships`}
              >
                <Background color="var(--line2)" gap={22} />
              </ReactFlow>
            </ReactFlowProvider>
          </div>
          <Panel title="Selection" sub={selectedNode?.label} className="self-start">
            <Inspector node={selectedNode} expanded={!!selectedNode && expandList.includes(selectedNode.label)} onExpand={toggleExpand} />
          </Panel>
        </div>
      )}
      <p className="sr-only" aria-live="polite">{selectedNode ? `Selected ${selectedNode.label}` : `${data?.nodes.length ?? 0} nodes loaded`}</p>
    </main>
  );
}
