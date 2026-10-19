import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, type FullSession } from "./api.ts";
import { useState } from "react";
import { agentName, ago, Button, cn, href, LiveDot, Markdown, Mono, Section } from "./ui.tsx";

/** The session as a Markdown handoff another agent or person can start from. */
function CopyHandoff({ id }: { id: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className="ml-auto text-acc hover:underline"
      onClick={() =>
        void api.handoff(id).then(async (t) => {
          await navigator.clipboard.writeText(t);
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        })
      }
    >
      {copied ? "Copied" : "Copy handoff"}
    </button>
  );
}

type Ev = FullSession["events"][number];

/** Events grouped under the prompt that started them: one turn of the conversation per group. */
function turns(events: Ev[]): { prompt?: Ev; items: Ev[] }[] {
  const out: { prompt?: Ev; items: Ev[] }[] = [];
  for (const e of events) {
    if (e.kind === "prompt" || !out.length) out.push(e.kind === "prompt" ? { prompt: e, items: [] } : { items: [e] });
    else out[out.length - 1]!.items.push(e);
  }
  return out;
}

function Item({ e }: { e: Ev }) {
  if (e.kind === "edit")
    return (
      <li className="flex items-baseline gap-2">
        <span className="w-[64px] flex-none text-[12px] text-mut">edited</span>
        <Mono className="truncate text-tx">{e.path}</Mono>
      </li>
    );
  if (e.kind === "command") {
    const test = /\b(test|vitest|jest|pytest)\b/.test(e.text);
    return (
      <li className="flex items-baseline gap-2">
        <span className={cn("w-[64px] flex-none text-[12px]", e.ok === false ? "text-bad" : test ? "text-ok" : "text-mut")}>{e.ok === false ? "failed" : test ? "tested" : "ran"}</span>
        <Mono className={cn("truncate", test ? "text-tx" : "text-mut")}>{e.text}</Mono>
      </li>
    );
  }
  if (e.kind === "subagent")
    return (
      <li className="flex items-baseline gap-2">
        <span className="w-[64px] flex-none text-[12px] text-info">subagent</span>
        <span className="truncate text-[12.5px] text-tx">{e.text}</span>
      </li>
    );
  return null;
}

/** Many edits and commands in a row collapse to the first few and a count; the rest are one click away. */
function Turn({ t }: { t: { prompt?: Ev; items: Ev[] } }) {
  const items = t.items.filter((i) => i.kind !== "message");
  const edits = items.filter((i) => i.kind === "edit").length;
  const commands = items.filter((i) => i.kind === "command").length;
  const failed = items.filter((i) => i.kind === "command" && i.ok === false).length;
  return (
    <li className="rounded-lg border border-line bg-panel px-4 py-3">
      {t.prompt && <p className="text-[13.5px] font-medium leading-[1.45] text-tx">{t.prompt.text}</p>}
      <p className="mt-1 text-[12px] text-mut">
        {[edits ? `${edits} edit${edits === 1 ? "" : "s"}` : "", commands ? `${commands} command${commands === 1 ? "" : "s"}` : "", failed ? `${failed} failed` : ""].filter(Boolean).join(", ") || "No tool calls recorded"}
        {t.prompt ? `, ${ago(t.prompt.ts)}` : ""}
      </p>
      {items.length > 0 && (
        <details className="mt-2" open={items.length <= 8}>
          <summary className="cursor-pointer text-[12px] text-acc">{items.length <= 8 ? "Steps" : `Show all ${items.length} steps`}</summary>
          <ul className="mt-1.5 flex flex-col gap-0.5">
            {items.map((e, i) => (
              <Item key={i} e={e} />
            ))}
          </ul>
        </details>
      )}
    </li>
  );
}

/** Drafting is a model call, so it is a button a person presses, and what it writes is only proposed. */
function DraftNotes({ id, notes }: { id: string; notes: { slug: string; title: string; kind: string }[] }) {
  const qc = useQueryClient();
  const run = useMutation({ mutationFn: () => api.distill(id), onSuccess: () => void qc.invalidateQueries() });
  return (
    <div className="rounded-lg border border-line bg-panel px-4 py-3">
      <div className="flex flex-wrap items-center gap-3">
        <Button tone="primary" onClick={() => run.mutate()} disabled={run.isPending}>
          {run.isPending ? "Drafting…" : "Draft notes from this session"}
        </Button>
        <span className="text-[12.5px] text-mut">Sends the session's prompts, edits, failed commands and last message to Claude through the claude CLI. Up to three notes come back as proposals for you to accept or reject.</span>
      </div>
      {run.error && <p className="mt-2 text-[12.5px] text-bad">{run.error.message}</p>}
      {run.data && (
        <div className="mt-3 text-[13px]">
          {run.data.written.length === 0 ? (
            <p className="text-mut">{run.data.model} found nothing worth a note.</p>
          ) : (
            <ul className="flex flex-col gap-1">
              {run.data.written.map((n) => (
                <li key={n.slug}>
                  <a href={href.notes(n.slug)} className="text-acc hover:underline">
                    {n.kind}: {n.title}
                  </a>
                </li>
              ))}
            </ul>
          )}
          {run.data.rejected.length > 0 && <p className="mt-2 text-[12px] text-dim">Skipped: {run.data.rejected.join("; ")}</p>}
        </div>
      )}
      {!run.data && notes.length > 0 && <p className="mt-2 text-[12.5px] text-mut">Already from this session: {notes.map((n) => n.title).join("; ")}</p>}
    </div>
  );
}

export function SessionPage({ id }: { id: string }) {
  const q = useQuery({ queryKey: ["session", id], queryFn: () => api.session(id) });
  if (q.isPending) return <p className="p-6 text-mut">Reading the transcript…</p>;
  if (q.error) return <p className="p-6 text-bad">{q.error.message}</p>;
  const { session: s, areas, testedAfter } = q.data;
  const tests = s.commands.filter((c) => c.kind === "test");
  return (
    <div className="mx-auto flex max-w-[980px] flex-col gap-6 px-6 py-6 max-[760px]:px-4">
      <header>
        <div className="flex flex-wrap items-center gap-2 text-[12.5px] text-mut">
          <LiveDot live={s.state === "working"} />
          <span className="font-medium text-tx">{agentName(s.agent)}</span>
          {s.branch && <Mono>{s.branch}</Mono>}
          {s.worktree && <Mono>{s.worktree}</Mono>}
          <span>
            {s.state === "working" ? "working now" : `ended ${ago(s.ended)}`}, started {ago(s.started)}
          </span>
          <CopyHandoff id={s.id} />
          <a href={href.graph(`session:${s.id}`)} className="text-acc hover:underline">
            Open in graph
          </a>
        </div>
        <h1 className="mt-2 text-[19px] font-medium leading-[1.4] text-tx">{s.intent.replace(/\s+/g, " ").slice(0, 400) || "No prompt recorded"}</h1>
        <p className="mt-2 text-[13px] text-mut">
          {s.prompts} prompt{s.prompts === 1 ? "" : "s"}, {s.edited.length} file{s.edited.length === 1 ? "" : "s"} edited
          {areas.length ? ` in ${areas.join(", ")}` : ""}, {s.commands.length} commands, {s.subagents} subagent{s.subagents === 1 ? "" : "s"}.{" "}
          {s.edited.length ? (
            testedAfter ? (
              <span className="text-ok">A test run passed after the last edit.</span>
            ) : (
              <span className="text-warn">No passing test run after the last edit.</span>
            )
          ) : null}
        </p>
        <div className="mt-3 flex flex-wrap gap-2">
          {areas.map((a) => (
            <a key={a} href={href.atlas(a)} className="rounded-md border border-line bg-panel px-2 py-0.5 font-mono text-[12px] text-tx hover:bg-hov">
              {a}
            </a>
          ))}
        </div>
      </header>

      {s.state === "ended" && (s.edited.length > 0 || s.outcome) && <DraftNotes id={s.id} notes={q.data.notes} />}

      {s.outcome && (
        <Section title="How it ended">
          <div className="rounded-lg border border-line bg-panel px-4 py-3">
            <Markdown text={s.outcome.slice(0, 1600)} />
          </div>
        </Section>
      )}

      <div className="grid grid-cols-[minmax(0,1fr)_280px] gap-6 max-[900px]:grid-cols-1">
        <Section title="What it did">
          <ul className="flex flex-col gap-2">
            {turns(s.events).map((t, i) => (
              <Turn key={i} t={t} />
            ))}
          </ul>
        </Section>
        <div className="flex flex-col gap-6">
          <Section title="Files it edited">
            {s.edited.length === 0 ? (
              <p className="text-[12.5px] text-mut">No edits through the edit tools. Shell edits (sed, heredocs) aren't recorded.</p>
            ) : (
              <ul className="flex flex-col gap-0.5">
                {s.edited.slice(0, 30).map((e) => (
                  <li key={e.path} className="flex items-baseline gap-2">
                    <Mono className="truncate text-tx">{e.path}</Mono>
                    <span className="ml-auto flex-none text-[11.5px] text-dim">{e.count}×</span>
                  </li>
                ))}
              </ul>
            )}
          </Section>
          <Section title="Tests it ran">
            {tests.length === 0 ? (
              <p className="text-[12.5px] text-mut">None.</p>
            ) : (
              <ul className="flex flex-col gap-0.5">
                {tests.slice(-12).map((c, i) => (
                  <li key={i} className="flex items-baseline gap-2">
                    <span className={cn("text-[12px]", c.ok ? "text-ok" : "text-bad")}>{c.ok ? "passed" : "failed"}</span>
                    <Mono className="truncate text-mut">{c.cmd}</Mono>
                  </li>
                ))}
              </ul>
            )}
          </Section>
        </div>
      </div>
    </div>
  );
}
