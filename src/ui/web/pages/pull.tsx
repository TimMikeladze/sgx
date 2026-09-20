import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Empty, ErrorNote, FileLink, HandlePill, Panel, PathText, Val, tableClasses as t } from "@/components/bits";
import { Badge } from "@/components/ui/badge";
import { api } from "@/lib/api";

const day = (ts: number) => (ts ? new Date(ts * 1000).toISOString().slice(0, 16).replace("T", " ") : "—");

/**
 * One pull request read through the graph: the files it changes, the symbols in them, everything
 * that reaches those symbols, the tests to run, and the repositories downstream of the package.
 */
export function PullPage({ number }: { number: number }) {
  const query = useQuery({ queryKey: ["github", "pr", number], queryFn: () => api.pull(number) });
  const r = query.data;
  if (query.isPending) return <main className="analysis-page"><Panel title={`Pull request #${number}`}><Empty>Loading…</Empty></Panel></main>;
  if (query.error) return <main className="analysis-page"><Panel title={`Pull request #${number}`}><ErrorNote error={query.error} /></Panel></main>;
  if (!r) return <main className="analysis-page"><Panel title={`Pull request #${number}`}><Empty>Not found.</Empty></Panel></main>;
  const p = r.pull;
  return (
    <main className="analysis-page">
      <Panel
        title={`#${p.number} ${p.title}`}
        sub={`${p.state}${p.draft ? " · draft" : ""} · ${p.author} · ${p.head} → ${p.base}`}
        meta={<><Link to="/github" className="text-mut hover:underline">All pull requests</Link><span>{day(p.updatedTs)}</span></>}
      >
        <div className="flex flex-wrap items-center gap-2 px-3 py-2 text-[11.5px] text-mut">
          {p.labels.map((l) => <Badge key={l}>{l}</Badge>)}
          <span><Val>{p.files.length}</Val> files</span>
          <span className="text-ok">+{p.additions}</span>
          <span className="text-bad">−{p.deletions}</span>
          <span>{p.reviewDecision.toLowerCase().replace("_", " ") || "no decision"}</span>
          {p.checks.map((c) => (
            <span key={c.id} className={c.conclusion === "failure" ? "text-bad" : "text-ok"}>{c.name} {c.conclusion || c.status}</span>
          ))}
        </div>
        {p.body && <pre className="whitespace-pre-wrap border-t border-line2 px-3 py-2 font-mono text-[11.5px] text-mut">{p.body}</pre>}
        <div className="analysis-summary">
          <span>{r.summary}</span>
          <span>{r.unindexed.length > 0 ? `${r.unindexed.length} changed files are not in the graph` : "every changed file is indexed"}</span>
        </div>
      </Panel>

      <Panel title="Changed files" meta={<><Val>{p.files.length}</Val> files</>}>
        <div className="max-h-[300px] overflow-auto">
          <table className={t.table}>
            <thead><tr>{["", "Path", "+", "−"].map((l, i) => <th key={i} className={`${t.th} ${i >= 2 ? t.num : ""}`}>{l}</th>)}</tr></thead>
            <tbody>
              {p.files.map((f) => (
                <tr key={f.path} className="group/row hover:bg-hov">
                  <td className={`${t.td} text-[11.5px] text-mut`}>{f.status}</td>
                  <td className={`${t.td} max-w-[520px]`}>{r.indexed.includes(f.path) ? <FileLink path={f.path} /> : <PathText path={f.path} />}</td>
                  <td className={`${t.td} ${t.num} text-ok`}>{f.additions}</td>
                  <td className={`${t.td} ${t.num} text-bad`}>{f.deletions}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Panel>

      <Panel title="Blast radius" sub={r.impact?.summary ?? "no indexed symbols"} meta={<><Val>{r.symbols.length}</Val> symbols changed</>}>
        {!r.impact || r.impact.callers.length === 0 ? (
          <Empty>Nothing in the graph reaches these symbols.</Empty>
        ) : (
          <div className="max-h-[380px] overflow-auto">
            <table className={t.table}>
              <thead><tr>{["Handle", "Symbol", "Location", "Via", "Depth", "Confidence"].map((l, i) => <th key={l} className={`${t.th} ${i >= 4 ? t.num : ""}`}>{l}</th>)}</tr></thead>
              <tbody>
                {r.impact.callers.map((c) => (
                  <tr key={c.handle} className="group/row hover:bg-hov">
                    <td className={t.td}><HandlePill handle={c.handle} /></td>
                    <td className={`${t.td} max-w-[320px] truncate font-mono text-[12px]`}>{c.qualname || "—"}</td>
                    <td className={`${t.td} max-w-[320px]`}><FileLink path={c.path} line={c.line} /></td>
                    <td className={`${t.td} text-[11.5px] text-mut`}>{c.via}</td>
                    <td className={`${t.td} ${t.num}`}>{c.depth}</td>
                    <td className={`${t.td} ${t.num} ${c.confidence < 1 ? "text-warn" : ""}`}>{c.confidence.toFixed(2)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <div className="analysis-summary">
          <span>{r.impact?.tests.length ? `Tests to run: ${r.impact.tests.join(" ")}` : "No test reaches these symbols."}</span>
          <span>{r.impact?.cochange.length ? `Changes with: ${r.impact.cochange.map((c) => `${c.path} (${Math.round(c.support * 100)}%)`).join(" · ")}` : "No co-change partners."}</span>
        </div>
      </Panel>

      <Panel title="Downstream repositories" sub="repositories importing a package this one publishes" meta={<><Val>{r.consumers.length}</Val> repos</>}>
        {r.consumers.length === 0 ? (
          <Empty>No other repository in the workspace imports this one.</Empty>
        ) : (
          <table className={t.table}>
            <thead><tr>{["Repository", "Package", "Importing files"].map((l) => <th key={l} className={t.th}>{l}</th>)}</tr></thead>
            <tbody>
              {r.consumers.map((c) => (
                <tr key={`${c.repo}\0${c.package}`} className="group/row hover:bg-hov">
                  <td className={`${t.td} font-mono text-[12px]`}>{c.repo}</td>
                  <td className={`${t.td} font-mono text-[12px] text-acc`}>{c.package}</td>
                  <td className={`${t.td} max-w-[520px] truncate font-mono text-[11.5px] text-mut`} title={c.files.join("\n")}>{c.files.join(", ")}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Panel>

      <Panel title="Reviewers" sub="the people whose commits own these files" meta={<><Val>{r.suggestedReviewers.length}</Val> suggested</>}>
        {r.suggestedReviewers.length === 0 ? (
          <Empty>No mined history for these files.</Empty>
        ) : (
          <ul className="divide-y divide-line2">
            {r.suggestedReviewers.map((v) => (
              <li key={v.email} className="flex items-baseline justify-between gap-3 px-3 py-2 text-[12px]">
                <span>{v.name || v.email}</span>
                <span className="font-mono text-[11.5px] text-mut">{v.files} files · {Math.round(v.share * 100)}% of their commits</span>
              </li>
            ))}
          </ul>
        )}
        {p.reviews.length > 0 && (
          <ul className="divide-y divide-line2 border-t border-line">
            {p.reviews.map((v) => (
              <li key={v.id} className="px-3 py-2 text-[12px]">
                <b className="font-medium">{v.author}</b> <span className={v.state === "CHANGES_REQUESTED" ? "text-warn" : v.state === "APPROVED" ? "text-ok" : "text-mut"}>{v.state.toLowerCase().replace("_", " ")}</span>
                <span className="ml-2 text-mut">{v.body}</span>
              </li>
            ))}
          </ul>
        )}
      </Panel>
    </main>
  );
}
