import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Play } from "lucide-react";
import { Empty, ErrorNote, HandlePill, Meter, Panel, Val } from "@/components/bits";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { api } from "@/lib/api";

export function ContextPage() {
  const [task, setTask] = useState("");
  const [budget, setBudget] = useState("4000");
  const [submitted, setSubmitted] = useState<{ task: string; budget: number } | null>(null);
  const result = useQuery({ queryKey: ["context", submitted], queryFn: () => api.context(submitted!.task, submitted!.budget), enabled: submitted !== null });
  const data = result.data;
  const valid = task.trim().length > 0 && Number.isInteger(Number(budget)) && Number(budget) >= 200 && Number(budget) <= 64000;
  return <main className="analysis-page">
    <Panel title="Context playground" sub="see what the agent sees">
      <form className="space-y-3 p-3" onSubmit={(event) => {
        event.preventDefault();
        if (!valid) return;
        const next = { task: task.trim(), budget: Number(budget) };
        if (submitted?.task === next.task && submitted.budget === next.budget) void result.refetch();
        else setSubmitted(next);
      }}>
        <label htmlFor="context-task" className="block text-[11.5px] text-mut">Task, symbol handle, or file path</label>
        <textarea id="context-task" value={task} onChange={(event) => setTask(event.target.value)} placeholder="How does the context packer choose relevant symbols?" rows={3} required className="w-full resize-y rounded-md border border-line bg-bg p-3 text-[12px] placeholder:text-dim" />
        <div className="flex flex-wrap items-end gap-3">
          <label htmlFor="context-budget" className="space-y-1 text-[11.5px] text-mut"><span className="block">Budget · estimated tokens</span><Input id="context-budget" type="number" min={200} max={64000} step={1} required value={budget} onChange={(event) => setBudget(event.target.value)} className="w-[160px] font-mono tabular-nums" /></label>
          <Button type="submit" disabled={!valid || result.isFetching}><Play aria-hidden />{result.isFetching ? "Packing…" : "Pack context"}</Button>
          <span className="text-[11px] text-mut">Estimates use ~4 characters per token.</span>
        </div>
      </form>
    </Panel>
    <Panel title="Packed output" meta={data && <span className="font-mono">epoch {data.epoch}</span>}>
      {result.error ? <ErrorNote error={result.error} /> : !data ? <Empty>{result.isFetching ? "Packing context…" : "Describe a task and choose a budget to preview the exact agent-facing text."}</Empty> : <>
        <div className="analysis-summary" aria-live="polite"><span><Val>~{data.tokens.toLocaleString()} / {data.budget.toLocaleString()}</Val> tokens (est.)</span><span><Val>{data.symbols.length}</Val> symbols · <Val>{data.files}</Val> files</span><Meter value={data.tokens / data.budget * 100} /><span>Showing results for <span className="text-tx">{submitted?.task}</span></span></div>
        <pre className="max-h-[640px] overflow-auto whitespace-pre p-3 font-mono text-[12px] leading-relaxed" tabIndex={0} aria-label="Exact packed context">{data.text}</pre>
      </>}
    </Panel>
    {data && <Panel title="Not included" sub="up to 10 highest-ranked dropped candidates">
      {!data.dropped.length ? <Empty>No dropped candidates.</Empty> : <ul className="divide-y divide-line2">{data.dropped.map((item) => <li key={item.handle} className="flex items-center justify-between gap-3 px-3 py-2"><HandlePill handle={item.handle} /><span className="text-[11.5px] text-mut">rank <Val>{item.score.toFixed(2)}</Val></span></li>)}</ul>}
    </Panel>}
  </main>;
}
