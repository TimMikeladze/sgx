import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { Empty, ErrorNote, Panel, Val, tableClasses as t } from "@/components/bits";
import { Badge } from "@/components/ui/badge";
import { api, type PullSummary } from "@/lib/api";

const day = (ts: number) => (ts ? new Date(ts * 1000).toISOString().slice(0, 10) : "—");

const STATE_TONE: Record<PullSummary["state"], string> = { open: "text-ok", merged: "text-acc", closed: "text-mut" };

/** Pull requests and issues from the provider, with a link into each pull request's blast radius. */
export function GithubPage() {
  const query = useQuery({ queryKey: ["github"], queryFn: () => api.github(60) });
  const queryClient = useQueryClient();
  const sync = useMutation({ mutationFn: api.githubSync, onSuccess: () => queryClient.invalidateQueries({ queryKey: ["github"] }) });
  const [state, setState] = useState<"all" | PullSummary["state"]>("all");
  const data = query.data;
  const pulls = (data?.pulls ?? []).filter((p) => state === "all" || p.state === state);
  return (
    <main className="analysis-page">
      <Panel
        title={data?.repo ? data.repo.slug : "GitHub"}
        sub={data?.repo ? `${data.repo.provider} provider · synced ${new Date(data.repo.syncedTs).toISOString().slice(0, 16).replace("T", " ")}` : undefined}
        meta={
          <>
            <select aria-label="Pull request state" value={state} onChange={(e) => setState(e.target.value as typeof state)} className="h-6 rounded-md border border-line bg-panel px-1.5 text-[11.5px] text-tx">
              {["all", "open", "merged", "closed"].map((s) => <option key={s} value={s}>{s}</option>)}
            </select>
            <button type="button" onClick={() => sync.mutate()} disabled={sync.isPending} className="rounded-md border border-line px-2 py-[2px] text-[11.5px] text-mut hover:bg-hov">
              {sync.isPending ? "Syncing…" : "Sync"}
            </button>
            <span><Val>{pulls.length}</Val> pull requests</span>
          </>
        }
      >
        {query.isPending ? (
          <Empty>Loading pull requests…</Empty>
        ) : query.error ? (
          <ErrorNote error={query.error} />
        ) : pulls.length === 0 ? (
          <Empty>No pull requests. Sync to populate them.</Empty>
        ) : (
          <div className="overflow-auto">
            <table className={t.table}>
              <thead>
                <tr>{["#", "State", "Title", "Author", "Files", "+", "−", "Review", "Updated"].map((l, i) => <th key={l} className={`${t.th} ${i >= 4 && i <= 6 ? t.num : ""}`}>{l}</th>)}</tr>
              </thead>
              <tbody>
                {pulls.map((p) => (
                  <tr key={p.number} className="group/row hover:bg-hov">
                    <td className={`${t.td} font-mono text-[12px]`}>
                      <Link to="/github/$number" params={{ number: String(p.number) }} className="text-acc hover:underline">#{p.number}</Link>
                    </td>
                    <td className={`${t.td} text-[11.5px] ${STATE_TONE[p.state]}`}>{p.state}{p.draft ? " · draft" : ""}</td>
                    <td className={`${t.td} max-w-[420px] truncate`} title={p.title}>
                      <Link to="/github/$number" params={{ number: String(p.number) }} className="hover:underline">{p.title}</Link>
                    </td>
                    <td className={`${t.td} text-[11.5px] text-mut`}>{p.author}</td>
                    <td className={`${t.td} ${t.num}`}>{p.changedFiles}</td>
                    <td className={`${t.td} ${t.num} text-ok`}>{p.additions}</td>
                    <td className={`${t.td} ${t.num} text-bad`}>{p.deletions}</td>
                    <td className={`${t.td} text-[11.5px] text-mut`}>{p.reviewDecision.toLowerCase().replace("_", " ") || "—"}</td>
                    <td className={`${t.td} font-mono text-[11.5px] text-mut`}>{day(p.updatedTs)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <div className="analysis-summary">
          <span>Provider data is cached in this repository's graph; nothing is fetched over the network.</span>
          <span>Open a pull request to see which symbols it touches and what they reach.</span>
        </div>
      </Panel>

      <Panel title="Issues" meta={data && <><Val>{data.issues.length}</Val> issues</>}>
        {!data?.issues.length ? (
          <Empty>No issues.</Empty>
        ) : (
          <div className="max-h-[360px] overflow-auto">
            <table className={t.table}>
              <thead><tr>{["#", "State", "Title", "Labels", "Author", "Updated"].map((l) => <th key={l} className={t.th}>{l}</th>)}</tr></thead>
              <tbody>
                {data.issues.map((i) => (
                  <tr key={i.number} className="group/row hover:bg-hov">
                    <td className={`${t.td} font-mono text-[12px] text-mut`}>#{i.number}</td>
                    <td className={`${t.td} text-[11.5px] ${i.state === "open" ? "text-ok" : "text-mut"}`}>{i.state}</td>
                    <td className={`${t.td} max-w-[460px] truncate`} title={i.body}>{i.title}</td>
                    <td className={t.td}>{i.labels.map((l) => <Badge key={l}>{l}</Badge>)}</td>
                    <td className={`${t.td} text-[11.5px] text-mut`}>{i.author}</td>
                    <td className={`${t.td} font-mono text-[11.5px] text-mut`}>{day(i.updatedTs)}</td>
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
