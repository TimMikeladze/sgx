import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Empty, ErrorNote, FileLink, Panel, Val, tableClasses as t } from "@/components/bits";
import { api } from "@/lib/api";

export function ModulesPage() {
  const query = useQuery({ queryKey: ["modules"], queryFn: api.modules });
  const [selection, setSelection] = useState<{ from: string; to: string } | null>(null);
  const data = query.data;
  const cells = new Map(data?.cells.map((cell) => [`${cell.from}\0${cell.to}`, cell]));
  const selected = selection && cells.get(`${selection.from}\0${selection.to}`);
  return <main className="analysis-page">
    <Panel title="Directory dependencies" meta={data && <><Val>{data.modules.length}</Val> directories</>}>
      <p className="p-3 text-[11.5px] text-mut">Rows import columns. Select a count to inspect its file edges. Directories are grouped to two levels.</p>
      {query.isPending ? <Empty>Loading dependencies…</Empty> : query.error ? <ErrorNote error={query.error} /> : !data?.modules.length ? <Empty>No indexed directories yet.</Empty> : <>
        <div className="overflow-auto" tabIndex={0} role="region" aria-label="Scrollable dependency matrix">
          <table className="dependency-matrix">
            <caption className="sr-only">Directory import counts; cycle edges are labelled and highlighted.</caption>
            <thead><tr><th scope="col">Importer ↓ / dependency →</th>{data.modules.map((m, i) => <th scope="col" key={m.name} title={m.name}><span className="sr-only">{m.name} </span>{i + 1}</th>)}</tr></thead>
            <tbody>{data.modules.map((row, i) => <tr key={row.name}>
              <th scope="row"><span className="text-dim">{i + 1}.</span> {row.name}<span className="ml-2 text-dim">({row.files})</span></th>
              {data.modules.map((col) => {
                const cell = cells.get(`${row.name}\0${col.name}`);
                return <td key={col.name}>{cell ? <button type="button" className={cell.cycle ? "matrix-count matrix-cycle" : "matrix-count"} aria-pressed={selected === cell} aria-label={`${row.name} imports ${col.name}: ${cell.count} imports${cell.cycle ? ", cycle" : ""}`} title={`${row.name} → ${col.name}${cell.cycle ? " · cycle" : ""}`} onClick={() => setSelection({ from: row.name, to: col.name })}>{cell.count}{cell.cycle && <span aria-hidden>*</span>}</button> : <span className="text-dim">·</span>}</td>;
              })}
            </tr>)}</tbody>
          </table>
        </div>
        <div className="analysis-summary"><span><Val>{data.cells.reduce((sum, c) => sum + c.count, 0)}</Val> imports · file counts in parentheses</span><span className={data.cycles.length ? "text-warn" : "text-mut"}><Val>{data.cycles.length}</Val> cycle groups · * cycle edge</span></div>
      </>}
    </Panel>
    {!!data?.cycles.length && <Panel title="Cycle groups" sub="mutually reachable directories"><ul className="divide-y divide-line2">{data.cycles.map((cycle) => <li key={cycle.join("\0")} className="break-words px-3 py-2 font-mono text-[12px] text-warn">{cycle.join(" ↔ ")}</li>)}</ul></Panel>}
    <Panel title="Import edges" sub={selected ? `${selected.from} → ${selected.to}` : "select a matrix cell"}>
      {!selected ? <Empty>Select an import count above to see the files behind it.</Empty> : <div className="overflow-auto"><table className={t.table}><thead><tr><th className={t.th}>Importer</th><th className={t.th}>Dependency</th><th className={`${t.th} ${t.num}`}>Imports</th></tr></thead><tbody>{selected.edges.map((edge) => <tr key={`${edge.from}\0${edge.to}`} className="group/row hover:bg-hov"><td className={t.td}><FileLink path={edge.from} /></td><td className={t.td}><FileLink path={edge.to} /></td><td className={`${t.td} ${t.num}`}>{edge.count}</td></tr>)}</tbody></table></div>}
    </Panel>
  </main>;
}
