import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { HotspotsChart } from "./hotspots-chart";
import type { Hotspot } from "@/lib/api";

test("hotspots render an accessible SVG with finite geometry even when every value is zero", () => {
  const rows: Hotspot[] = [
    { path: "src/a.ts", churn90d: 0, commits: 0, complexity: 0, fanIn: 0, loc: 0, score: 0 },
    { path: "scripts/b.ts", churn90d: 0, commits: 0, complexity: 0, fanIn: 0, loc: 0, score: 0 },
  ];
  const html = renderToStaticMarkup(<HotspotsChart rows={rows} onSelect={() => {}} />);
  expect(html).toContain("<svg");
  expect(html).toContain("aria-label=\"Repository hotspots:");
  expect(html).toContain("<circle");
  expect(html).not.toContain("NaN");
  expect(html).not.toContain("Infinity");
  expect(html).toContain("scripts");
  expect(html).toContain("src");
});

test("directory colors do not repeat after four categories", () => {
  const rows = ["src", ".", ".ship", ".taste", "test", "scripts"].map((dir) => ({ path: dir === "." ? "README.md" : `${dir}/a.ts`, churn90d: 1, commits: 1, complexity: 1, fanIn: 1, loc: 1, score: 1 }));
  const html = renderToStaticMarkup(<HotspotsChart rows={rows} onSelect={() => {}} />);
  const fills = [...html.matchAll(/<circle[^>]*fill="([^"]+)"/g)].map((match) => match[1]);
  expect(new Set(fills).size).toBeGreaterThanOrEqual(rows.length);
});

test("coincident hotspots remain distinct and keep their original tooltip data", () => {
  const rows: Hotspot[] = Array.from({ length: 6 }, (_, i) => ({ path: `src/file-${i}.ts`, churn90d: 1, commits: 1, complexity: 2, fanIn: 5, loc: 10, score: 1 }));
  const render = (data: Hotspot[]) => renderToStaticMarkup(<HotspotsChart rows={data} onSelect={() => {}} />);
  const html = render(rows);
  const points = [...html.matchAll(/<circle data-ts-key="dot-[^>]*cx="([^"]+)" cy="([^"]+)" r="([^"]+)"/g)];
  expect(points).toHaveLength(rows.length);
  for (let i = 0; i < points.length; i++) {
    for (let j = i + 1; j < points.length; j++) {
      const a = points[i]!, b = points[j]!;
      expect(Math.hypot(Number(a[1]) - Number(b[1]), Number(a[2]) - Number(b[2]))).toBeGreaterThan(Number(a[3]) + Number(b[3]));
    }
  }
  expect(render(rows)).toBe(html);
  expect(rows.every((row) => row.churn90d === 1 && row.complexity === 2)).toBe(true);
});
