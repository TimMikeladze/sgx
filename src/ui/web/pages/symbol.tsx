import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Copy } from "lucide-react";
import { useCallback, useState } from "react";
import { Dot, Empty, ErrorNote, FileLink, HandlePill, Meter, Panel, tableClasses } from "@/components/bits";
import { CodeBlock, Ladder, LadderNote, SYMBOL_LEVELS, useLevelKeys } from "@/components/ladder";
import { EditableNotes } from "@/components/notes";
import { OutlineStrip } from "@/components/strip";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { api, type SymbolDetail } from "@/lib/api";
import { fmt } from "@/lib/format";

type Neighbor = SymbolDetail["callers"][number];

const RISK = ["trivial", "moderate", "dangerous"];
const pct = (x: number) => `${Math.round(x * 100)}%`;

/** What the judge said about this symbol. Confidence is shown as given, never rounded to a verdict. */
function Concepts({ concepts }: { concepts: SymbolDetail["concepts"] }) {
  const best = concepts[0]!;
  return (
    <Panel
      title="Concepts"
      sub="assigned by the semantic pass"
      meta={<span className="font-mono">api {pct(best.api)} · risk {RISK[Math.round(best.risk)] ?? "unknown"}</span>}
    >
      <ul className="flex flex-col gap-1.5 p-3">
        {concepts.map((c) => (
          <li key={c.concept} className="flex items-center gap-3">
            <Link to="/concepts" className="w-32 flex-none truncate font-mono text-[12px] text-acc hover:underline">{c.concept}</Link>
            <span className="min-w-0 flex-1"><Meter value={c.confidence * 100} warn={c.confidence < 0.6} /></span>
            <span className="w-10 flex-none text-right font-mono text-[11.5px] tabular-nums text-mut">{pct(c.confidence)}</span>
          </li>
        ))}
      </ul>
    </Panel>
  );
}

const SHOWN = 8;

function Neighbors({ title, sub, rows, total }: { title: string; sub: string; rows: Neighbor[]; total: number }) {
  const [all, setAll] = useState(false);
  const shown = all ? rows : rows.slice(0, SHOWN);
  return (
    <Panel title={title} sub={sub} meta={<span className="font-mono">{fmt(total)}</span>}>
      {rows.length === 0 ? (
        <Empty>None in the graph.</Empty>
      ) : (
        <div className="overflow-x-auto"><table className={tableClasses.table}>
          <thead>
            <tr>
              <th className={tableClasses.th}>handle</th>
              <th className={tableClasses.th}>symbol</th>
              <th className={`${tableClasses.th} max-[760px]:hidden`}>location</th>
              <th className={`${tableClasses.th} text-right`}>conf</th>
            </tr>
          </thead>
          <tbody>
            {shown.map((n) => (
              <tr key={`${n.handle}${n.edge}`} className="group/row hover:bg-hov">
                <td className={tableClasses.td}>
                  <HandlePill handle={n.handle} />
                </td>
                <td className={`${tableClasses.td} max-w-[220px] truncate font-mono text-[12px]`} title={`${n.edge} · ${n.qualname}`}>
                  <Link to="/symbol/$handle" params={{ handle: n.handle }} className="hover:underline">
                    {n.qualname}
                  </Link>
                </td>
                <td className={`${tableClasses.td} max-w-[200px] max-[760px]:hidden`}>
                  <FileLink path={n.path} line={n.line} />
                </td>
                <td className={`${tableClasses.td} ${tableClasses.num}`}>
                  <span className="inline-flex items-center gap-2">
                    <span className="w-11">
                      <Meter value={n.confidence * 100} warn={n.confidence < 0.6} />
                    </span>
                    {n.confidence.toFixed(2)}
                  </span>
                </td>
              </tr>
            ))}
          </tbody>
        </table></div>
      )}
      {rows.length > SHOWN && (
        <button className="block w-full border-t border-line px-3.5 py-1.5 text-left text-[11.5px] text-mut hover:bg-hov" onClick={() => setAll(!all)}>
          {all ? "Show fewer" : `+ ${fmt(rows.length - SHOWN)} more`}
          {total > rows.length && !all ? ` (${fmt(total)} in total)` : ""}
        </button>
      )}
    </Panel>
  );
}

function Stat({ label, value, unit }: { label: string; value: string; unit?: string }) {
  return (
    <div className="border-r border-line px-3.5 py-2.5 last:border-r-0 max-[760px]:border-b">
      <small className="block text-[11px] text-mut">{label}</small>
      <b className="font-mono text-[20px] font-medium tracking-[-0.02em] tabular-nums">{value}</b>
      {unit && <i className="ml-1 font-mono text-[11px] not-italic text-mut">{unit}</i>}
    </div>
  );
}

function SymbolBody({ s }: { s: SymbolDetail }) {
  const [level, setLevel] = useState<0 | 1 | 2 | 3>(2);
  useLevelKeys(useCallback((l) => setLevel(l), []));
  const file = useQuery({ queryKey: ["file", s.path], queryFn: () => api.file(s.path) });
  const impact = s.impact;
  const ext = s.path.slice(s.path.lastIndexOf(".") + 1);
  const lines = s.endLine - s.startLine + 1;
  const callerTotal = impact?.callerCount ?? s.callers.length;
  const tests = impact?.tests ?? [];
  const cochange = impact?.cochange ?? [];
  return (
    <main className="px-5 pb-8 pt-4 max-[760px]:p-3">
      <div className="flex flex-wrap items-center gap-2.5">
        <span className="rounded-[4px] bg-accbg px-[7px] py-px font-mono text-[11px] font-medium text-acc">{s.kind}</span>
        <h2 className="min-w-0 break-all font-mono text-[20px] font-medium leading-tight tracking-[-0.02em]">{s.qualname || s.name}</h2>
        <HandlePill handle={s.handle} link={false} />
        {s.exported && <Badge>exported</Badge>}
        <Badge>{ext}</Badge>
        <Button variant="ghost" aria-label="Copy handle" onClick={() => void navigator.clipboard?.writeText(s.handle)} className="h-6 px-1.5 max-[760px]:hidden">
          <Copy strokeWidth={1.5} />
          <span className="font-mono text-[10.5px] text-dim">copy</span>
        </Button>
      </div>
      <div className="mt-2 break-words font-mono text-[12.5px] leading-normal text-mut">{s.signature}</div>
      <div className="mt-1 break-all font-mono text-[12px] text-mut">
        <Link to="/file/$" params={{ _splat: s.path }} className="text-acc hover:underline">
          {s.path}
        </Link>
        :{s.startLine}–{s.endLine} · {fmt(lines)} lines
        {cochange.length > 0 && ` · ${cochange.length} co-change files`}
      </div>
      {s.doc && <p className="mt-2 max-w-[80ch] whitespace-pre-wrap break-words text-[12.5px] text-mut">{s.doc}</p>}

      <div className="my-4 grid grid-cols-5 rounded-lg border border-line bg-panel max-[760px]:grid-cols-2">
        <Stat label="Callers" value={fmt(callerTotal)} unit={impact ? `${fmt(impact.callerFiles)} files` : undefined} />
        <Stat label="Callees" value={fmt(s.callees.length)} />
        <Stat label="Tests" value={fmt(tests.length)} unit="files" />
        <Stat label="Co-change" value={fmt(cochange.length)} unit="files" />
        <Stat label="Lines" value={fmt(lines)} />
      </div>

      {s.concepts.length > 0 && <Concepts concepts={s.concepts} />}

      <div className="grid grid-cols-[minmax(0,1fr)_360px] items-start gap-4 max-[1240px]:grid-cols-1">
        <div className="flex min-w-0 flex-col gap-4">
          <Panel title="Fidelity ladder" meta={<span className="flex items-center gap-1.5"><Dot tone="ok" />same text the agent gets · token counts are estimates</span>}>
            <Ladder levels={s.ladder} labels={SYMBOL_LEVELS} selected={level} onSelect={setLevel} />
            <LadderNote levels={s.ladder} selected={level} />
            <CodeBlock text={s.ladder[level]!.text} />
          </Panel>
          <Panel title="Also in this file" sub={file.data ? `${file.data.path.split("/").pop()} · ${fmt(file.data.loc)} lines · ${fmt(file.data.symbols.length)} symbols` : s.path}>
            {file.data ? (
              <>
                <OutlineStrip symbols={file.data.symbols} current={s.handle} />
                <div className="px-3.5 pb-2.5 pt-2 font-mono text-[11px] text-mut">
                  width = lines · highlighted = {s.name} ·{" "}
                  <Link to="/file/$" params={{ _splat: s.path }} className="text-acc hover:underline">
                    open file outline →
                  </Link>
                </div>
              </>
            ) : file.isError ? (
              <ErrorNote error={file.error} />
            ) : (
              <Empty>Loading…</Empty>
            )}
          </Panel>
        </div>
        <div className="flex min-w-0 flex-col gap-4">
          <Panel title="Tests" meta={<span className="font-mono">{tests.length} linked</span>}>
            {tests.length === 0 ? (
              <Empty>No test reaches this symbol.</Empty>
            ) : (
              <ul>
                {tests.map((t) => (
                  <li key={t} className="flex items-center gap-2 border-b border-line2 px-3.5 py-1.5 last:border-b-0">
                    <Dot tone="ok" />
                    <span className="min-w-0 flex-1">
                      <FileLink path={t} />
                    </span>
                  </li>
                ))}
              </ul>
            )}
            <div className="border-t border-line px-3.5 py-1.5 font-mono text-[11px] text-mut">sgx tests {s.handle}</div>
          </Panel>
          <Panel title="Impact" sub={impact ? `depth ${impact.depth}` : undefined}>
            {impact ? (
              <>
                <p className="px-3.5 py-2 text-[12px] text-mut">{impact.summary}</p>
                {cochange.map((c) => (
                  <div key={c.path} className="flex items-center gap-2 border-t border-line2 px-3.5 py-1.5">
                    <span className="min-w-0 flex-1">
                      <FileLink path={c.path} />
                    </span>
                    <span className="w-11">
                      <Meter value={c.support * 100} warn={c.support < 0.5} />
                    </span>
                    <span className="w-9 text-right font-mono text-[11.5px] tabular-nums text-mut" title={`changed together in ${c.count} commits`}>
                      {c.support.toFixed(2)}
                    </span>
                  </div>
                ))}
              </>
            ) : (
              <Empty>No impact data.</Empty>
            )}
          </Panel>
          <Panel title="Notes" meta={<span className="font-mono">{s.notes.length} anchored</span>}>
            <EditableNotes handle={s.handle} notes={s.notes} />
          </Panel>
        </div>
      </div>

      <div className="mt-4 grid grid-cols-2 items-start gap-4 max-[1240px]:grid-cols-1">
        <Neighbors title="Callers · blast radius" sub="sorted by confidence" rows={s.callers} total={callerTotal} />
        <Neighbors title="Callees" sub="sorted by confidence" rows={s.callees} total={s.callees.length} />
      </div>
    </main>
  );
}

export function SymbolPage({ handle }: { handle: string }) {
  const q = useQuery({ queryKey: ["symbol", handle], queryFn: () => api.symbol(handle), retry: false });
  if (q.isError)
    return (
      <main className="px-5 pt-4 max-[760px]:p-3">
        <Panel title={handle}>
          <ErrorNote error={q.error} />
        </Panel>
      </main>
    );
  if (!q.data) return <main className="px-5 pt-4 text-[12px] text-mut max-[760px]:p-3">Loading {handle}…</main>;
  return <SymbolBody s={q.data} />;
}

export function SymbolIndexPage() {
  return (
    <main className="px-5 pb-8 pt-4 max-[760px]:p-3">
      <Panel title="Symbols" sub="signature, callers, impact and the L0–L3 ladder">
        <Empty>
          Pick a symbol to open it.{" "}
          <Link to="/search" search={{ q: "" }} className="text-acc hover:underline">
            Search for one
          </Link>
          , or press <kbd className="rounded-[4px] border border-line px-1 font-mono text-[10px] text-dim">/</kbd>.
        </Empty>
      </Panel>
    </main>
  );
}
