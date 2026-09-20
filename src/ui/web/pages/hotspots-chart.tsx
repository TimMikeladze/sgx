// This chart-definition module owns all TanStack Charts imports; adapters and scales use subpath entrypoints.
import { colorLegend, defineChart, dot } from "@tanstack/charts";
import { Chart } from "@tanstack/charts/react";
import { scaleLinear } from "@tanstack/charts/scales/linear";
import { scaleOrdinal } from "@tanstack/charts/scales/ordinal";
import { tooltip } from "@tanstack/charts/tooltip";
import { scaleSqrt } from "d3-scale";
import { useMemo } from "react";
import type { Hotspot } from "@/lib/api";

const directory = (row: Hotspot): string => row.path.includes("/") ? row.path.split("/")[0]! : ".";

/** Bounded, deterministic horizontal spreading; the original rows supply tooltips and selection. */
function spreadChurn(rows: readonly Hotspot[]): Map<string, number> {
  const positions = new Map<string, number>();
  const maxRoot = Math.max(1, ...rows.map((row) => Math.sqrt(row.complexity)));
  const placed: Hotspot[] = [];
  const offsets = [0, -0.32, 0.32, -0.16, 0.16, -0.24, 0.24, -0.08, 0.08];
  for (const row of [...rows].sort((a, b) => a.churn90d - b.churn90d || a.complexity - b.complexity || a.path.localeCompare(b.path))) {
    const nearby = placed.filter((other) => other.churn90d === row.churn90d && Math.abs(Math.sqrt(other.complexity) - Math.sqrt(row.complexity)) / maxRoot < 0.06);
    let best = row.churn90d;
    let clearance = -1;
    for (const offset of offsets) {
      const x = row.churn90d + offset;
      if (x < 0) continue;
      const distance = Math.min(...nearby.map((other) => Math.hypot(x - positions.get(other.path)!, (Math.sqrt(row.complexity) - Math.sqrt(other.complexity)) / maxRoot)));
      if (distance > clearance) { best = x; clearance = distance; }
    }
    positions.set(row.path, best);
    placed.push(row);
  }
  return positions;
}

export function hotspotDefinition(rows: readonly Hotspot[]) {
  const positions = spreadChurn(rows);
  const categories = [...new Set(rows.map(directory))].sort();
  const palette = ["var(--acc)", ...[2, 3, 4, 5, 6].map((n) => `var(--chart-category-${n})`)];
  const colors = categories.map((_, i) => palette[i] ?? `color-mix(in srgb, var(--acc) ${20 + 70 * (i - 5) / categories.length}%, var(--tx))`);
  return defineChart({
    marks: [dot(rows, {
      x: (row: Hotspot) => positions.get(row.path)!,
      y: (row: Hotspot) => row.complexity,
      z: directory,
      key: (row: Hotspot) => row.path,
      r: (row: Hotspot) => row.fanIn,
      rScale: { scale: () => scaleSqrt().range([2.5, 8]) },
      fillOpacity: 0.65,
      stroke: "var(--panel)",
      strokeWidth: 1,
    })],
    scales: {
      x: { scale: scaleLinear, nice: true, axis: { line: false, ticks: { padding: 18 }, label: { text: "Commits · last 90 days", fontSize: 11, fontWeight: 500 }, tickLabels: { fontSize: 10.5 } } },
      y: { scale: scaleSqrt, nice: true, grid: true, axis: { line: false, ticks: { padding: 18 }, label: { text: "Complexity · square-root scale", fontSize: 11, fontWeight: 500 }, tickLabels: { fontSize: 10.5 } } },
    },
    color: {
      scale: () => scaleOrdinal<string, string>().range(colors),
      legend: colorLegend({ label: "Top-level directory" }),
    },
    theme: { foreground: "var(--tx)", muted: "var(--mut)", grid: "var(--line2)", background: "var(--panel)" },
    tooltip: { use: tooltip, items: [{ field: "path", label: "File" }, { field: "churn90d", label: "Commits / 90d" }, { field: "complexity", label: "Complexity" }, { field: "fanIn", label: "Fan-in" }] },
  });
}

export function HotspotsChart({ rows, onSelect }: { rows: readonly Hotspot[]; onSelect: (path: string) => void }) {
  const definition = useMemo(() => hotspotDefinition(rows), [rows]);
  return <div className="hotspots-chart" tabIndex={0} role="region" aria-label="Scrollable hotspots chart"><div className="hotspots-plot"><Chart definition={definition} height={380} ariaLabel="Repository hotspots: commits in the last 90 days against complexity; bubble area represents fan-in and color represents top-level directory. Nearby bubbles are spread horizontally by up to 0.32 commits; tooltips give exact values." onSelect={(point) => { if (point) onSelect(point.datum.path); }} /></div></div>;
}
