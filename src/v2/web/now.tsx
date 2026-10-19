import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState, type FormEvent } from "react";
import { api, type NeedItem, type Overview, type SessionRow } from "./api.ts";
import { ActivityTimeline } from "./activity-chart.tsx";
import { AtlasGraph, LEGEND, LENSES, type Lens } from "./atlas.tsx";
import { areaOf as areaOfPath } from "../area-key.ts";
import { agentName, ago, Button, cn, Empty, go, href, LiveDot, Mono, Section, Toggle } from "./ui.tsx";

const NEED_LABEL: Record<NeedItem["kind"], string> = {
  overlap: "Two agents, same files",
  question: "Question for you",
  stale: "Check this still holds",
  unverified: "Ended without a passing test",
  proposed: "Proposed note",
};

export function NowPage() {
  const q = useQuery({ queryKey: ["overview"], queryFn: api.overview });
  const [lens, setLens] = useState<Lens>("structure");
  if (q.isPending) return <p className="p-6 text-mut">Reading the index and agent transcripts…</p>;
  if (q.error) return <p className="p-6 text-bad">Could not load the overview: {q.error.message}</p>;
  const o = q.data;
  const working = o.sessions.filter((s) => s.state === "working");
  const recent = o.sessions.filter((s) => s.state !== "working").slice(0, 8);
  const week = o.sessions.filter((s) => s.ended > Date.now() - 7 * 86_400_000);
  const files = o.atlas.areas.reduce((s, a) => s + a.files, 0);

  return (
    <div className="flex min-w-0 flex-col gap-6 px-6 py-6 max-[760px]:px-4">
      <header className="max-w-[78ch]">
        <h1 className="font-mono text-[13px] font-semibold text-mut">{o.atlas.project.name}</h1>
        <p className="mt-1.5 text-[20px] font-medium leading-[1.4] text-tx">{o.atlas.project.summary || "This repository has no README summary yet."}</p>
        <p className="mt-2 text-[13.5px] text-mut">
          {o.atlas.areas.length} areas, {files} code files. {week.length ? `${week.length} agent session${week.length === 1 ? "" : "s"} in the last week` : "No agent sessions in the last week"}
          {working.length ? `, ${working.length} working now` : ""}. {o.notes ? `${o.notes} notes written down.` : "Nothing written down yet."}
        </p>
      </header>

      <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_360px] gap-6 max-[1100px]:grid-cols-1">
        <div className="flex min-w-0 flex-col gap-6">
          <Section title="How it is built" aside={<Toggle label="Atlas lens" value={lens} options={LENSES} onChange={setLens} />}>
            <AtlasGraph atlas={o.atlas} lens={lens} onSelect={(k) => k && go(href.atlas(k))} className="h-[640px] max-[760px]:h-[440px]" />
            <p className="mt-2 max-w-[90ch] text-[12.5px] text-mut">{LEGEND[lens]} Select an area to open it.</p>
          </Section>
          {o.activity.length > 0 && (
            <Section title="Who worked on it, last 30 days">
              <div className="rounded-lg border border-line bg-panel px-2 pt-2">
                <ActivityTimeline items={o.activity} onSelect={(id) => go(href.graph(id))} />
              </div>
              <p className="mt-2 text-[12.5px] text-mut">Bars are agent sessions from their first to last event (at least three hours wide so a short one stays visible); dots are commits, coloured by whether an agent co-authored them. Select one to open it in the graph.</p>
            </Section>
          )}
        </div>

        <div className="flex min-w-0 flex-col gap-6">
          <NeedsYou needs={o.needs} />
          {o.relay && <Teammates o={o} />}
          <ThisWeek o={o} />
          {o.gaps.length > 0 && (
            <Section title="Busy areas with nothing written down">
              <ul className="flex flex-col divide-y divide-line overflow-hidden rounded-lg border border-line bg-panel">
                {o.gaps.map((g) => (
                  <li key={g.key}>
                    <a href={href.atlas(g.key)} className="block px-3 py-2 hover:bg-hov">
                      <div className="flex items-baseline gap-2">
                        <Mono className="font-semibold text-tx">{g.key}</Mono>
                        <span className="ml-auto text-[11.5px] text-dim">
                          {g.commits90} commits in 90 days{g.sessions14 ? `, ${g.sessions14} agent session${g.sessions14 === 1 ? "" : "s"}` : ""}
                        </span>
                      </div>
                      <p className="mt-0.5 truncate text-[12px] text-mut">{g.purpose || "No description yet"}</p>
                    </a>
                  </li>
                ))}
              </ul>
              <p className="mt-2 text-[12px] text-mut">No decision, rule or gotcha is anchored here yet. The next one written here is the one most likely to save someone time.</p>
            </Section>
          )}
          <Section title="Agents" aside={<a href={href.review()} className="hover:text-tx">Review the current change</a>}>
            {working.length === 0 && recent.length === 0 && <Empty title="No agent sessions found">sgx reads Claude Code and Codex transcripts for this repository.</Empty>}
            <ul className="flex flex-col gap-2">
              {[...working, ...recent].map((s) => (
                <SessionCard key={s.id} s={s} />
              ))}
            </ul>
          </Section>
        </div>
      </div>
    </div>
  );
}

function NeedsYou({ needs }: { needs: Overview["needs"] }) {
  const [all, setAll] = useState(false);
  const shown = all ? needs : needs.slice(0, 5);
  return (
    <Section title={needs.length ? `Needs you (${needs.length})` : "Needs you"} aside={needs.length > 5 && <button type="button" className="hover:text-tx" onClick={() => setAll(!all)}>{all ? "Show fewer" : `Show all ${needs.length}`}</button>}>
      {needs.length === 0 ? (
        <Empty title="Nothing waits on you">Questions agents ask, proposed notes and unverified changes show up here.</Empty>
      ) : (
        <ul className="flex flex-col divide-y divide-line overflow-hidden rounded-lg border border-line bg-panel">
          {shown.map((n, i) => (
            <li key={i}>
              <a
                href={n.link.note ? href.notes(n.link.note) : n.link.session ? href.session(n.link.session) : href.review()}
                className="block px-3 py-2.5 hover:bg-hov"
              >
                <span className={cn("text-[11.5px] font-medium", n.kind === "question" || n.kind === "overlap" ? "text-bad" : n.kind === "stale" || n.kind === "unverified" ? "text-warn" : "text-acc")}>{NEED_LABEL[n.kind]}</span>
                <span className="mt-0.5 block text-[13px] font-medium leading-[1.35] text-tx">{n.title}</span>
                <span className="mt-0.5 block text-[12px] text-mut">{n.detail}</span>
              </a>
              {n.kind === "question" && n.link.note && <DecideInline slug={n.link.note} />}
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}

export function SessionCard({ s }: { s: SessionRow }) {
  const areas = [...new Set(s.edited.map((e) => areaOfPath(e.path)))];
  const tests = s.commands.filter((c) => c.kind === "test");
  const failed = tests.filter((c) => !c.ok).length;
  return (
    <li>
      <a href={href.session(s.id)} className={cn("block rounded-lg border px-3 py-2.5 hover:bg-hov", s.state === "working" ? "border-[color-mix(in_srgb,var(--ok)_40%,var(--line))] bg-panel" : "border-line bg-panel")}>
        <div className="flex items-center gap-2 text-[12px] text-mut">
          <LiveDot live={s.state === "working"} />
          <span className="font-medium text-tx">{agentName(s.agent)}</span>
          {s.branch && <Mono className="truncate">{s.branch}</Mono>}
          <span className="ml-auto flex-none">{s.state === "working" ? "working now" : ago(s.ended)}</span>
        </div>
        <p className="mt-1 line-clamp-2 text-[13px] leading-[1.4] text-tx">{s.intent.replace(/\s+/g, " ") || "No prompt recorded"}</p>
        <p className="mt-1 text-[12px] text-mut">
          {s.edited.length ? `Edited ${s.edited.length} file${s.edited.length === 1 ? "" : "s"}${areas.length ? ` in ${areas.slice(0, 3).join(", ")}${areas.length > 3 ? ` and ${areas.length - 3} more` : ""}` : ""}` : "No file edits recorded"}
          {tests.length ? `. Tests: ${tests.length - failed} passed${failed ? `, ${failed} failed` : ""}` : ""}
        </p>
      </a>
    </li>
  );
}

/** Answer a question where it is listed; the note becomes an accepted decision. */
function DecideInline({ slug }: { slug: string }) {
  const qc = useQueryClient();
  const [choice, setChoice] = useState("");
  const decide = useMutation({ mutationFn: () => api.answer(slug, choice), onSuccess: () => void qc.invalidateQueries() });
  return (
    <form
      className="flex gap-2 px-3 pb-2.5"
      onSubmit={(e: FormEvent) => {
        e.preventDefault();
        if (choice.trim()) decide.mutate();
      }}
    >
      <input value={choice} onChange={(e) => setChoice(e.target.value)} placeholder="Decide in one sentence" aria-label="Decision" className="h-[28px] min-w-0 flex-1 rounded-md border border-line bg-bg px-2 text-[12.5px] outline-none focus:border-acc" />
      <Button type="submit" tone="primary" disabled={!choice.trim() || decide.isPending}>
        Decide
      </Button>
    </form>
  );
}

function ThisWeek({ o }: { o: Overview }) {
  const d = o.digest;
  const [copied, setCopied] = useState(false);
  const sessions = d.sessions.reduce((s, x) => s + x.count, 0);
  return (
    <Section
      title="This week"
      aside={
        <button
          type="button"
          className="hover:text-tx"
          onClick={() =>
            void api.digestMarkdown(7).then(async (t) => {
              await navigator.clipboard.writeText(t);
              setCopied(true);
              setTimeout(() => setCopied(false), 1500);
            })
          }
        >
          {copied ? "Copied" : "Copy as Markdown"}
        </button>
      }
    >
      <div className="rounded-lg border border-line bg-panel px-3 py-2.5 text-[12.5px] leading-[1.55] text-mut">
        <p>
          <span className="text-tx">{sessions} agent session{sessions === 1 ? "" : "s"}</span>
          {d.sessions.length ? ` (${d.sessions.map((x) => `${agentName(x.agent)} ${x.count}`).join(", ")})` : ""}, <span className="text-tx">{d.commits.total} commit{d.commits.total === 1 ? "" : "s"}</span>
          {d.commits.total ? `, ${d.commits.agent} co-authored by an agent` : ""}.
        </p>
        <p>
          <span className="text-tx">{d.notesAdded.length} note{d.notesAdded.length === 1 ? "" : "s"} added</span>, {d.questions.length} open question{d.questions.length === 1 ? "" : "s"}, {d.stale.length} accepted note{d.stale.length === 1 ? "" : "s"} to re-check.
        </p>
        {d.areas.length > 0 && <p>Busiest: {d.areas.slice(0, 3).map((a) => a.key).join(", ")}.</p>}
      </div>
    </Section>
  );
}

/** Teammates' agent sessions from the relay: what they are on now, so two agents don't edit the same code. */
function Teammates({ o }: { o: Overview }) {
  const relay = o.relay!;
  const working = o.team.filter((s) => s.state === "working");
  const ended = o.team.filter((s) => s.state !== "working").sort((a, b) => b.ended - a.ended).slice(0, 4);
  return (
    <Section title="Teammates' agents" aside={<span title={relay.url}>{relay.error ? <span className="text-bad">relay unreachable</span> : relay.fetched ? `synced ${ago(relay.fetched)}` : "not synced yet"}</span>}>
      {relay.error && <p className="mb-2 text-[12px] text-bad">{relay.error}</p>}
      {working.length + ended.length === 0 ? (
        <Empty title="No teammate sessions in the last day">Clones that ran `sgx v2 relay join {relay.url}` show up here while their agents work.</Empty>
      ) : (
        <ul className="flex flex-col divide-y divide-line overflow-hidden rounded-lg border border-line bg-panel">
          {[...working, ...ended].map((s) => (
            <li key={`${s.client}:${s.id}`} className="px-3 py-2">
              <div className="flex items-baseline gap-2 text-[12px]">
                <LiveDot live={s.state === "working"} />
                <span className="font-medium text-tx">{s.person}</span>
                <span className="text-mut">{agentName(s.agent)}</span>
                {s.branch && <Mono className="text-dim">{s.branch}</Mono>}
                <span className="ml-auto text-dim">{s.state === "working" ? "working now" : ago(s.ended)}</span>
              </div>
              <p className="mt-0.5 truncate text-[12.5px] text-tx">{s.intent || "No prompt recorded"}</p>
              {s.files.length > 0 && (
                <p className="mt-0.5 truncate text-[11.5px] text-mut">
                  {s.files.slice(0, 3).join(", ")}
                  {s.files.length > 3 ? ` and ${s.files.length - 3} more` : ""}
                </p>
              )}
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}
