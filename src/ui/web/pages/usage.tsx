import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Empty, ErrorNote, Meter, Panel, Sparkline, tableClasses as t, Val } from "@/components/bits";
import { api, type ToolStat, type TraceRow } from "@/lib/api";
import { ago, compact, fmt } from "@/lib/format";
import { cn } from "@/lib/utils";
import { CallsOverTime, CostChart } from "./usage-chart";

const WINDOWS = [
  { value: "1h", label: "Last hour" },
  { value: "24h", label: "Last 24 hours" },
  { value: "7d", label: "Last 7 days" },
  { value: "", label: "All time" },
];

const REFETCH_MS = 5000;

const ms = (n: number): string => (n >= 1000 ? `${(n / 1000).toFixed(1)}s` : `${Math.round(n)}ms`);

function Tile({ label, value, unit, note, tone }: { label: string; value: string; unit?: string; note?: string; tone?: "warn" | "bad" | "ok" }) {
  return (
    <div className="border-b border-r border-line px-3 pb-[9px] pt-[11px] [&:nth-child(4n)]:border-r-0 [&:nth-last-child(-n+4)]:border-b-0 max-[760px]:[&:nth-child(2n)]:border-r-0 max-[760px]:[&:nth-last-child(-n+2)]:border-b-0">
      <div className="text-[11.5px] text-mut">{label}</div>
      <div className="mt-0.5 font-mono text-[24px] font-medium leading-[1.2] tracking-[-0.03em] tabular-nums max-[760px]:text-[20px]">
        {value}
        {unit && <small className="ml-[3px] text-[12px] tracking-normal text-dim">{unit}</small>}
      </div>
      {note && <div className={cn("mt-0.5 font-mono text-[11px] leading-[1.35] text-mut", tone === "warn" && "text-warn", tone === "bad" && "text-bad", tone === "ok" && "text-ok")}>{note}</div>}
    </div>
  );
}

function ToolTable({ rows, busiest, onPick, picked }: { rows: ToolStat[]; busiest: number; onPick: (tool: string) => void; picked: string }) {
  return (
    <div className="overflow-auto">
      <table className={t.table}>
        <thead>
          <tr>
            {["Tool", "Calls", "", "Errors", "Findings", "p50", "p95", "Tokens", "Share", "Saved", "Last"].map((label, i) => (
              <th key={label || i} className={`${t.th} ${i >= 1 && i !== 2 ? t.num : ""}`}>{label}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.tool} className={cn("group/row cursor-pointer hover:bg-hov", picked === r.tool && "bg-hov")} onClick={() => onPick(picked === r.tool ? "" : r.tool)}>
              <td className={t.td}><span className="font-mono text-[12px]">{r.tool}</span></td>
              <td className={`${t.td} ${t.num}`}>{fmt(r.calls)}</td>
              <td className={`${t.td} w-[90px]`}>
                {r.series.length > 2
                  ? <Sparkline values={r.series} label={`${r.tool} calls over the window`} />
                  : <Meter value={busiest ? (100 * r.calls) / busiest : 0} />}
              </td>
              <td className={`${t.td} ${t.num} ${r.errors ? "text-bad" : ""}`}>{r.errors || "—"}</td>
              {/* A finding is the tool answering in the negative, not failing: it never reads as bad. */}
              <td className={`${t.td} ${t.num} text-mut`}>{r.findings || "—"}</td>
              <td className={`${t.td} ${t.num}`}>{ms(r.p50)}</td>
              <td className={`${t.td} ${t.num}`}>{ms(r.p95)}</td>
              <td className={`${t.td} ${t.num}`}>{compact(r.outTokens)}</td>
              <td className={`${t.td} ${t.num} ${r.tokenShare >= 0.4 ? "text-warn" : "text-mut"}`}>{Math.round(100 * r.tokenShare)}%</td>
              <td className={`${t.td} ${t.num}`}>{r.savedBytes ? compact(Math.ceil(r.savedBytes / 4)) : "—"}</td>
              <td className={`${t.td} ${t.num}`}>{ago(r.lastTs)} ago</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Trace({ rows }: { rows: TraceRow[] }) {
  return (
    <div className="max-h-[420px] overflow-auto">
      <table className={t.table}>
        <thead>
          <tr>{["When", "Session", "#", "Tool", "ms", "Tokens", "Arguments"].map((label, i) => <th key={label} className={`${t.th} ${i === 2 || i === 4 || i === 5 ? t.num : ""}`}>{label}</th>)}</tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.id} className="group/row hover:bg-hov">
              <td className={`${t.td} text-mut`}>{ago(r.ts)} ago</td>
              <td className={`${t.td} font-mono text-[11.5px] text-mut`}>{r.session.slice(0, 8)}</td>
              <td className={`${t.td} ${t.num} text-mut`}>{r.seq}</td>
              <td className={t.td}><span className={cn("font-mono text-[12px]", !r.ok && "text-bad")}>{r.ok ? r.tool : `${r.tool} ✗`}</span></td>
              <td className={`${t.td} ${t.num}`}>{Math.round(r.ms)}</td>
              <td className={`${t.td} ${t.num}`}>{compact(r.outTokens)}</td>
              <td className={`${t.td} max-w-[420px] truncate font-mono text-[11.5px] text-mut`} title={r.ok ? r.args : `${r.args} → ${r.error}`}>
                {r.args}
                {!r.ok && <span className="text-bad"> → {r.error}</span>}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** How agents are using sgx: the recorded calls (docs/telemetry.md), refreshed while the screen is open. */
export function UsagePage() {
  const [window, setWindow] = useState("24h");
  const [tool, setTool] = useState("");
  const since = window || undefined;
  const summary = useQuery({ queryKey: ["usage", window, tool], queryFn: () => api.usage(since, tool || undefined), refetchInterval: REFETCH_MS });
  const calls = useQuery({ queryKey: ["usage-trace", window, tool], queryFn: () => api.usageTrace(300, since, tool || undefined), refetchInterval: REFETCH_MS });

  const s = summary.data;
  const totals = s?.totals;
  const rows = calls.data?.calls ?? [];
  const busiest = Math.max(1, ...(s?.tools ?? []).map((x) => x.calls));
  const errorRate = totals && totals.calls ? (100 * totals.errors) / totals.calls : 0;

  return (
    <main className="analysis-page">
      <Panel
        title="Tool usage"
        sub={s ? <>{fmt(totals?.calls ?? 0)} calls · {fmt(totals?.sessions ?? 0)} sessions</> : "reading the recorded calls"}
        meta={
          <>
            <label htmlFor="usage-window" className="text-mut">Window</label>
            <select id="usage-window" value={window} onChange={(e) => setWindow(e.target.value)} className="h-7 rounded-md border border-line bg-panel px-2 font-mono text-[11.5px] text-tx">
              {WINDOWS.map((w) => <option key={w.value} value={w.value}>{w.label}</option>)}
            </select>
            {tool && <button type="button" onClick={() => setTool("")} className="rounded-md border border-line px-2 py-[3px] font-mono text-[11.5px] text-tx hover:bg-hov">{tool} ✕</button>}
          </>
        }
      >
        {summary.isPending ? <Empty>Loading usage…</Empty> : summary.error ? <ErrorNote error={summary.error} /> : !totals || totals.calls === 0 ? (
          <Empty>Nothing recorded in this window. Point an agent at this repository, or run <span className="data-mono">sgx mcp</span>.</Empty>
        ) : (
          <>
            <div className="grid grid-cols-4 max-[760px]:grid-cols-2">
              <Tile label="Calls" value={fmt(totals.calls)} note={`${fmt(totals.tools)} tools · ${fmt(totals.sessions)} sessions`} />
              <Tile label="Tokens returned" value={compact(totals.outTokens)} note={`${compact(Math.round(totals.outTokens / Math.max(1, totals.calls)))} per call`} />
              <Tile label="Saved by the ledger" value={compact(totals.savedTokens)} unit="tok" note={totals.savedTokens > 0 ? "bodies already sent" : "no repeats yet"} tone={totals.savedTokens > 0 ? "ok" : undefined} />
              <Tile
                label="Errors"
                value={`${errorRate.toFixed(1)}%`}
                note={`${fmt(totals.errors)} failed · ${fmt(totals.findings)} finding${totals.findings === 1 ? "" : "s"}`}
                tone={totals.errors ? "warn" : "ok"}
              />
              <Tile label="p50 latency" value={ms(totals.p50)} note={`p95 ${ms(totals.p95)}`} />
              <Tile label="Busiest tool" value={s.tools[0]?.tool ?? "—"} note={s.tools[0] ? `${fmt(s.tools[0].calls)} calls` : undefined} />
              <Tile label="First call" value={`${ago(totals.firstTs)} ago`} note={`last ${ago(totals.lastTs)} ago`} />
              <Tile label="Time in sgx" value={ms(totals.totalMs)} note="wall time across all calls" />
            </div>
            <CallsOverTime buckets={s.buckets.rows} stepMs={s.buckets.stepMs} />
            <div className="analysis-summary"><span>Calls per {s.buckets.stepMs >= 3_600_000 ? `${Math.round(s.buckets.stepMs / 3_600_000)}h` : `${Math.round(s.buckets.stepMs / 60_000)}m`} interval</span><span>Refreshes every {REFETCH_MS / 1000}s</span></div>
          </>
        )}
      </Panel>

      {s && totals && totals.calls > 0 && (
        <>
          <Panel title="Per tool" sub="select a row to filter the screen">
            <ToolTable rows={s.tools} busiest={busiest} onPick={setTool} picked={tool} />
          </Panel>

          <Panel title="Latency against tokens" sub="one point per call">
            {rows.length === 0 ? <Empty>No calls in this window.</Empty> : <CostChart rows={rows} />}
          </Panel>

          <Panel title="What follows what" sub="consecutive calls within one session">
            {s.transitions.length === 0 ? <Empty>No pairs yet.</Empty> : (
              <ul className="flex flex-wrap gap-1.5 p-3">
                {s.transitions.map((x) => (
                  <li key={`${x.from}-${x.to}`} className="rounded-md border border-line px-2 py-[3px] font-mono text-[11.5px]">
                    {x.from} <span className="text-dim">to</span> {x.to} <Val>×{x.count}</Val>
                  </li>
                ))}
              </ul>
            )}
          </Panel>

          <Panel title="Most repeated arguments" sub="the same question asked twice">
            {s.args.length === 0 ? <Empty>Nothing repeated.</Empty> : (
              <div className="overflow-auto">
                <table className={t.table}>
                  <thead><tr>{["Tool", "Arguments", "Calls", "Tokens", "Last"].map((l, i) => <th key={l} className={`${t.th} ${i >= 2 ? t.num : ""}`}>{l}</th>)}</tr></thead>
                  <tbody>
                    {s.args.map((a, i) => (
                      <tr key={`${a.tool}-${i}`} className="group/row hover:bg-hov">
                        <td className={`${t.td} font-mono text-[12px]`}>{a.tool}</td>
                        <td className={`${t.td} max-w-[460px] truncate font-mono text-[11.5px] text-mut`} title={a.args}>{a.args}</td>
                        <td className={`${t.td} ${t.num}`}>{a.count}</td>
                        <td className={`${t.td} ${t.num}`}>{compact(a.outTokens)}</td>
                        <td className={`${t.td} ${t.num}`}>{ago(a.lastTs)} ago</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Panel>

          {s.errors.length > 0 && (
            <Panel title="Errors" sub="what the agent asked for and did not get">
              <ul className="divide-y divide-line2">
                {s.errors.map((e, i) => (
                  <li key={`${e.tool}-${i}`} className="flex items-baseline gap-2 px-3 py-[6px] text-[12px]">
                    <Val>×{e.count}</Val>
                    <span className="font-mono">{e.tool}</span>
                    <span className="truncate text-bad" title={e.error}>{e.error}</span>
                    <span className="ml-auto text-[11px] text-mut">{ago(e.lastTs)} ago</span>
                  </li>
                ))}
              </ul>
            </Panel>
          )}

          <Panel title="Sessions" sub="one MCP server process, or one shell's CLI runs">
            <div className="overflow-auto">
              <table className={t.table}>
                <thead><tr>{["Session", "Surface", "Client", "Calls", "Errors", "Findings", "Tokens", "Started", "Last", "Tools"].map((l, i) => <th key={l} className={`${t.th} ${i >= 3 && i <= 6 ? t.num : ""}`}>{l}</th>)}</tr></thead>
                <tbody>
                  {s.sessions.map((x) => (
                    <tr key={x.id} className="group/row hover:bg-hov">
                      <td className={`${t.td} font-mono text-[11.5px]`}>{x.id.slice(0, 8)}</td>
                      <td className={`${t.td} text-mut`}>{x.surface}</td>
                      <td className={`${t.td} font-mono text-[11.5px]`}>{[x.client, x.clientVersion].filter(Boolean).join(" ") || "—"}</td>
                      <td className={`${t.td} ${t.num}`}>{fmt(x.calls)}</td>
                      <td className={`${t.td} ${t.num} ${x.errors ? "text-bad" : ""}`}>{x.errors || "—"}</td>
                      <td className={`${t.td} ${t.num} text-mut`}>{x.findings || "—"}</td>
                      <td className={`${t.td} ${t.num}`}>{compact(x.outTokens)}</td>
                      <td className={`${t.td} ${t.num}`}>{ago(x.startedTs)} ago</td>
                      <td className={`${t.td} ${t.num}`}>{ago(x.lastTs)} ago</td>
                      <td className={`${t.td} max-w-[300px] truncate font-mono text-[11.5px] text-mut`}>{x.tools.join(" ")}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Panel>

          <Panel title="Trace" sub="every recorded call, newest first" meta={<><Val>{rows.length}</Val> calls</>}>
            {calls.isPending ? <Empty>Loading the trace…</Empty> : calls.error ? <ErrorNote error={calls.error} /> : rows.length === 0 ? <Empty>No calls in this window.</Empty> : <Trace rows={rows} />}
          </Panel>
        </>
      )}
    </main>
  );
}
