import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Empty, ErrorNote, FileLink, HandlePill, Meter, Panel, Val, tableClasses as t } from "@/components/bits";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { api } from "@/lib/api";
import { fmt } from "@/lib/format";
import { cn } from "@/lib/utils";

const pct = (x: number) => `${Math.round(x * 100)}%`;
const RISK = ["trivial", "moderate", "dangerous"];

/**
 * The repository's own map of itself: the concept vocabulary the semantic pass derived, how many
 * symbols carry each, and the judge's confidence for every assignment.
 */
export function ConceptsPage() {
  const list = useQuery({ queryKey: ["concepts"], queryFn: api.concepts });
  const queryClient = useQueryClient();
  const run = useMutation({ mutationFn: api.enrich, onSuccess: () => queryClient.invalidateQueries() });
  const [selected, setSelected] = useState<string | null>(null);
  const [ask, setAsk] = useState("");
  const [question, setQuestion] = useState("");
  const concept = useQuery({ queryKey: ["concept", selected], queryFn: () => api.concept(selected!), enabled: selected !== null });
  const asked = useQuery({ queryKey: ["where", question], queryFn: () => api.where(question), enabled: question !== "" });

  const rows = list.data?.concepts ?? [];
  const c = list.data?.coverage;
  const hits = question ? (asked.data?.hits ?? []) : (concept.data?.symbols ?? []);
  const title = question ? `“${question}”` : (selected ?? "select a concept");

  return (
    <main className="analysis-page">
      <Panel
        title="Concepts"
        sub={c ? `${fmt(c.judged)} of ${fmt(c.eligible)} symbols judged${c.stale ? ` · ${c.stale} stale` : ""}` : undefined}
        meta={
          <>
            {c?.model && <span><Val>{rows.length}</Val> in use · {c.model}</span>}
            {list.data && list.data.estimate.symbols > 0 && (
              <button type="button" onClick={() => run.mutate()} disabled={run.isPending} className="rounded-md border border-line px-2 py-[2px] text-[11.5px] text-mut hover:bg-hov">
                {run.isPending ? "Judging…" : `Enrich ${list.data.estimate.symbols} symbols (~$${list.data.estimate.usd.toFixed(2)})`}
              </button>
            )}
          </>
        }
      >
        {list.isPending ? (
          <Empty>Loading concepts…</Empty>
        ) : list.error ? (
          <ErrorNote error={list.error} />
        ) : rows.length === 0 ? (
          <Empty>No semantic layer yet. Use the button above, or run `sgx enrich`, to judge this repository's symbols into concepts.</Empty>
        ) : (
          <div className="flex flex-wrap gap-1.5 p-3">
            {rows.map((r) => (
              <button
                key={r.name}
                type="button"
                aria-pressed={selected === r.name && !question}
                onClick={() => {
                  setSelected(r.name);
                  setQuestion("");
                }}
                title={r.detail}
                className={cn(
                  "flex items-center gap-1.5 rounded-md border border-line px-2 py-[3px] text-[12px] text-mut hover:bg-hov",
                  selected === r.name && !question && "border-acc bg-accbg text-acc",
                )}
              >
                <span className="font-mono">{r.name}</span>
                <span className="text-[11px] tabular-nums text-dim">{r.symbols}</span>
              </button>
            ))}
          </div>
        )}
        <div className="analysis-summary">
          <span>Half the vocabulary is universal roles; half is derived from this repository's own directories, packages and frameworks.</span>
          <span>Confidence is the judge's own and is never rounded away.</span>
        </div>
      </Panel>

      <Panel title="Ask" sub="a question, answered from the concept index — no model call">
        <form
          className="flex items-center gap-2 p-3"
          onSubmit={(e) => {
            e.preventDefault();
            setQuestion(ask.trim());
          }}
        >
          <Input value={ask} onChange={(e) => setAsk(e.target.value)} aria-label="Concept question" placeholder="how do we retry failed calls" className="flex-1" />
          <button type="submit" className="rounded-md border border-line px-3 py-1 text-[12px] text-mut hover:bg-hov">Ask</button>
        </form>
        {run.error && <div role="alert" className="border-t border-line2 px-3 py-2 text-[11.5px] text-bad">{(run.error as Error).message}</div>}
        {question && asked.data && (
          <div className="flex flex-wrap gap-2 border-t border-line2 px-3 py-2 text-[11.5px] text-mut">
            {asked.data.concepts.length === 0 ? <span>No concept matches those words.</span> : asked.data.concepts.map((m) => <Badge key={m.concept}>{m.concept} · {m.symbols}</Badge>)}
          </div>
        )}
      </Panel>

      <Panel title={title} meta={<><Val>{hits.length}</Val> symbols</>}>
        {hits.length === 0 ? (
          <Empty>{question ? "Nothing above the confidence threshold." : "Pick a concept above, or ask a question."}</Empty>
        ) : (
          <div className="overflow-auto">
            <table className={t.table}>
              <thead>
                <tr>{["Handle", "Confidence", "Concept", "Symbol", "Location", "API", "Risk"].map((l, i) => <th key={l} className={`${t.th} ${i === 1 || i === 5 ? t.num : ""}`}>{l}</th>)}</tr>
              </thead>
              <tbody>
                {hits.map((h) => (
                  <tr key={`${h.handle}\0${h.concept}`} className="group/row hover:bg-hov">
                    <td className={t.td}><HandlePill handle={h.handle} /></td>
                    <td className={`${t.td} ${t.num} w-[90px]`}>
                      <span className="block">{pct(h.confidence)}</span>
                      <Meter value={h.confidence * 100} warn={h.confidence < 0.6} />
                    </td>
                    <td className={`${t.td} font-mono text-[11.5px] text-acc`}>{h.concept}</td>
                    <td className={`${t.td} max-w-[300px] truncate font-mono text-[12px]`}>{h.qualname || h.name}</td>
                    <td className={`${t.td} max-w-[320px]`}><FileLink path={h.path} line={h.line} /></td>
                    <td className={`${t.td} ${t.num}`}>{pct(h.api)}</td>
                    <td className={`${t.td} text-[11.5px] text-mut`}>{RISK[Math.round(h.risk)] ?? "—"}</td>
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
