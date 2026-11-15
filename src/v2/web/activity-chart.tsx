// This chart-definition module owns the TanStack Charts imports for the activity timeline on the project page; it
// pulls in d3, so the page imports this component rather than the library.
import { colorLegend, defineChart, dot, rect } from "@tanstack/charts";
import { Chart, type ChartPoint } from "@tanstack/charts/react";
import { scaleBand } from "@tanstack/charts/scales/band";
import { scaleOrdinal } from "@tanstack/charts/scales/ordinal";
import { tooltip } from "@tanstack/charts/tooltip";
import { scaleUtc } from "d3-scale";
import { useMemo } from "react";
import type { ActivityItem } from "./api.ts";

const WHO: ActivityItem["who"][] = ["Claude", "Codex", "Person"];
const WHO_COLOR = ["var(--who-claude)", "var(--who-codex)", "var(--who-person)"];
const LANES = ["Claude Code sessions", "Codex sessions", "Commits"];
const THEME = { foreground: "var(--tx)", muted: "var(--mut)", grid: "var(--line2)", background: "var(--pane)" };
const day = (ts: number): string => new Date(ts).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });

export function activityDefinition(items: readonly ActivityItem[]) {
  const sessions = items.filter((i) => i.kind === "session");
  const commits = items.filter((i) => i.kind === "commit");
  const lanes = LANES.filter((l) => items.some((i) => i.lane === l));
  return defineChart({
    marks: [
      // rect, not barX: its endpoints take Dates, which the UTC scale needs.
      rect(sessions, {
        x1: (d: ActivityItem) => new Date(d.start),
        x2: (d: ActivityItem) => new Date(d.end),
        y: (d: ActivityItem) => d.lane,
        color: (d: ActivityItem) => d.who,
        key: (d: ActivityItem) => d.id,
        fillOpacity: 0.85,
        inset: 2,
      }),
      dot(commits, {
        x: (d: ActivityItem) => new Date(d.start),
        y: (d: ActivityItem) => d.lane,
        color: (d: ActivityItem) => d.who,
        key: (d: ActivityItem) => d.id,
        r: 4.5,
        stroke: "var(--pane)",
        strokeWidth: 2,
      }),
    ],
    scales: {
      x: { scale: scaleUtc, grid: true, axis: { line: false, ticks: { padding: 10 }, tickLabels: { fontSize: 10.5 } } },
      y: { scale: () => scaleBand<string>().domain(lanes).padding(0.35), axis: { line: false, ticks: { padding: 10 }, tickLabels: { fontSize: 11.5 } } },
    },
    color: {
      scale: () => scaleOrdinal<string, string>().domain(WHO).range(WHO_COLOR),
      legend: colorLegend({ label: "Who" }),
    },
    theme: THEME,
    tooltip: {
      use: tooltip,
      // `p.datum` is the session or commit itself, so the tooltip can say what it was.
      format: (p: ChartPoint<ActivityItem>) => `${p.datum.kind === "session" ? `${p.datum.who} session, ${day(p.datum.start)}` : `Commit, ${day(p.datum.start)}`}: ${p.datum.label}`,
    },
  });
}

/** Who worked on the repository when: agent sessions as bars, commits as dots, coloured by who. */
export function ActivityTimeline({ items, onSelect }: { items: readonly ActivityItem[]; onSelect?: (id: string) => void }) {
  const definition = useMemo(() => activityDefinition(items), [items]);
  return (
    <Chart
      definition={definition}
      height={190}
      ariaLabel="Agent sessions and commits over the last 30 days, one lane each for Claude Code sessions, Codex sessions and commits, coloured by who did the work"
      onSelect={(point) => {
        if (point && onSelect) onSelect((point.datum as ActivityItem).id);
      }}
    />
  );
}
