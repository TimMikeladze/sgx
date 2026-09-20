import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useCallback, useState } from "react";
import { Dot, Empty, ErrorNote, FileLink, HandlePill, Panel, tableClasses } from "@/components/bits";
import { CodeBlock, FILE_LEVELS, Ladder, LadderNote, useLevelKeys } from "@/components/ladder";
import { NoteList } from "@/components/notes";
import { OutlineStrip } from "@/components/strip";
import { Badge } from "@/components/ui/badge";
import { api, type FileDetail } from "@/lib/api";
import { fmt } from "@/lib/format";
import { cn } from "@/lib/utils";

function LinkRows({ rows, arrow }: { rows: FileDetail["imports"]; arrow: string }) {
  return (
    <ul>
      {rows.map((r) => (
        <li key={r.path} className="flex h-8 items-center gap-2 border-b border-line2 px-3.5 last:border-b-0">
          <span aria-hidden className="font-mono text-[12px] text-dim">{arrow}</span>
          <span className="min-w-0 flex-1">
            <FileLink path={r.path} />
          </span>
          <span className="font-mono text-[11.5px] tabular-nums text-mut">{r.count} {r.count === 1 ? "ref" : "refs"}</span>
        </li>
      ))}
    </ul>
  );
}

/** Pull requests already changing this file: what you would otherwise collide with at merge time. */
function InFlight({ path }: { path: string }) {
  const q = useQuery({ queryKey: ["github", "touching", path], queryFn: () => api.pullsTouching(path) });
  const pulls = q.data?.pulls ?? [];
  const open = pulls.filter((p) => p.state === "open");
  return (
    <Panel title="In flight" sub="pull requests changing this file" meta={<span className="font-mono">{open.length} open</span>}>
      {q.isPending ? (
        <Empty>Loading…</Empty>
      ) : pulls.length === 0 ? (
        <Empty>No pull request touches this file.</Empty>
      ) : (
        <ul>
          {pulls.map((p) => (
            <li key={p.number} className="flex items-center gap-2 border-b border-line2 px-3.5 py-1.5 last:border-b-0">
              <Link to="/github/$number" params={{ number: String(p.number) }} className="font-mono text-[12px] text-acc hover:underline">
                #{p.number}
              </Link>
              <span className={cn("text-[11px]", p.state === "open" ? "text-ok" : "text-mut")}>{p.state}</span>
              <span className="min-w-0 flex-1 truncate text-[12px]" title={p.title}>{p.title}</span>
              <span className="font-mono text-[11.5px] text-mut">{p.author}</span>
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}

function FileBody({ f }: { f: FileDetail }) {
  const [level, setLevel] = useState<0 | 1 | 2 | 3>(2);
  useLevelKeys(useCallback((l) => setLevel(l), []));
  const name = f.path.slice(f.path.lastIndexOf("/") + 1);
  const dir = f.path.slice(0, f.path.lastIndexOf("/") + 1);
  return (
    <main className="px-5 pb-8 pt-4 max-[760px]:p-3">
      <div className="flex flex-wrap items-center gap-2.5">
        <span className="rounded-[4px] bg-accbg px-[7px] py-px font-mono text-[11px] font-medium text-acc">file</span>
        <h2 className="min-w-0 break-all font-mono text-[20px] font-medium leading-tight tracking-[-0.02em]">{name}</h2>
        {f.lang && <Badge>{f.lang}</Badge>}
        <Badge>{fmt(f.loc)} lines</Badge>
      </div>
      <div className="mt-2 break-all font-mono text-[12px] text-mut">
        {dir}
        <b className="font-medium text-tx">{name}</b> · imported by {f.importedBy.length} files · imports {f.imports.length} · {f.symbols.length} symbols
      </div>

      <div className="mt-4 grid grid-cols-[minmax(0,1fr)_360px] items-start gap-4 max-[1240px]:grid-cols-1">
        <div className="flex min-w-0 flex-col gap-4">
          <Panel title="Fidelity ladder · file" meta={<span className="flex items-center gap-1.5"><Dot tone="ok" />token counts are estimates</span>}>
            <Ladder levels={f.ladder} labels={FILE_LEVELS} selected={level} onSelect={setLevel} />
            <LadderNote levels={f.ladder} selected={level} />
            {level === 2 && <p className="border-b border-line px-3.5 py-2 text-[11.5px] text-mut">L2 includes the heading. The outline body below is <span className="data-mono">~{fmt(f.outlineTokens)}</span> tokens (est.).</p>}
            <OutlineStrip symbols={f.symbols} />
            <div className="border-b border-line px-3.5 pb-2.5 pt-2 font-mono text-[11px] text-mut">each block is a symbol, width = lines · click to open</div>
            <CodeBlock text={f.ladder[level]!.text} numberFrom={level === 3 ? 1 : undefined} />
          </Panel>
          <Panel title="Outline" sub={`${fmt(f.symbols.length)} symbols · outline ~${fmt(f.outlineTokens)} tok of ~${fmt(f.fullTokens)} (est.)`}>
            {f.symbols.length === 0 ? (
              <Empty>No symbols in this file.</Empty>
            ) : (
              <div className="overflow-x-auto">
                <table className={tableClasses.table}>
                  <thead>
                    <tr>
                      <th className={cn(tableClasses.th, "text-right")}>Lines</th>
                      <th className={tableClasses.th}>Kind</th>
                      <th className={tableClasses.th}>Handle</th>
                      <th className={tableClasses.th}>Symbol</th>
                      <th className={`${tableClasses.th} text-right`}>Callers</th>
                      <th className={`${tableClasses.th} text-right`}>Tokens (est.)</th>
                    </tr>
                  </thead>
                  <tbody>
                    {f.symbols.map((s) => (
                      <tr key={s.handle} className="group/row hover:bg-hov">
                        <td className={cn(tableClasses.td, tableClasses.num, "data-mono text-mut")}>
                          {s.startLine}–{s.endLine}
                        </td>
                        <td className={cn(tableClasses.td, "font-mono text-[12px] text-mut")}>{s.kind}</td>
                        <td className={tableClasses.td}>
                          <HandlePill handle={s.handle} />
                        </td>
                        <td className={cn(tableClasses.td, "max-w-[360px] truncate font-mono text-[12px]")} style={{ paddingLeft: 12 + s.depth * 12 }} title={s.signature}>
                          <Link to="/symbol/$handle" params={{ handle: s.handle }} className="hover:underline">
                            {s.qualname.split(".").pop() || s.qualname}
                          </Link>
                          {s.exported && <span className="ml-2 text-[10.5px] text-dim">export</span>}
                        </td>
                        <td className={cn(tableClasses.td, tableClasses.num)}>{s.callers || "—"}</td>
                        <td className={cn(tableClasses.td, tableClasses.num)}>{fmt(s.tokens)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Panel>
        </div>
        <div className="flex min-w-0 flex-col gap-4">
          <Panel title="Imports · imported by" meta={<span className="font-mono">{f.imports.length} / {f.importedBy.length}</span>}>
            {f.imports.length + f.importedBy.length === 0 ? <Empty>No import edges.</Empty> : (
              <div className="import-list overflow-y-auto" tabIndex={0} role="region" aria-label="Imports and importers">
                <LinkRows rows={f.imports} arrow="→" />
                <LinkRows rows={f.importedBy} arrow="←" />
              </div>
            )}
          </Panel>
          <InFlight path={f.path} />
          <Panel title="Tests" meta={<span className="font-mono">{f.tests.length} files</span>}>
            {f.tests.length === 0 ? (
              <Empty>No test reaches this file.</Empty>
            ) : (
              <ul>
                {f.tests.map((t) => (
                  <li key={t} className="flex items-center gap-2 border-b border-line2 px-3.5 py-1.5 last:border-b-0">
                    <Dot tone="ok" />
                    <span className="min-w-0 flex-1">
                      <FileLink path={t} />
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </Panel>
          <Panel title="Notes" meta={<span className="font-mono">{f.notes.filter((n) => n.stale).length} stale</span>}>
            <NoteList notes={f.notes} />
          </Panel>
        </div>
      </div>
    </main>
  );
}

export function FilePage({ path }: { path: string }) {
  const q = useQuery({ queryKey: ["file", path], queryFn: () => api.file(path), retry: false });
  if (q.isError)
    return (
      <main className="px-5 pt-4 max-[760px]:p-3">
        <Panel title={path}>
          <ErrorNote error={q.error} />
        </Panel>
      </main>
    );
  if (!q.data) return <main className="px-5 pt-4 text-[12px] text-mut max-[760px]:p-3">Loading {path}…</main>;
  return <FileBody f={q.data} />;
}

export function FileIndexPage() {
  const q = useQuery({ queryKey: ["hotspots", 30], queryFn: () => api.hotspots(30) });
  return (
    <main className="px-5 pb-8 pt-4 max-[760px]:p-3">
      <Panel title="Files" sub="busiest first (churn × complexity × fan-in)">
        {q.isError ? (
          <ErrorNote error={q.error} />
        ) : !q.data ? (
          <Empty>Loading…</Empty>
        ) : q.data.hotspots.length === 0 ? (
          <Empty>No files ranked yet. Open one from a symbol page or search.</Empty>
        ) : (
          <ul>
            {q.data.hotspots.map((h) => (
              <li key={h.path} className="flex items-center gap-3 border-b border-line2 px-3.5 py-1.5 last:border-b-0">
                <span className="min-w-0 flex-1">
                  <FileLink path={h.path} />
                </span>
                <span className="font-mono text-[11.5px] tabular-nums text-mut">{fmt(h.loc)} lines</span>
              </li>
            ))}
          </ul>
        )}
      </Panel>
    </main>
  );
}
