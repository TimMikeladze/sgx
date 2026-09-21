import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { Monitor, RefreshCw, Smartphone, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Dot, Empty, ErrorNote, Panel, Val, tableClasses as t, type Tone } from "@/components/bits";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { api, type CallRow, type InboxEntry, type LiveEvent, type Preview, type RunDetail, type RunSummary, type Shot, type TaskRun } from "@/lib/api";
import { ago, clock } from "@/lib/format";
import { useRepo } from "@/lib/repo";
import { cn } from "@/lib/utils";

/** How a task status reads on the board. */
export const STATUS_TONE: Record<TaskRun["status"] | "planned", Tone> = {
  planned: "dim",
  pending: "dim",
  running: "info",
  accepted: "ok",
  failed: "bad",
  waiting: "warn",
  skipped: "dim",
};

const ms = (n: number): string => (n >= 10_000 ? `${Math.round(n / 1000)}s` : n >= 1000 ? `${(n / 1000).toFixed(1)}s` : `${Math.round(n)}ms`);

function runTone(r: RunSummary): Tone {
  if (r.open > 0 || r.counts.waiting) return "warn";
  if (r.counts.running) return "info";
  if (r.counts.failed) return "bad";
  if (r.done) return "ok";
  return "dim";
}

function Counts({ counts }: { counts: RunSummary["counts"] }) {
  const entries = Object.entries(counts).filter(([, n]) => n);
  if (entries.length === 0) return <span className="text-dim">—</span>;
  return (
    <span className="inline-flex flex-wrap gap-2.5">
      {entries.map(([status, n]) => (
        <span key={status} className="inline-flex items-center gap-1 text-[11.5px] text-mut">
          <Dot tone={STATUS_TONE[status as TaskRun["status"]]} live={status === "running"} />
          {n} {status}
        </span>
      ))}
    </span>
  );
}

/** `/runs`: every `sgx build` run on disk, newest first; CLI-started runs appear as they write. */
export function RunsPage() {
  const repo = useRepo();
  const runs = useQuery({ queryKey: ["runs", repo, "list"], queryFn: api.runs });
  const navigate = useNavigate();
  return (
    <main className="analysis-page">
      <Panel title="Runs" sub="sgx build, read from .sgx/harness — live" meta={runs.data && <><Val>{runs.data.runs.length}</Val> runs</>}>
        {runs.isPending ? (
          <Empty>Reading runs…</Empty>
        ) : runs.error ? (
          <ErrorNote error={runs.error} />
        ) : runs.data.runs.length === 0 ? (
          <Empty>No runs yet. Start one with <code className="font-mono">sgx build "…"</code>; it shows up here as it runs.</Empty>
        ) : (
          <div className="overflow-auto">
            <table className={t.table}>
              <thead><tr>{["", "Run", "Brief", "Tasks", "Questions", "Commits", "Updated"].map((l, i) => <th key={i} className={`${t.th} ${i === 4 || i === 5 ? t.num : ""}`}>{l}</th>)}</tr></thead>
              <tbody>
                {runs.data.runs.map((r) => (
                  <tr key={r.runId} className="group/row cursor-pointer hover:bg-hov" onClick={() => void navigate({ to: "/runs/$id", params: { id: r.runId } })}>
                    <td className={t.td}><Dot tone={runTone(r)} live={Boolean(r.counts.running)} /></td>
                    <td className={`${t.td} font-mono text-[12px]`}>
                      <Link to="/runs/$id" params={{ id: r.runId }} className="text-acc hover:underline">{r.runId}</Link>
                    </td>
                    <td className={`${t.td} max-w-[420px] truncate`} title={r.brief}>{r.brief || <span className="text-dim">{r.hasState ? "—" : "planning…"}</span>}</td>
                    <td className={t.td}><span className="mr-2 font-mono text-[12px]">{r.tasks}</span><Counts counts={r.counts} /></td>
                    <td className={`${t.td} ${t.num} ${r.open ? "text-warn" : ""}`}>{r.open}</td>
                    <td className={`${t.td} ${t.num}`}>{r.commits}</td>
                    <td className={`${t.td} font-mono text-[11.5px] text-mut`} title={new Date(r.updated).toISOString()}>{ago(r.updated)}</td>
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

type Drawer = { kind: "task"; id: string } | { kind: "commit"; sha: string } | null;

/** `/runs/$id`: the plan board, worker streams, inbox, log, preview and calls of one run. */
export function RunPage({ id }: { id: string }) {
  const repo = useRepo();
  const run = useQuery({ queryKey: ["runs", repo, id], queryFn: () => api.run(id) });
  const [drawer, setDrawer] = useState<Drawer>(null);
  const [stream, setStream] = useState<string | null>(null);
  const d = run.data;
  if (run.isPending) return <main className="analysis-page"><Empty>Reading the run…</Empty></main>;
  if (run.error || !d) return <main className="analysis-page"><Panel title="Run" sub={id}><ErrorNote error={run.error} /></Panel></main>;
  return (
    <main className="analysis-page">
      <RunHeader d={d} onCommit={(sha) => setDrawer({ kind: "commit", sha })} />
      <Board d={d} onTask={(taskId) => setDrawer({ kind: "task", id: taskId })} onCommit={(sha) => setDrawer({ kind: "commit", sha })} />
      <div className="grid min-w-0 gap-3.5 xl:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)]">
        <StreamPanel runId={id} d={d} stream={stream} onStream={setStream} />
        <PreviewPanel runId={id} preview={d.preview} shots={d.shots} />
      </div>
      <div className="grid min-w-0 gap-3.5 xl:grid-cols-2">
        <InboxPanel runId={id} inbox={d.inbox} />
        <LogPanel d={d} />
      </div>
      <CallsPanel runId={id} tasks={d.state?.tasks.map((tk) => tk.id) ?? []} />
      {drawer && (
        <DrawerShell title={drawer.kind === "task" ? `Task ${drawer.id}` : `Commit ${drawer.sha.slice(0, 7)}`} onClose={() => setDrawer(null)}>
          {drawer.kind === "task" ? (
            <TaskDetail d={d} taskId={drawer.id} onStream={(s) => { setStream(s); setDrawer(null); }} onCommit={(sha) => setDrawer({ kind: "commit", sha })} />
          ) : (
            <CommitDetail runId={id} sha={drawer.sha} />
          )}
        </DrawerShell>
      )}
    </main>
  );
}

function RunHeader({ d, onCommit }: { d: RunDetail; onCommit: (sha: string) => void }) {
  const s = d.summary;
  return (
    <Panel title={s.runId} sub={s.branch ?? undefined} meta={<><Dot tone={runTone(s)} live={Boolean(s.counts.running)} />{s.done ? "done" : s.counts.running ? "running" : s.hasState ? "stopped" : "planning"} · updated {ago(s.updated)}</>}>
      <p className="whitespace-pre-wrap px-3 py-2 text-[12.5px]">{s.brief || <span className="text-mut">No state yet — the run is still planning.</span>}</p>
      <div className="analysis-summary">
        <span><Counts counts={s.counts} /></span>
        <span>
          {d.state?.commits.length ? (
            <>commits: {d.state.commits.map((c) => <button key={c} type="button" onClick={() => onCommit(c)} className="mr-1.5 font-mono text-acc hover:underline">{c.slice(0, 7)}</button>)}</>
          ) : "no commits yet"}
          {d.state ? ` · ${d.state.requests} policy requests` : ""}
        </span>
      </div>
    </Panel>
  );
}

function lastVerdict(r: TaskRun | undefined): string {
  const f = r?.finishes?.at(-1);
  return f?.target ?? r?.reason ?? "";
}

function Board({ d, onTask, onCommit }: { d: RunDetail; onTask: (id: string) => void; onCommit: (sha: string) => void }) {
  const tasks = d.state?.tasks ?? [];
  return (
    <Panel title="Plan" sub="tasks in schedule order" meta={<><Val>{tasks.length}</Val> tasks</>}>
      {tasks.length === 0 ? (
        <Empty>No plan yet.</Empty>
      ) : (
        <div className="overflow-auto">
          <table className={t.table}>
            <thead><tr>{["", "Task", "Kind", "Attempt", "Tier", "Stages", "Checks", "Verdict", "Commit"].map((l, i) => <th key={i} className={`${t.th} ${i === 3 ? t.num : ""}`}>{l}</th>)}</tr></thead>
            <tbody>
              {tasks.map((task) => {
                const r = d.state?.runs[task.id];
                const status = r?.status ?? "planned";
                const current = r ? r.stages.filter((st) => st.attempt === r.attempt) : [];
                return (
                  <tr key={task.id} className="group/row cursor-pointer hover:bg-hov" onClick={() => onTask(task.id)}>
                    <td className={t.td} title={status}><Dot tone={STATUS_TONE[status]} live={status === "running"} /></td>
                    <td className={`${t.td} max-w-[300px] truncate`} title={task.title}><span className="font-mono text-[12px] text-acc">{task.id}</span> <span className="text-mut">{task.title}</span></td>
                    <td className={`${t.td} text-[11.5px] text-mut`}>{task.kind}</td>
                    <td className={`${t.td} ${t.num}`}>{r?.attempt ?? "—"}</td>
                    <td className={`${t.td} text-[11.5px] text-mut`}>{r?.tier ?? "—"}</td>
                    <td className={`${t.td} max-w-[320px]`}>
                      <span className="flex flex-wrap gap-1">
                        {current.map((st, i) => (
                          <span key={i} title={st.reason ?? undefined} className={cn("rounded border px-1 font-mono text-[10.5px]", st.status === "ok" || st.status === "accept" ? "border-line text-mut" : st.status === "retry" ? "border-warn/40 text-warn" : "border-bad/40 text-bad")}>
                            {st.stage} {ms(st.ms)}
                          </span>
                        ))}
                      </span>
                    </td>
                    <td className={t.td}>
                      <span className="flex flex-wrap gap-1.5">
                        {(r?.checks ?? []).map((c) => (
                          <span key={c.name} title={c.detail} className={cn("font-mono text-[11px]", c.skipped ? "text-dim" : c.passed ? "text-ok" : c.optional ? "text-warn" : "text-bad")}>
                            {c.skipped ? "○" : c.passed ? "✓" : "✗"} {c.name}
                          </span>
                        ))}
                      </span>
                    </td>
                    <td className={`${t.td} max-w-[240px] truncate text-[11.5px] text-mut`} title={r?.reason ?? undefined}>{lastVerdict(r)}</td>
                    <td className={`${t.td} font-mono text-[12px]`}>
                      {r?.commit ? <button type="button" className="text-acc hover:underline" onClick={(e) => { e.stopPropagation(); onCommit(r.commit!); }}>{r.commit.slice(0, 7)}</button> : <span className="text-dim">—</span>}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </Panel>
  );
}

function DrawerShell({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  return (
    <div className="fixed inset-0 z-30 flex justify-end bg-black/30" onClick={onClose}>
      <aside role="dialog" aria-label={title} className="h-full w-[min(760px,100vw)] overflow-auto border-l border-line bg-panel shadow-xl" onClick={(e) => e.stopPropagation()}>
        <div className="sticky top-0 z-10 flex h-11 items-center gap-2 border-b border-line bg-panel px-3">
          <h2 className="text-[13px] font-semibold">{title}</h2>
          <Button variant="ghost" className="ml-auto" aria-label="Close" onClick={onClose}><X /></Button>
        </div>
        <div className="flex flex-col gap-3 p-3">{children}</div>
      </aside>
    </div>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section>
      <h3 className="mb-1 text-[11px] font-medium uppercase tracking-wide text-dim">{title}</h3>
      {children}
    </section>
  );
}

function TaskDetail({ d, taskId, onStream, onCommit }: { d: RunDetail; taskId: string; onStream: (s: string) => void; onCommit: (sha: string) => void }) {
  const task = d.state?.tasks.find((tk) => tk.id === taskId);
  const r = d.state?.runs[taskId];
  const streams = d.streams.filter((s) => s.task === taskId.replace(/[^\w.-]/g, "_"));
  if (!task) return <Empty>No task {taskId}.</Empty>;
  return (
    <>
      <Section title="Task">
        <p className="text-[12.5px] font-medium">{task.title} <span className="text-mut">· {task.kind}</span></p>
        <pre className="mt-1 max-h-[220px] overflow-auto whitespace-pre-wrap rounded border border-line2 bg-bg p-2 font-mono text-[11.5px] text-mut">{task.brief}</pre>
        {task.acceptance && <p className="mt-1 text-[12px]"><span className="text-dim">acceptance:</span> {task.acceptance}</p>}
        {task.files?.length ? <p className="mt-1 font-mono text-[11.5px] text-mut">{task.files.join(" · ")}</p> : null}
      </Section>
      <Section title="State">
        <p className="flex flex-wrap items-center gap-2 text-[12px]">
          <Dot tone={STATUS_TONE[r?.status ?? "planned"]} live={r?.status === "running"} /> {r?.status ?? "planned"}
          {r && <> · attempt {r.attempt} · {r.tier}</>}
          {r?.branch && <span className="font-mono text-mut">{r.branch}</span>}
          {r?.commit && <button type="button" onClick={() => onCommit(r.commit!)} className="font-mono text-acc hover:underline">{r.commit.slice(0, 7)}</button>}
        </p>
        {r?.reason && <p className="mt-1 text-[12px] text-mut">{r.reason}</p>}
        {r?.question && <p className="mt-1 text-[12px] text-warn">question: {r.question}</p>}
      </Section>
      {r?.stages.length ? (
        <Section title="Stages">
          <table className={t.table}>
            <thead><tr>{["#", "Stage", "Status", "ms", "Reason"].map((l, i) => <th key={l} className={`${t.th} ${i === 3 ? t.num : ""}`}>{l}</th>)}</tr></thead>
            <tbody>
              {r.stages.map((st, i) => (
                <tr key={i} className="group/row">
                  <td className={`${t.td} ${t.num}`}>{st.attempt}</td>
                  <td className={`${t.td} font-mono text-[12px]`}>{st.stage}</td>
                  <td className={`${t.td} text-[12px] ${st.status === "ok" || st.status === "accept" ? "text-ok" : st.status === "retry" ? "text-warn" : "text-bad"}`}>{st.status}</td>
                  <td className={`${t.td} ${t.num}`}>{Math.round(st.ms)}</td>
                  <td className={`${t.td} max-w-[320px] truncate text-[11.5px] text-mut`} title={st.reason ?? undefined}>{st.reason}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Section>
      ) : null}
      {r?.checks.length ? (
        <Section title="Checks">
          {r.checks.map((c) => (
            <details key={c.name} className="border-b border-line2 py-1 text-[12px]">
              <summary className={cn("cursor-pointer font-mono", c.skipped ? "text-dim" : c.passed ? "text-ok" : "text-bad")}>{c.skipped ? "○" : c.passed ? "✓" : "✗"} {c.name} <span className="text-mut">{c.kind} · {ms(c.ms)}{c.optional ? " · optional" : ""}</span></summary>
              <pre className="mt-1 max-h-[200px] overflow-auto whitespace-pre-wrap font-mono text-[11px] text-mut">{c.detail}</pre>
            </details>
          ))}
        </Section>
      ) : null}
      {r?.finishes?.length ? (
        <Section title="Finish verdicts">
          {r.finishes.map((f, i) => (
            <div key={i} className="border-b border-line2 py-1 text-[12px]">
              <span className="font-mono">#{f.attempt} {f.target ?? "—"}</span> <span className="text-mut">{f.reason}</span>
              {f.judged && <span className="ml-1 font-mono text-[11px] text-dim">{Object.entries(f.judged).map(([k, v]) => `${k} ${v.toFixed(2)}`).join(" · ")}</span>}
              <p className="text-[11.5px] text-mut">{f.summary}</p>
            </div>
          ))}
        </Section>
      ) : null}
      <Section title="Streams">
        {streams.length === 0 ? <p className="text-[12px] text-mut">No worker stream for this task.</p> : streams.map((s) => (
          <Button key={s.name} variant="secondary" className="mr-1.5" onClick={() => onStream(s.name)}>attempt {s.attempt}</Button>
        ))}
      </Section>
    </>
  );
}

/** A unified diff, coloured by line. */
export function DiffText({ patch }: { patch: string }) {
  return (
    <pre className="overflow-auto rounded border border-line2 bg-bg p-2 font-mono text-[11px] leading-[1.45]">
      {patch.split("\n").map((line, i) => (
        <div key={i} className={line.startsWith("+++") || line.startsWith("---") ? "text-mut" : line.startsWith("+") ? "text-ok" : line.startsWith("-") ? "text-bad" : line.startsWith("@@") ? "text-info" : line.startsWith("diff --git") ? "mt-2 font-semibold text-tx" : "text-mut"}>
          {line || " "}
        </div>
      ))}
    </pre>
  );
}

function CommitDetail({ runId, sha }: { runId: string; sha: string }) {
  const repo = useRepo();
  const q = useQuery({ queryKey: ["runs", repo, runId, "commit", sha], queryFn: () => api.runCommit(runId, sha) });
  if (q.isPending) return <Empty>Loading commit…</Empty>;
  if (q.error) return <ErrorNote error={q.error} />;
  return (
    <>
      <pre className="whitespace-pre-wrap font-mono text-[11.5px] text-mut">{q.data.stat}</pre>
      {q.data.patch ? <DiffText patch={q.data.patch} /> : <Empty>No patch.</Empty>}
      {q.data.truncated && <p className="text-[11.5px] text-warn">The patch was cut at 400 KB.</p>}
    </>
  );
}

const KIND_TONE: Record<string, string> = { attempt: "text-acc", stage: "text-mut", event: "text-info", work: "text-warn", result: "text-ok", tool: "text-tx", check: "text-mut", end: "text-acc" };

function eventText(e: LiveEvent): string {
  if (e.kind === "tool") return `${e.tool ?? "tool"} ${JSON.stringify(e.args ?? {})}`;
  const data = e.data as Record<string, unknown> | undefined;
  if (e.kind === "stage" && data) return `${e.text} → ${String(data.status)} ${typeof data.ms === "number" ? ms(data.ms) : ""}${data.reason ? ` · ${String(data.reason)}` : ""}`;
  if (e.kind === "check" && data) return `${data.skipped ? "○" : data.passed ? "✓" : "✗"} ${e.text} ${typeof data.ms === "number" ? ms(data.ms) : ""}`;
  if (e.kind === "event" && data) {
    const rest = Object.entries(data).filter(([k]) => k !== "task" && k !== "attempt").map(([k, v]) => `${k}=${typeof v === "string" ? v : JSON.stringify(v)}`);
    return `${e.text} ${rest.join(" ")}`;
  }
  return e.text ?? "";
}

function StreamPanel({ runId, d, stream, onStream }: { runId: string; d: RunDetail; stream: string | null; onStream: (s: string) => void }) {
  const repo = useRepo();
  const active = stream ?? d.streams[0]?.name ?? null;
  const q = useQuery({ queryKey: ["runs", repo, runId, "live", active], queryFn: () => api.runStream(runId, active!), enabled: active !== null });
  const box = useRef<HTMLDivElement>(null);
  const [follow, setFollow] = useState(true);
  useEffect(() => {
    if (follow && box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [q.data, follow]);
  return (
    <Panel
      title="Worker stream"
      sub={active ?? "no streams"}
      meta={
        d.streams.length > 0 && (
          <select aria-label="Stream" className="rounded border border-line bg-panel px-1.5 py-0.5 text-[11.5px] text-tx" value={active ?? ""} onChange={(e) => onStream(e.target.value)}>
            {d.streams.map((s) => <option key={s.name} value={s.name}>{s.task} · attempt {s.attempt} · {ago(s.updated)}</option>)}
          </select>
        )
      }
    >
      {!active ? (
        <Empty>No worker has streamed yet. Each attempt writes live/&lt;task&gt;-&lt;attempt&gt;.jsonl.</Empty>
      ) : q.isPending ? (
        <Empty>Reading stream…</Empty>
      ) : q.error ? (
        <ErrorNote error={q.error} />
      ) : (
        <div ref={box} className="max-h-[440px] overflow-auto" onScroll={(e) => { const el = e.currentTarget; setFollow(el.scrollHeight - el.scrollTop - el.clientHeight < 24); }}>
          <ol className="font-mono text-[11.5px]">
            {q.data.events.map((e, i) => (
              <li key={i} className="grid grid-cols-[64px_58px_1fr] gap-2 border-b border-line2 px-3 py-[3px]">
                <span className="text-dim">{clock(e.t)}</span>
                <span className={KIND_TONE[e.kind] ?? "text-mut"}>{e.kind}</span>
                <span className={cn("min-w-0 whitespace-pre-wrap break-words", e.kind === "work" && "line-clamp-3")} title={e.kind === "work" ? e.text : undefined}>{eventText(e)}</span>
              </li>
            ))}
          </ol>
        </div>
      )}
    </Panel>
  );
}

function PreviewPanel({ runId, preview, shots }: { runId: string; preview: Preview; shots: Shot[] }) {
  const [device, setDevice] = useState<"phone" | "desktop">("desktop");
  const [nonce, setNonce] = useState(0);
  const qc = useQueryClient();
  const start = useMutation({ mutationFn: () => api.startPreview(runId), onSuccess: () => qc.invalidateQueries({ queryKey: ["runs"] }) });
  const shoot = useMutation({ mutationFn: () => api.capture(runId), onSuccess: () => qc.invalidateQueries({ queryKey: ["runs"] }) });
  const url = preview.url;
  const latest = shots.length ? shots.filter((s) => s.t === shots.at(-1)!.t) : [];
  return (
    <Panel
      title="Preview"
      sub={url ? preview.note : undefined}
      meta={
        <span className="flex items-center gap-1">
          <Button variant={device === "phone" ? "secondary" : "ghost"} aria-label="Phone" aria-pressed={device === "phone"} onClick={() => setDevice("phone")}><Smartphone /></Button>
          <Button variant={device === "desktop" ? "secondary" : "ghost"} aria-label="Desktop" aria-pressed={device === "desktop"} onClick={() => setDevice("desktop")}><Monitor /></Button>
          <Button variant="ghost" aria-label="Reload" disabled={!url} onClick={() => setNonce((n) => n + 1)}><RefreshCw /></Button>
        </span>
      }
    >
      {url ? (
        <div className="flex justify-center bg-bg p-2">
          <iframe
            key={nonce}
            title="App preview"
            src={url}
            className={cn("rounded border border-line bg-white", device === "phone" ? "h-[640px] w-[360px]" : "h-[520px] w-full")}
          />
        </div>
      ) : (
        <div className="px-3 py-6 text-center text-[12px] text-mut">
          <p>{preview.note}</p>
          {preview.kind === "command" && <Button className="mt-2" disabled={start.isPending} onClick={() => start.mutate()}>{start.isPending ? "Starting…" : "Start preview"}</Button>}
        </div>
      )}
      <div className="flex items-center gap-2 border-t border-line px-3 py-2 text-[11.5px] text-mut">
        <span>Screenshots</span>
        <Button variant="secondary" className="ml-auto" disabled={!url || shoot.isPending} onClick={() => shoot.mutate()}>{shoot.isPending ? "Capturing…" : "Capture"}</Button>
      </div>
      {shoot.data && "skipped" in shoot.data && <p className="px-3 pb-2 text-[11.5px] text-warn">Skipped: {shoot.data.skipped}</p>}
      {shoot.error && <ErrorNote error={shoot.error} />}
      {latest.length > 0 && (
        <div className="grid grid-cols-2 gap-2 px-3 pb-3">
          {latest.map((s) => (
            <figure key={s.viewport} className="min-w-0 text-[11px]">
              {s.file ? <a href={`/api/runs/${encodeURIComponent(runId)}/shots/${s.file}`} target="_blank" rel="noreferrer"><img alt={`${s.viewport} screenshot`} src={`/api/runs/${encodeURIComponent(runId)}/shots/${s.file}`} className="max-h-[220px] w-full rounded border border-line object-cover object-top" /></a> : <div className="rounded border border-line p-2 text-bad">{s.error}</div>}
              <figcaption className={s.consoleErrors.length ? "text-bad" : "text-mut"}>
                {s.viewport} · {s.consoleErrors.length ? `${s.consoleErrors.length} console errors` : "no console errors"}
                {s.consoleErrors.slice(0, 3).map((err, i) => <span key={i} className="block truncate font-mono" title={err}>{err}</span>)}
              </figcaption>
            </figure>
          ))}
        </div>
      )}
    </Panel>
  );
}

function InboxPanel({ runId, inbox }: { runId: string; inbox: InboxEntry[] }) {
  const open = inbox.filter((e) => e.status === "open");
  return (
    <Panel title="Inbox" sub="questions the run is waiting on" meta={<><Val>{open.length}</Val> open · {inbox.length} total</>}>
      {inbox.length === 0 ? (
        <Empty>No questions.</Empty>
      ) : (
        <ul className="max-h-[360px] overflow-auto">
          {[...inbox].reverse().map((e) => <InboxRow key={e.id} runId={runId} e={e} />)}
        </ul>
      )}
    </Panel>
  );
}

function InboxRow({ runId, e }: { runId: string; e: InboxEntry }) {
  const [text, setText] = useState("");
  const qc = useQueryClient();
  const answer = useMutation({ mutationFn: () => api.answer(runId, e.id, text), onSuccess: () => { setText(""); void qc.invalidateQueries({ queryKey: ["runs"] }); } });
  return (
    <li className="border-b border-line2 px-3 py-2 text-[12px]">
      <p className="flex items-center gap-2">
        <Dot tone={e.status === "open" ? "warn" : e.status === "answered" ? "ok" : "dim"} />
        <span className="font-mono text-[11.5px] text-mut">{e.task}</span>
        <span className="text-[11px] text-dim">{e.status} · {ago(e.ts)}</span>
      </p>
      <p className="mt-0.5">{e.question || <span className="text-mut">(no question text)</span>}</p>
      {e.reason && <p className="mt-0.5 text-[11.5px] text-mut">{e.reason}</p>}
      {e.answer && <p className="mt-0.5 text-[11.5px] text-ok">→ {e.answer}</p>}
      {e.status === "open" && (
        <form className="mt-1.5 flex gap-1.5" onSubmit={(ev) => { ev.preventDefault(); if (text.trim()) answer.mutate(); }}>
          <Input aria-label={`Answer ${e.id}`} value={text} onChange={(ev) => setText(ev.target.value)} placeholder="Answer; the next --resume carries it" className="h-7 text-[12px]" />
          <Button type="submit" disabled={!text.trim() || answer.isPending}>Answer</Button>
        </form>
      )}
      {answer.error && <p className="mt-1 text-[11.5px] text-bad">{answer.error.message}</p>}
      {answer.isSuccess && <p className="mt-1 text-[11.5px] text-mut">Answered. Resume with <code className="font-mono">sgx build --resume {runId}</code>.</p>}
    </li>
  );
}

function LogPanel({ d }: { d: RunDetail }) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [d.log.length]);
  return (
    <Panel title="Log" sub="log.jsonl tail" meta={<><Val>{d.log.length}</Val> lines</>}>
      {d.log.length === 0 ? (
        <Empty>No log yet.</Empty>
      ) : (
        <div ref={box} className="max-h-[360px] overflow-auto">
          <ol className="font-mono text-[11.5px]">
            {d.log.map((l, i) => {
              const { ts, event, task, attempt, ...rest } = l as { ts: number; event: string; task?: string; attempt?: number };
              return (
                <li key={i} className="grid grid-cols-[64px_minmax(0,110px)_1fr] gap-2 border-b border-line2 px-3 py-[3px]">
                  <span className="text-dim">{typeof ts === "number" ? clock(ts) : "—"}</span>
                  <span className="truncate text-acc">{event ?? "?"}</span>
                  <span className="min-w-0 break-words text-mut">{task ? <span className="text-tx">{task}{attempt ? `#${attempt}` : ""} </span> : null}{Object.entries(rest).map(([k, v]) => `${k}=${typeof v === "string" ? v : JSON.stringify(v)}`).join(" ")}</span>
                </li>
              );
            })}
          </ol>
        </div>
      )}
    </Panel>
  );
}

function CallsPanel({ runId, tasks }: { runId: string; tasks: string[] }) {
  const repo = useRepo();
  const [task, setTask] = useState("");
  const [source, setSource] = useState<"" | CallRow["source"]>("");
  const q = useQuery({ queryKey: ["runs", repo, runId, "calls", task], queryFn: () => api.runCalls(runId, task || undefined) });
  const rows = useMemo(() => (q.data?.calls ?? []).filter((c) => !source || c.source === source), [q.data, source]);
  return (
    <Panel
      title="Calls"
      sub="sgx tool calls from telemetry beside worker-stream events"
      meta={
        <span className="flex items-center gap-1.5">
          <select aria-label="Task filter" className="rounded border border-line bg-panel px-1.5 py-0.5 text-[11.5px] text-tx" value={task} onChange={(e) => setTask(e.target.value)}>
            <option value="">all tasks</option>
            {tasks.map((tk) => <option key={tk} value={tk}>{tk}</option>)}
          </select>
          <select aria-label="Source filter" className="rounded border border-line bg-panel px-1.5 py-0.5 text-[11.5px] text-tx" value={source} onChange={(e) => setSource(e.target.value as typeof source)}>
            <option value="">all sources</option>
            <option value="telemetry">telemetry</option>
            <option value="stream">stream</option>
          </select>
          <Val>{rows.length}</Val>
        </span>
      }
    >
      {q.isPending ? (
        <Empty>Reading calls…</Empty>
      ) : q.error ? (
        <ErrorNote error={q.error} />
      ) : rows.length === 0 ? (
        <Empty>No calls in this run's window.</Empty>
      ) : (
        <div className="max-h-[420px] overflow-auto">
          <table className={t.table}>
            <thead><tr>{["Time", "Source", "Task", "Name", "Detail", "ms", ""].map((l, i) => <th key={i} className={`${t.th} ${i === 5 ? t.num : ""}`}>{l}</th>)}</tr></thead>
            <tbody>
              {rows.slice(-600).map((c, i) => (
                <tr key={i} className="group/row hover:bg-hov">
                  <td className={`${t.td} font-mono text-[11.5px] text-dim`}>{clock(c.t)}</td>
                  <td className={`${t.td} text-[11.5px] ${c.source === "telemetry" ? "text-info" : "text-mut"}`}>{c.source}</td>
                  <td className={`${t.td} font-mono text-[11.5px]`}>{c.task ? `${c.task}${c.attempt ? `#${c.attempt}` : ""}` : "—"}</td>
                  <td className={`${t.td} font-mono text-[12px]`}>{c.name}</td>
                  <td className={`${t.td} max-w-[520px] truncate text-[11.5px] text-mut`} title={c.text}>{c.text}</td>
                  <td className={`${t.td} ${t.num}`}>{c.ms === null ? "" : Math.round(c.ms)}</td>
                  <td className={t.td}>{c.ok === null ? null : <Dot tone={c.ok ? "ok" : "bad"} />}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Panel>
  );
}
