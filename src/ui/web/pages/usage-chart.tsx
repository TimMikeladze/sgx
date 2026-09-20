// This chart-definition module owns the TanStack Charts imports for the Usage screen; adapters and
// scales come from the subpath entrypoints. It pulls in d3, so the page imports these components
// rather than the library.
import { areaY, colorLegend, defineChart, dot } from "@tanstack/charts";
import { Chart, type ChartPoint } from "@tanstack/charts/react";
import { scaleLinear } from "@tanstack/charts/scales/linear";
import { scaleOrdinal } from "@tanstack/charts/scales/ordinal";
import { tooltip } from "@tanstack/charts/tooltip";
import { scaleUtc } from "d3-scale";
import { useMemo } from "react";
import type { Bucket, TraceRow } from "@/lib/api";

/** The repository's categorical slots, in fixed order; a seventh tool folds into "other". */
const CATEGORY = ["var(--acc)", "var(--chart-category-3)", "var(--chart-category-5)", "var(--chart-category-2)", "var(--chart-category-6)", "var(--chart-category-4)"];
const MAX_SERIES = CATEGORY.length;

const THEME = { foreground: "var(--tx)", muted: "var(--mut)", grid: "var(--line2)", background: "var(--panel)" };

const clock = (ts: number): string => new Date(ts).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });

export function callsDefinition(buckets: readonly Bucket[]) {
  return defineChart({
    marks: [
      areaY(buckets, {
        x: (b: Bucket) => new Date(b.ts),
        y: (b: Bucket) => b.calls,
        fill: "var(--acc)",
        fillOpacity: 0.2,
        stroke: "var(--acc)",
        strokeWidth: 2,
      }),
    ],
    scales: {
      x: { scale: scaleUtc, axis: { line: false, ticks: { padding: 14 }, tickLabels: { fontSize: 10.5 } } },
      y: { scale: scaleLinear, nice: true, grid: true, axis: { line: false, ticks: { padding: 14 }, label: { text: "Calls", fontSize: 11, fontWeight: 500 }, tickLabels: { fontSize: 10.5 } } },
    },
    theme: THEME,
    tooltip: {
      use: tooltip,
      // `p.datum` is the bucket row itself: calls, failures and what they returned.
      format: (p: ChartPoint<Bucket>) => `${clock(p.datum.ts)} · ${p.datum.calls} call${p.datum.calls === 1 ? "" : "s"}${p.datum.errors ? ` · ${p.datum.errors} failed` : ""} · ~${p.datum.outTokens} tok`,
    },
  });
}

/** Calls per time bucket. One series, so no legend: the panel title names it. */
export function CallsOverTime({ buckets, stepMs }: { buckets: readonly Bucket[]; stepMs: number }) {
  const definition = useMemo(() => callsDefinition(buckets), [buckets]);
  const span = stepMs >= 3_600_000 ? `${Math.round(stepMs / 3_600_000)} hour` : `${Math.round(stepMs / 60_000)} minute`;
  return (
    <div className="hotspots-chart">
      <div className="hotspots-plot">
        <Chart definition={definition} height={200} ariaLabel={`Tool calls over time, one point per ${span} interval`} />
      </div>
    </div>
  );
}

export function costDefinition(rows: readonly TraceRow[]) {
  const counts = new Map<string, number>();
  for (const r of rows) counts.set(r.tool, (counts.get(r.tool) ?? 0) + 1);
  const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([tool]) => tool);
  const named = new Set(ranked.slice(0, MAX_SERIES));
  const domain = [...named, ...(ranked.length > MAX_SERIES ? ["other"] : [])];
  return defineChart({
    marks: [
      dot(rows, {
        x: (r: TraceRow) => Math.max(0.5, r.ms),
        y: (r: TraceRow) => Math.max(1, r.outTokens),
        z: (r: TraceRow) => (named.has(r.tool) ? r.tool : "other"),
        key: (r: TraceRow) => String(r.id),
        r: 4,
        fillOpacity: 0.7,
        stroke: "var(--panel)",
        strokeWidth: 2,
      }),
    ],
    scales: {
      x: { scale: scaleLinear, nice: true, axis: { line: false, ticks: { padding: 14 }, label: { text: "Latency · ms", fontSize: 11, fontWeight: 500 }, tickLabels: { fontSize: 10.5 } } },
      y: { scale: scaleLinear, nice: true, grid: true, axis: { line: false, ticks: { padding: 14 }, label: { text: "Tokens returned", fontSize: 11, fontWeight: 500 }, tickLabels: { fontSize: 10.5 } } },
    },
    color: {
      scale: () => scaleOrdinal<string, string>().domain(domain).range(CATEGORY.slice(0, domain.length)),
      legend: colorLegend({ label: "Tool" }),
    },
    theme: THEME,
    tooltip: {
      use: tooltip,
      format: (p: ChartPoint<TraceRow>) => `${p.datum.tool} · ${Math.round(p.datum.ms)}ms · ~${p.datum.outTokens} tok${p.datum.args ? ` · ${p.datum.args.slice(0, 60)}` : ""}`,
    },
  });
}

/** Latency against tokens returned, one dot per recorded call, coloured by tool. */
export function CostChart({ rows, onSelect }: { rows: readonly TraceRow[]; onSelect?: (row: TraceRow) => void }) {
  const definition = useMemo(() => costDefinition(rows), [rows]);
  return (
    <div className="hotspots-chart">
      <div className="hotspots-plot">
        <Chart
          definition={definition}
          height={240}
          ariaLabel="Latency against tokens returned, one point per recorded tool call, coloured by tool"
          onSelect={(point) => { if (point && onSelect) onSelect(point.datum); }}
        />
      </div>
    </div>
  );
}
