import { expect, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from "@tanstack/react-router";
import { renderToStaticMarkup } from "react-dom/server";
import type { Bucket, TraceRow, UsageSummary } from "@/lib/api";
import { CallsOverTime, CostChart } from "./usage-chart";
import { UsagePage } from "./usage";

const now = Date.now();

const call = (id: number, tool: string, over: Partial<TraceRow> = {}): TraceRow => ({
  id, session: "0123456789abcdef", seq: id, ts: now - id * 1000, tool, surface: "mcp", client: "claude-code",
  args: `{"q":"${tool}"}`, ms: 10 * id, ok: true, outcome: "ok", error: "", outBytes: 400, outTokens: 100, savedBytes: 0, epoch: 3, ...over,
});

const buckets: Bucket[] = [0, 1, 2, 3].map((i) => ({ ts: now - (3 - i) * 3_600_000, calls: i * 2, errors: i === 3 ? 1 : 0, findings: 0, outTokens: i * 120 }));

const summary: UsageSummary = {
  window: { since: now - 4 * 3_600_000, until: now },
  totals: { calls: 12, sessions: 2, errors: 1, findings: 2, tools: 3, outBytes: 4800, outTokens: 1200, savedBytes: 800, savedTokens: 200, totalMs: 940, p50: 22, p95: 180, firstTs: now - 3_600_000, lastTs: now },
  tools: [
    { tool: "show", calls: 6, errors: 0, findings: 0, tokenShare: 800 / 1200, p50: 12, p95: 40, maxMs: 41, totalMs: 200, outTokens: 800, savedBytes: 800, lastTs: now, series: [1, 2, 1, 2] },
    { tool: "where", calls: 4, errors: 1, findings: 2, tokenShare: 300 / 1200, p50: 60, p95: 180, maxMs: 190, totalMs: 600, outTokens: 300, savedBytes: 0, lastTs: now - 60_000, series: [0, 1, 2, 1] },
    { tool: "context", calls: 2, errors: 0, findings: 0, tokenShare: 100 / 1200, p50: 70, p95: 90, maxMs: 90, totalMs: 140, outTokens: 100, savedBytes: 0, lastTs: now - 120_000, series: [1, 0, 1, 0] },
  ],
  sessions: [{ id: "0123456789abcdef", surface: "mcp", client: "claude-code", clientVersion: "2.1", startedTs: now - 3_600_000, lastTs: now, calls: 10, errors: 1, findings: 2, outTokens: 1100, savedBytes: 800, tools: ["show", "where"] }],
  buckets: { stepMs: 3_600_000, rows: buckets },
  transitions: [{ from: "where", to: "show", count: 4 }],
  args: [{ tool: "show", args: '{"handles":["@k3f9a"]}', count: 3, lastTs: now, outTokens: 300 }],
  errors: [{ tool: "where", error: "no symbol matches 'nope'", count: 1, lastTs: now }],
  recovered: [],
  recent: [call(1, "show"), call(2, "where", { ok: false, outcome: "error", error: "no symbol matches 'nope'" })],
};

async function render(): Promise<string> {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(["usage", "24h", ""], summary);
  client.setQueryData(["usage-trace", "24h", ""], { calls: summary.recent });
  const root = createRootRoute({});
  const routes = [createRoute({ getParentRoute: () => root, path: "/usage", component: UsagePage })];
  const router = createRouter({ routeTree: root.addChildren(routes), history: createMemoryHistory({ initialEntries: ["/usage"] }) });
  await router.load();
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <RouterProvider router={router as never} />
    </QueryClientProvider>,
  );
}

test("/usage shows the totals, the per-tool table, transitions and the trace", async () => {
  const html = await render();
  expect(html).toContain(">Tool usage<");
  expect(html).toContain(">Calls<");
  expect(html).toContain(">Saved by the ledger<");
  expect(html).toContain("show");
  expect(html).toContain("where");
  // The shapes of use and the failures both have to be readable off the screen.
  expect(html).toContain("×4");
  expect(html).toContain("no symbol matches");
  expect(html).toContain("claude-code");
  expect(html).not.toContain("NaN");
});

test("both charts render accessible SVG with finite geometry", () => {
  const overTime = renderToStaticMarkup(<CallsOverTime buckets={buckets} stepMs={3_600_000} />);
  expect(overTime).toContain("<svg");
  expect(overTime).toContain("Tool calls over time");
  expect(overTime).not.toContain("NaN");

  const cost = renderToStaticMarkup(<CostChart rows={summary.recent} />);
  expect(cost).toContain("<circle");
  expect(cost).toContain("Latency against tokens returned");
  expect(cost).not.toContain("NaN");
});

test("a seventh tool folds into one 'other' series rather than a new hue", () => {
  const rows = ["find", "show", "where", "context", "impact", "check", "docs", "git"].map((tool, i) => call(i + 1, tool));
  const html = renderToStaticMarkup(<CostChart rows={rows} />);
  const fills = new Set([...html.matchAll(/<circle[^>]*fill="([^"]+)"/g)].map((m) => m[1]));
  expect(fills.size).toBeLessThanOrEqual(7);
  expect(html).toContain("other");
});
