import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { Empty, ErrorNote, FileLink, Panel, Val, tableClasses as t } from "@/components/bits";
import { api } from "@/lib/api";
import { HotspotsChart } from "./hotspots-chart";

export function HotspotsPage() {
  const query = useQuery({ queryKey: ["hotspots", 100], queryFn: () => api.hotspots(100) });
  const navigate = useNavigate();
  const [directory, setDirectory] = useState("*");
  const [churn, setChurn] = useState("*");
  const rows = query.data?.hotspots ?? [];
  const directories = [...new Set(rows.map((r) => r.path.includes("/") ? r.path.split("/")[0]! : "."))].sort();
  const visible = rows.filter((r) => (directory === "*" || (r.path.includes("/") ? r.path.split("/")[0] : ".") === directory) && (churn === "*" || r.churn90d === Number(churn)));
  return <main className="analysis-page">
    <Panel title="Churn × complexity" meta={<><Val>{rows.length}</Val> files</>}>
      <p className="p-3 text-[11.5px] text-mut">Frequently changed, complex files with many dependents deserve a closer look. Complexity uses a square-root axis. Nearby bubbles spread horizontally by up to <span className="data-mono">0.32</span> commits to reduce overlap; tooltips and the table show exact values. Bubble area shows fan-in; select a bubble to open its file.</p>
      <div className="flex flex-wrap items-center gap-2 px-3 pb-3 text-[11.5px] text-mut">
        <label htmlFor="hotspots-directory">Directory</label>
        <select id="hotspots-directory" value={directory} onChange={(event) => setDirectory(event.target.value)} className="h-7 rounded-md border border-line bg-panel px-2 font-mono text-tx"><option value="*">All directories</option>{directories.map((dir) => <option key={dir} value={dir}>{dir}</option>)}</select>
        <label htmlFor="hotspots-churn">Commits / 90d</label>
        <select id="hotspots-churn" value={churn} onChange={(event) => setChurn(event.target.value)} className="h-7 rounded-md border border-line bg-panel px-2 font-mono text-tx"><option value="*">All counts</option>{[...new Set(rows.map((r) => r.churn90d))].sort((a, b) => a - b).map((n) => <option key={n} value={n}>{n}</option>)}</select>
      </div>
      {query.isPending ? <Empty>Loading hotspots…</Empty> : query.error ? <ErrorNote error={query.error} /> : !visible.length ? <Empty>No files match these filters.</Empty> : <HotspotsChart rows={visible} onSelect={(path) => void navigate({ to: "/file/$", params: { _splat: path } })} />}
      <div className="analysis-summary"><span>Top <Val>100</Val> non-test files by score</span><span>Score = normalized churn × complexity × ln(1 + fan-in)</span></div>
    </Panel>
    <Panel title="Ranked files" sub="highest score first">
      {!visible.length ? <Empty>No ranked files match these filters.</Empty> : <div className="overflow-auto"><table className={t.table}><thead><tr>{["File", "Score", "Churn / 90d", "Complexity", "Fan-in", "Lines"].map((label, i) => <th key={label} className={`${t.th} ${i ? t.num : ""}`}>{label}</th>)}</tr></thead><tbody>{visible.map((row) => <tr key={row.path} className="group/row hover:bg-hov"><td className={`${t.td} max-w-[360px]`}><FileLink path={row.path} /></td>{[row.score.toFixed(2), row.churn90d, row.complexity, row.fanIn, row.loc].map((value, i) => <td key={i} className={`${t.td} ${t.num}`}>{value}</td>)}</tr>)}</tbody></table></div>}
    </Panel>
  </main>;
}
