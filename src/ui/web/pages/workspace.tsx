import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Empty, ErrorNote, Panel, Val, tableClasses as t } from "@/components/bits";
import { api } from "@/lib/api";
import { fmt } from "@/lib/format";
import { setCurrentRepo, useRepo } from "@/lib/repo";

/** Projects, repositories and the cross-repo import links the registry derived from package names. */
export function WorkspacePage() {
  const query = useQuery({ queryKey: ["workspace"], queryFn: api.workspace });
  const queryClient = useQueryClient();
  const current = useRepo();
  const data = query.data;
  const byProject = new Map<string, NonNullable<typeof data>["repos"]>();
  for (const r of data?.repos ?? []) byProject.set(r.project, [...(byProject.get(r.project) ?? []), r]);
  const open = (slug: string) => {
    setCurrentRepo(slug);
    queryClient.clear();
  };
  return (
    <main className="analysis-page">
      <Panel
        title={`Workspace ${data?.workspace ?? ""}`}
        sub={data ? `${data.projects.length || byProject.size} projects · ${data.repos.length} repositories` : undefined}
        meta={data && <><Val>{fmt(data.totals.files)}</Val> files · <Val>{fmt(data.totals.symbols)}</Val> symbols · <Val>{fmt(data.totals.edges)}</Val> edges</>}
      >
        {query.isPending ? (
          <Empty>Loading workspace…</Empty>
        ) : query.error ? (
          <ErrorNote error={query.error} />
        ) : !data?.repos.length ? (
          <Empty>No repositories. Register some with `sgx repo add &lt;path&gt;` or `sgx repo scan ~/work`.</Empty>
        ) : (
          <div className="overflow-auto">
            <table className={t.table}>
              <thead>
                <tr>
                  {["Project", "Repository", "Branch", "Files", "Symbols", "Edges", "Epoch", "Publishes"].map((label, i) => (
                    <th key={label} className={`${t.th} ${i >= 3 && i <= 6 ? t.num : ""}`}>{label}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {[...byProject].sort((a, b) => (a[0] < b[0] ? -1 : 1)).flatMap(([project, repos]) =>
                  repos.map((r) => (
                    <tr key={r.repo} className="group/row hover:bg-hov">
                      <td className={t.td}>{project}</td>
                      <td className={t.td}>
                        <button
                          type="button"
                          onClick={() => open(r.repo)}
                          aria-current={r.repo === current ? "true" : undefined}
                          className={`font-mono text-[12px] hover:underline ${r.repo === current ? "text-acc" : "text-tx"}`}
                          title={r.root}
                        >
                          {r.repo}
                        </button>
                        {!r.present && <span className="ml-2 text-[11px] text-bad">missing</span>}
                      </td>
                      <td className={`${t.td} font-mono text-[12px] text-mut`}>{r.branch ?? "—"}</td>
                      <td className={`${t.td} ${t.num}`}>{fmt(r.files)}</td>
                      <td className={`${t.td} ${t.num}`}>{fmt(r.symbols)}</td>
                      <td className={`${t.td} ${t.num}`}>{fmt(r.edges)}</td>
                      <td className={`${t.td} ${t.num}`}>{r.epoch}</td>
                      <td className={`${t.td} max-w-[280px] truncate font-mono text-[11.5px] text-mut`} title={r.packages.join(", ")}>
                        {r.packages.join(", ") || "—"}
                      </td>
                    </tr>
                  )),
                )}
              </tbody>
            </table>
          </div>
        )}
        <div className="analysis-summary">
          <span>Each repository keeps its own graph; this page reads them side by side.</span>
          <span>{data?.languages.slice(0, 6).map((l) => `${l.lang} ${l.files}`).join(" · ")}</span>
        </div>
      </Panel>

      <Panel title="Cross-repo imports" sub="a repository importing a package another one publishes" meta={data && <><Val>{data.links.length}</Val> links</>}>
        {!data ? (
          <Empty>Loading…</Empty>
        ) : data.links.length === 0 ? (
          <Empty>No cross-repo imports found. Run `sgx repo link` after indexing to derive them.</Empty>
        ) : (
          <div className="overflow-auto">
            <table className={t.table}>
              <thead>
                <tr>
                  {["From", "Imports", "Published by", "Files"].map((label, i) => (
                    <th key={label} className={`${t.th} ${i === 3 ? t.num : ""}`}>{label}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {data.links.map((l) => (
                  <tr key={`${l.fromRepo}\0${l.toRepo}\0${l.package}`} className="group/row hover:bg-hov">
                    <td className={`${t.td} font-mono text-[12px]`}>{l.fromRepo}</td>
                    <td className={`${t.td} font-mono text-[12px] text-acc`}>{l.package}</td>
                    <td className={`${t.td} font-mono text-[12px]`}>{l.toRepo}</td>
                    <td className={`${t.td} ${t.num}`} title={l.files.join("\n")}>{l.count}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>
    </main>
  );
}
