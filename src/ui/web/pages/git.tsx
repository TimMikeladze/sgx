import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Dot, Empty, ErrorNote, Panel, PathText, Val, tableClasses as t } from "@/components/bits";
import { api, type CommitRow } from "@/lib/api";
import { fmt } from "@/lib/format";

const day = (ts: number) => (ts ? new Date(ts * 1000).toISOString().slice(0, 10) : "—");

/** Local git: where the tree is right now, what has been committed, and who has been committing. */
export function GitPage() {
  const overview = useQuery({ queryKey: ["git"], queryFn: api.git });
  const commits = useQuery({ queryKey: ["git", "commits"], queryFn: () => api.gitCommits(100) });
  const authors = useQuery({ queryKey: ["git", "authors"], queryFn: () => api.gitAuthors(20) });
  const [selected, setSelected] = useState<CommitRow | null>(null);
  const o = overview.data;
  const w = o?.worktree;
  const changes = w ? [...w.staged.map((e) => ({ ...e, where: "staged" })), ...w.unstaged.map((e) => ({ ...e, where: "unstaged" })), ...w.untracked.map((p) => ({ path: p, index: "?", worktree: "?", where: "untracked" }))] : [];
  return (
    <main className="analysis-page">
      <Panel
        title="Working tree"
        sub={o ? `${o.branch ?? "detached"}${w?.upstream ? ` → ${w.upstream}` : ""}` : undefined}
        meta={o && <><Dot tone={w?.clean ? "ok" : "warn"} />{w?.clean ? "clean" : `${changes.length} changed`} · <Val>{fmt(o.commits)}</Val> commits · <Val>{o.authors}</Val> authors</>}
      >
        {overview.isPending ? (
          <Empty>Reading git…</Empty>
        ) : overview.error ? (
          <ErrorNote error={overview.error} />
        ) : changes.length === 0 ? (
          <Empty>Working tree clean at {o?.head?.slice(0, 7) ?? "no commits"}.</Empty>
        ) : (
          <div className="max-h-[280px] overflow-auto">
            <table className={t.table}>
              <thead><tr>{["State", "Status", "Path"].map((l) => <th key={l} className={t.th}>{l}</th>)}</tr></thead>
              <tbody>
                {changes.map((c) => (
                  <tr key={`${c.where}\0${c.path}`} className="group/row hover:bg-hov">
                    <td className={`${t.td} text-[11.5px] text-mut`}>{c.where}</td>
                    <td className={`${t.td} font-mono text-[12px] text-warn`}>{c.where === "staged" ? c.index : c.worktree}</td>
                    <td className={`${t.td} max-w-[520px]`}><PathText path={c.path} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <div className="analysis-summary">
          <span>{o?.branches.length ?? 0} branches · {o?.tags.length ?? 0} tags · {o?.remotes.map((r) => r.name).join(", ") || "no remotes"}</span>
          <span>{w && (w.ahead || w.behind) ? `ahead ${w.ahead}, behind ${w.behind}` : "in step with upstream"}</span>
        </div>
      </Panel>

      <Panel title="Commits" sub="mined history, newest first" meta={commits.data && <><Val>{commits.data.commits.length}</Val> shown</>}>
        {commits.isPending ? (
          <Empty>Loading commits…</Empty>
        ) : commits.error ? (
          <ErrorNote error={commits.error} />
        ) : !commits.data?.commits.length ? (
          <Empty>No history mined yet.</Empty>
        ) : (
          <div className="max-h-[420px] overflow-auto">
            <table className={t.table}>
              <thead><tr>{["Commit", "Date", "Author", "Files", "+", "−", "Subject"].map((l, i) => <th key={l} className={`${t.th} ${i >= 3 && i <= 5 ? t.num : ""}`}>{l}</th>)}</tr></thead>
              <tbody>
                {commits.data.commits.map((c) => (
                  <tr key={c.sha} className="group/row cursor-pointer hover:bg-hov" onClick={() => setSelected(c)} aria-selected={selected?.sha === c.sha}>
                    <td className={`${t.td} font-mono text-[12px] text-acc`}>{c.sha.slice(0, 7)}</td>
                    <td className={`${t.td} font-mono text-[11.5px] text-mut`}>{day(c.authorTs)}</td>
                    <td className={`${t.td} text-[11.5px] text-mut`}>{c.authorName}</td>
                    <td className={`${t.td} ${t.num}`}>{c.files}</td>
                    <td className={`${t.td} ${t.num} text-ok`}>{c.insertions}</td>
                    <td className={`${t.td} ${t.num} text-bad`}>{c.deletions}</td>
                    <td className={`${t.td} max-w-[520px] truncate`} title={c.subject}>{c.merge ? "⑂ " : ""}{c.subject}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>

      <CommitDetailPanel sha={selected?.sha ?? null} />

      <Panel title="Authors" sub="by commits in the mined window" meta={authors.data && <><Val>{authors.data.authors.length}</Val> people</>}>
        {!authors.data?.authors.length ? (
          <Empty>No authors mined yet.</Empty>
        ) : (
          <div className="overflow-auto">
            <table className={t.table}>
              <thead><tr>{["Author", "Commits", "Files", "+", "−", "First", "Last"].map((l, i) => <th key={l} className={`${t.th} ${i >= 1 && i <= 4 ? t.num : ""}`}>{l}</th>)}</tr></thead>
              <tbody>
                {authors.data.authors.map((a) => (
                  <tr key={a.email} className="group/row hover:bg-hov">
                    <td className={t.td} title={a.email}>{a.name || a.email}</td>
                    <td className={`${t.td} ${t.num}`}>{a.commits}</td>
                    <td className={`${t.td} ${t.num}`}>{a.files}</td>
                    <td className={`${t.td} ${t.num} text-ok`}>{fmt(a.insertions)}</td>
                    <td className={`${t.td} ${t.num} text-bad`}>{fmt(a.deletions)}</td>
                    <td className={`${t.td} font-mono text-[11.5px] text-mut`}>{day(a.firstTs)}</td>
                    <td className={`${t.td} font-mono text-[11.5px] text-mut`}>{day(a.lastTs)}</td>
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

function CommitDetailPanel({ sha }: { sha: string | null }) {
  const query = useQuery({ queryKey: ["git", "commit", sha], queryFn: () => api.gitCommit(sha!), enabled: sha !== null });
  const c = query.data;
  return (
    <Panel title="Commit" sub={c ? `${c.sha.slice(0, 7)} · ${c.authorName}` : "select a commit"} meta={c && <><Val>{c.changed.length}</Val> files</>}>
      {!sha ? (
        <Empty>Select a commit to see the files it touched.</Empty>
      ) : query.isPending ? (
        <Empty>Loading commit…</Empty>
      ) : query.error ? (
        <ErrorNote error={query.error} />
      ) : !c ? (
        <Empty>Not found.</Empty>
      ) : (
        <>
          <p className="px-3 py-2 text-[12.5px]">{c.subject}</p>
          {c.body && <pre className="whitespace-pre-wrap border-t border-line2 px-3 py-2 font-mono text-[11.5px] text-mut">{c.body}</pre>}
          <div className="max-h-[300px] overflow-auto border-t border-line2">
            <table className={t.table}>
              <thead><tr>{["", "Path", "+", "−"].map((l, i) => <th key={i} className={`${t.th} ${i >= 2 ? t.num : ""}`}>{l}</th>)}</tr></thead>
              <tbody>
                {c.changed.map((f) => (
                  <tr key={f.path} className="group/row hover:bg-hov">
                    <td className={`${t.td} font-mono text-[12px] text-mut`}>{f.status}</td>
                    <td className={`${t.td} max-w-[520px]`}><PathText path={f.path} /></td>
                    <td className={`${t.td} ${t.num} text-ok`}>{f.insertions}</td>
                    <td className={`${t.td} ${t.num} text-bad`}>{f.deletions}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </Panel>
  );
}
