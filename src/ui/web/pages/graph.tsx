import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { Crosshair, ExternalLink, Maximize2, Search, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Empty, ErrorNote, FileLink, HandlePill, Panel } from "@/components/bits";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { api, type GraphEdgeKind, type GraphNode, type GraphView } from "@/lib/api";
import { fmt } from "@/lib/format";
import { cn } from "@/lib/utils";

export const EDGE_KINDS: readonly GraphEdgeKind[] = ["calls", "references", "imports", "extends", "implements", "tests"];

const KIND_COLORS: Record<string, readonly [number, number, number, number]> = {
  function: [0.42, 0.48, 0.96, 1],
  method: [0.34, 0.64, 0.94, 1],
  class: [0.75, 0.43, 0.94, 1],
  interface: [0.37, 0.75, 0.62, 1],
  type: [0.4, 0.72, 0.75, 1],
  const: [0.92, 0.66, 0.25, 1],
  route: [0.94, 0.4, 0.4, 1],
};
const DEFAULT_COLOR = [0.56, 0.59, 0.65, 1] as const;

export interface GraphArrays {
  positions: Float32Array;
  colors: Float32Array;
  sizes: Float32Array;
  links: Float32Array;
}

/** Translate the typed API result to Cosmos.gl's packed arrays. Kept pure for regression tests. */
export function graphArrays(data: GraphView): GraphArrays {
  const index = new Map(data.nodes.map((node, i) => [node.handle, i]));
  const positions = new Float32Array(data.nodes.length * 2);
  const colors = new Float32Array(data.nodes.length * 4);
  const sizes = new Float32Array(data.nodes.length);
  const golden = Math.PI * (3 - Math.sqrt(5));
  const center = 2048;
  data.nodes.forEach((node, i) => {
    const radius = 18 * Math.sqrt(i);
    positions[i * 2] = center + Math.cos(i * golden) * radius;
    positions[i * 2 + 1] = center + Math.sin(i * golden) * radius;
    colors.set(KIND_COLORS[node.kind] ?? DEFAULT_COLOR, i * 4);
    sizes[i] = Math.min(13, 4.5 + Math.log2(node.degree + 1) * 1.35);
  });
  const pairs: number[] = [];
  for (const link of data.links) {
    const source = index.get(link.source);
    const target = index.get(link.target);
    if (source !== undefined && target !== undefined) pairs.push(source, target);
  }
  return { positions, colors, sizes, links: new Float32Array(pairs) };
}

function CosmosCanvas({ data, selected, fitRequest, onSelect }: { data: GraphView; selected: string | null; fitRequest: number; onSelect: (handle: string | null) => void }) {
  const host = useRef<HTMLDivElement>(null);
  const graph = useRef<import("@cosmos.gl/graph").Graph | null>(null);
  const onSelectRef = useRef(onSelect);
  const [error, setError] = useState<unknown>(null);
  const [hovered, setHovered] = useState<string | null>(null);
  onSelectRef.current = onSelect;
  const graphVersion = `${data.epoch}:${data.seed ?? ""}:${data.depth}:${data.limit}:${data.kinds.join(",")}`;

  useEffect(() => {
    const element = host.current;
    if (!element || data.nodes.length === 0) return;
    let disposed = false;
    let instance: import("@cosmos.gl/graph").Graph | null = null;
    let settleTimer: ReturnType<typeof setTimeout> | undefined;
    setError(null);
    void import("@cosmos.gl/graph")
      .then(async ({ Graph }) => {
        if (disposed) return;
        const arrays = graphArrays(data);
        instance = new Graph(element, {
          backgroundColor: [0, 0, 0, 0],
          randomSeed: `${data.epoch}:${data.seed ?? "overview"}:${data.kinds.join(",")}`,
          enableDrag: true,
          fitViewOnInit: true,
          fitViewDelay: 80,
          fitViewPadding: 0.14,
          renderHoveredPointRing: true,
          hoveredPointCursor: "pointer",
          pointDefaultSize: 5,
          pointGreyoutOpacity: 0.12,
          linkDefaultColor: [0.45, 0.48, 0.55, 0.34],
          linkDefaultWidth: 0.7,
          linkDefaultArrows: true,
          simulationGravity: 0.11,
          simulationRepulsion: 0.22,
          simulationLinkSpring: 0.8,
          simulationLinkDistance: 6,
          simulationCollision: 0.3,
          onPointClick: (index) => onSelectRef.current(data.nodes[index]?.handle ?? null),
          onBackgroundClick: () => onSelectRef.current(null),
          onPointMouseOver: (index) => setHovered(data.nodes[index]?.handle ?? null),
          onPointMouseOut: () => setHovered(null),
        });
        await instance.ready;
        if (disposed) {
          instance.destroy();
          return;
        }
        instance.setPointPositions(arrays.positions);
        instance.setPointColors(arrays.colors);
        instance.setPointSizes(arrays.sizes);
        instance.setLinks(arrays.links);
        instance.render(1, 0);
        graph.current = instance;
        const focusedIndex = selected ? data.nodes.findIndex((node) => node.handle === selected) : -1;
        if (focusedIndex >= 0) {
          const connected = instance.getConnectedPointIndices(instance.getConnectedLinkIndices(focusedIndex));
          instance.setConfigPartial({ focusedPointIndex: focusedIndex, highlightedPointIndices: [focusedIndex, ...connected] });
          instance.render();
        }
        settleTimer = setTimeout(() => {
          if (disposed || !instance) return;
          instance.pause();
          instance.fitView(350, 0.14, false);
        }, 1100);
      })
      .catch((reason) => {
        if (!disposed) setError(reason);
      });
    return () => {
      disposed = true;
      clearTimeout(settleTimer);
      if (graph.current === instance) graph.current = null;
      instance?.destroy();
    };
  }, [graphVersion]);

  useEffect(() => {
    const instance = graph.current;
    if (!instance) return;
    const index = selected ? data.nodes.findIndex((node) => node.handle === selected) : -1;
    const connected = index >= 0 ? instance.getConnectedPointIndices(instance.getConnectedLinkIndices(index)) : [];
    instance.setConfigPartial({ focusedPointIndex: index >= 0 ? index : undefined, highlightedPointIndices: index >= 0 ? [index, ...connected] : undefined });
    instance.render();
    if (index >= 0) instance.zoomToPointByIndex(index, 350, 2.4, false, false);
  }, [data, selected]);

  useEffect(() => {
    if (fitRequest > 0) graph.current?.fitView(300, 0.14, false);
  }, [fitRequest]);

  const hoverNode = hovered ? data.nodes.find((node) => node.handle === hovered) : undefined;
  return (
    <div className="relative min-h-[560px] overflow-hidden rounded-lg border border-line bg-panel max-[760px]:min-h-[420px]">
      <div ref={host} className="absolute inset-0" aria-label={`Interactive graph with ${data.nodes.length} symbols and ${data.links.length} relationships`} />
      <div className="pointer-events-none absolute left-3 top-3 rounded-md border border-line bg-panel/90 px-2 py-1 font-mono text-[10.5px] text-mut backdrop-blur-sm">
        drag nodes · scroll to zoom · drag canvas to pan
      </div>
      {hoverNode && (
        <div className="pointer-events-none absolute bottom-3 left-3 max-w-[70%] rounded-md border border-line bg-panel/95 px-2.5 py-1.5 backdrop-blur-sm">
          <div className="truncate font-mono text-[12px] font-medium">{hoverNode.qualname}</div>
          <div className="truncate font-mono text-[10.5px] text-mut">{hoverNode.kind} · {hoverNode.path}:{hoverNode.line}</div>
        </div>
      )}
      {error !== null && <div className="absolute inset-0 flex items-center justify-center bg-panel"><ErrorNote error={new Error("WebGL graph could not start. Your browser may not support WebGL 2.")} /></div>}
    </div>
  );
}

function NodeDetails({ node, data, onFocus }: { node: GraphNode | undefined; data: GraphView; onFocus: () => void }) {
  if (!node) return <Empty>Select a point to inspect its symbol and relationships.</Empty>;
  const inbound = data.links.filter((link) => link.target === node.handle).length;
  const outbound = data.links.filter((link) => link.source === node.handle).length;
  const kinds = [...new Set(data.links.filter((link) => link.source === node.handle || link.target === node.handle).map((link) => link.kind))];
  return (
    <div className="flex flex-col gap-3 p-3">
      <div>
        <div className="mb-1.5 flex items-center gap-2"><HandlePill handle={node.handle} /><span className="font-mono text-[11px] text-dim">{node.kind}</span></div>
        <div className="break-words font-mono text-[13px] font-medium">{node.qualname}</div>
      </div>
      <FileLink path={node.path} line={node.line} />
      <dl className="grid grid-cols-3 gap-2 border-y border-line2 py-2 text-center">
        <div><dt className="text-[10.5px] text-dim">Degree</dt><dd className="font-mono text-[13px]">{fmt(node.degree)}</dd></div>
        <div><dt className="text-[10.5px] text-dim">Incoming</dt><dd className="font-mono text-[13px]">{fmt(inbound)}</dd></div>
        <div><dt className="text-[10.5px] text-dim">Outgoing</dt><dd className="font-mono text-[13px]">{fmt(outbound)}</dd></div>
      </dl>
      <div className="flex flex-wrap gap-1">{kinds.map((kind) => <span key={kind} className="rounded-full bg-accbg px-2 py-0.5 font-mono text-[10.5px] text-acc">{kind}</span>)}</div>
      <div className="flex gap-1.5">
        <Button variant="secondary" onClick={onFocus}><Crosshair />Focus</Button>
        <Button asChild><Link to="/symbol/$handle" params={{ handle: node.handle }}><ExternalLink />Open symbol</Link></Button>
      </div>
    </div>
  );
}

export function GraphPage({ seed, depth, limit, kinds: rawKinds }: { seed: string; depth: number; limit: number; kinds: string }) {
  const navigate = useNavigate();
  const parsedKinds = rawKinds.split(",").filter((kind): kind is GraphEdgeKind => EDGE_KINDS.includes(kind as GraphEdgeKind));
  const kinds = parsedKinds.length ? [...new Set(parsedKinds)] : [...EDGE_KINDS];
  const [draft, setDraft] = useState(seed);
  const [selected, setSelected] = useState<string | null>(null);
  const [fitRequest, setFitRequest] = useState(0);
  useEffect(() => setDraft(seed), [seed]);
  const update = (next: Partial<{ seed: string; depth: number; limit: number; kinds: string }>) =>
    navigate({ to: "/graph", search: { seed, depth, limit, kinds: kinds.join(","), ...next }, replace: true });
  const query = useQuery({
    queryKey: ["graph", seed, depth, limit, kinds.join(",")],
    queryFn: () => api.graph(seed, depth, limit, kinds),
    placeholderData: (previous) => previous,
  });
  const data = query.data;
  useEffect(() => {
    if (selected && data && !data.nodes.some((node) => node.handle === selected)) setSelected(null);
  }, [data, selected]);
  const selectedNode = data?.nodes.find((node) => node.handle === selected) ?? data?.nodes.find((node) => node.handle === data.seed);

  return (
    <main className="flex flex-col gap-3 p-4 max-[760px]:p-3">
      <div className="flex flex-wrap items-center gap-2">
        <form
          className="flex min-w-[260px] max-w-[520px] flex-1 gap-1.5"
          onSubmit={(event) => { event.preventDefault(); void update({ seed: draft.trim() }); }}
        >
          <div className="relative flex-1">
            <Search size={13} strokeWidth={1.5} aria-hidden className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 text-dim" />
            <Input value={draft} onChange={(event) => setDraft(event.target.value)} placeholder="Focus by handle, name or path#symbol…" aria-label="Graph seed symbol" className="pl-7 font-mono text-[12px]" />
          </div>
          <Button type="submit">Explore</Button>
          {seed && <Button type="button" variant="ghost" aria-label="Clear focused symbol" onClick={() => { setDraft(""); void update({ seed: "" }); }}><X /></Button>}
        </form>
        <label className="flex items-center gap-1.5 text-[11.5px] text-mut">Depth
          <select value={depth} onChange={(event) => void update({ depth: Number(event.target.value) })} className="h-7 rounded-md border border-line bg-panel px-2 font-mono text-[12px] text-tx">
            {[1, 2, 3].map((value) => <option key={value}>{value}</option>)}
          </select>
        </label>
        <label className="flex items-center gap-1.5 text-[11.5px] text-mut">Symbols
          <select value={limit} onChange={(event) => void update({ limit: Number(event.target.value) })} className="h-7 rounded-md border border-line bg-panel px-2 font-mono text-[12px] text-tx">
            {[60, 120, 180, 300, 500].map((value) => <option key={value}>{value}</option>)}
          </select>
        </label>
        <Button type="button" variant="secondary" onClick={() => setFitRequest((value) => value + 1)} disabled={!data}><Maximize2 />Fit</Button>
      </div>

      <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Relationship types">
        {EDGE_KINDS.map((kind) => {
          const active = kinds.includes(kind);
          return <button key={kind} aria-pressed={active} onClick={() => {
            const next = active ? kinds.filter((value) => value !== kind) : [...kinds, kind];
            if (next.length) void update({ kinds: next.join(",") });
          }} className={cn("rounded-full border border-line px-2 py-0.5 font-mono text-[10.5px] text-mut", active && "border-transparent bg-accbg text-acc")}>{kind}</button>;
        })}
        {data && <span className="ml-auto font-mono text-[10.5px] text-dim">epoch {data.epoch} · {fmt(data.nodes.length)} nodes · {fmt(data.links.length)} links{data.truncated ? " · bounded" : ""}</span>}
      </div>

      {query.isError ? <Panel title="Graph"><ErrorNote error={query.error} /></Panel> : query.isPending || !data ? <Panel title="Graph"><Empty>Building the graph…</Empty></Panel> : data.nodes.length === 0 ? <Panel title="Graph"><Empty>No relationships match these filters.</Empty></Panel> : (
        <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_270px] gap-3 max-[980px]:grid-cols-1">
          <CosmosCanvas data={data} selected={selected ?? data.seed} fitRequest={fitRequest} onSelect={setSelected} />
          <Panel title="Selection" sub={selectedNode ? selectedNode.name : undefined} className="self-start">
            <NodeDetails node={selectedNode} data={data} onFocus={() => selectedNode && void update({ seed: selectedNode.handle })} />
          </Panel>
        </div>
      )}
      <p className="sr-only" aria-live="polite">{selectedNode ? `Selected ${selectedNode.qualname}` : `${data?.nodes.length ?? 0} graph nodes loaded`}</p>
    </main>
  );
}
