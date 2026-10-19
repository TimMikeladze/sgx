import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "./api.ts";
import { AtlasGraph, LEGEND } from "./atlas.tsx";
import { agentName, ago, Button, cn, Empty, href, KindTag, Mono, Section, Toggle } from "./ui.tsx";

export function ReviewPage() {
  const qc = useQueryClient();
  const review = useQuery({ queryKey: ["review"], queryFn: () => api.review() });
  const overview = useQuery({ queryKey: ["overview"], queryFn: api.overview });
  const [copied, setCopied] = useState(false);
  const [verdict, setVerdict] = useState<"approved" | "changes" | "comment">("approved");
  const [comment, setComment] = useState("");
  const saved = useQuery({ queryKey: ["reviews"], queryFn: api.reviews });
  const save = useMutation({ mutationFn: () => api.saveReview(verdict, comment), onSuccess: () => (setComment(""), void qc.invalidateQueries()) });
  const [selected, setSelected] = useState<string | null>(null);
  const status = useMutation({ mutationFn: ({ slug, s }: { slug: string; s: "accepted" | "retired" }) => api.setStatus(slug, s), onSuccess: () => void qc.invalidateQueries() });
  if (review.isPending) return <p className="p-6 text-mut">Diffing against the base, refreshing the changed files, walking callers…</p>;
  if (review.error) return <p className="p-6 text-bad">Could not build the review: {review.error.message}</p>;
  const r = review.data;
  const code = r.files.filter((f) => !f.path.startsWith(".sgx/notes/"));
  const counts = { passed: r.tests.filter((t) => t.status === "passed").length, failed: r.tests.filter((t) => t.status === "failed").length, notRun: r.tests.filter((t) => t.status === "not run").length };
  const copy = async () => {
    await navigator.clipboard.writeText(await api.reviewMarkdown());
    setCopied(true);
    setTimeout(() => setCopied(false), 1600);
  };

  if (!r.files.length)
    return (
      <div className="p-6">
        <Empty title={`No change against ${r.base.label}`}>Edits in the working tree, or commits on a branch since it left the default branch, show up here with their reach, checks and the notes they touch.</Empty>
      </div>
    );

  return (
    <div className="flex min-w-0 flex-col gap-6 px-6 py-6 max-[760px]:px-4">
      <header className="flex flex-wrap items-start gap-4">
        <div className="max-w-[80ch]">
          <h1 className="text-[20px] font-semibold leading-[1.3]">
            {code.length} file{code.length === 1 ? "" : "s"} changed in {r.areas.length} area{r.areas.length === 1 ? "" : "s"}
          </h1>
          <p className="mt-1 text-[13.5px] text-mut">
            Against {r.base.label}
            {r.base.branch ? ` on ${r.base.branch}` : ""}. {r.symbols.length} symbols changed; {r.symbols.reduce((s, x) => s + x.callers, 0)} call sites outside the change reach them. Tests: {counts.passed} passed, {counts.failed} failed, {counts.notRun} not run after the last edit.
          </p>
        </div>
        <Button className="ml-auto" onClick={() => void copy()}>
          {copied ? "Copied" : "Copy as PR description"}
        </Button>
      </header>

      {r.missing.length > 0 && (
        <div className="rounded-lg border border-[color-mix(in_srgb,var(--warn)_45%,var(--line))] bg-[color-mix(in_srgb,var(--warn)_7%,var(--panel))] px-4 py-3">
          <h2 className="text-[13px] font-semibold text-tx">Before this merges</h2>
          <ul className="mt-1 flex flex-col gap-0.5 text-[13px] text-tx">
            {r.missing.map((m) => (
              <li key={m}>{m}</li>
            ))}
          </ul>
        </div>
      )}

      <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_440px] gap-6 max-[1150px]:grid-cols-1">
        <Section title="Where it reaches">
          {overview.data ? <AtlasGraph atlas={overview.data.atlas} lens="change" review={r} selected={selected} onSelect={setSelected} className="h-[520px] max-[760px]:h-[400px]" /> : <div className="h-[520px] rounded-lg border border-line" />}
          <p className="mt-2 text-[12.5px] text-mut">{LEGEND.change}</p>
        </Section>

        <div className="flex min-w-0 flex-col gap-6">
          <Section title="Checks">
            {r.tests.length === 0 ? (
              <p className="text-[13px] text-warn">No test file reaches this change.</p>
            ) : (
              <ul className="flex flex-col divide-y divide-line overflow-hidden rounded-lg border border-line bg-panel">
                {r.tests.map((t) => (
                  <li key={t.file} className="flex items-baseline gap-2 px-3 py-1.5">
                    <span className={cn("w-[56px] flex-none text-[12px] font-medium", t.status === "passed" ? "text-ok" : t.status === "failed" ? "text-bad" : "text-warn")}>{t.status === "not run" ? "not run" : t.status}</span>
                    <Mono className="truncate text-tx">{t.file}</Mono>
                    {t.run && <span className="ml-auto flex-none text-[11.5px] text-dim">{ago(t.run.ts)}</span>}
                  </li>
                ))}
              </ul>
            )}
            {r.untested.length > 0 && <p className="mt-2 text-[12.5px] text-mut">No test reaches {r.untested.slice(0, 4).map((u) => u.split(" ")[0]).join(", ")}{r.untested.length > 4 ? ` and ${r.untested.length - 4} more` : ""}.</p>}
          </Section>

          <Section title="Notes this change touches">
            {r.governing.length === 0 ? (
              <p className="text-[13px] text-mut">No decision, rule or gotcha is anchored to the changed code.</p>
            ) : (
              <ul className="flex flex-col gap-2">
                {r.governing.map((g) => (
                  <li key={g.slug}>
                    <a href={href.notes(g.slug)} className="block rounded-md border border-line bg-panel px-3 py-2 hover:bg-hov">
                      <div className="flex items-center gap-2">
                        <KindTag kind={g.kind} />
                        {g.freshness !== "current" && <span className="text-[12px] text-warn">anchor {g.freshness}: confirm it still holds</span>}
                        {g.status === "proposed" && <span className="text-[12px] text-mut">proposed</span>}
                      </div>
                      <p className="mt-1 text-[13px] font-medium text-tx">{g.title}</p>
                      <p className="mt-0.5 truncate text-[12px] text-mut">on {g.hits.join(", ")}</p>
                    </a>
                  </li>
                ))}
              </ul>
            )}
          </Section>

          {r.proposed.length > 0 && (
            <Section title="Notes added or edited here">
              <ul className="flex flex-col gap-2">
                {r.proposed.map((p) => (
                  <li key={p.slug} className="rounded-md border border-line bg-panel px-3 py-2">
                    <div className="flex items-center gap-2">
                      <KindTag kind={p.kind} />
                      <span className="text-[12px] text-mut">{p.status}</span>
                    </div>
                    <a href={href.notes(p.slug)} className="mt-1 block text-[13px] font-medium text-tx hover:underline">
                      {p.title}
                    </a>
                    {p.status === "proposed" && (
                      <div className="mt-2 flex gap-2">
                        <Button tone="primary" onClick={() => status.mutate({ slug: p.slug, s: "accepted" })} disabled={status.isPending}>
                          Accept
                        </Button>
                        <Button tone="danger" onClick={() => status.mutate({ slug: p.slug, s: "retired" })} disabled={status.isPending}>
                          Reject
                        </Button>
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            </Section>
          )}

          <Section title="Who made it">
            {r.sessions.length === 0 ? (
              <p className="text-[13px] text-mut">No agent session recorded edits to these files; the change came from a person or an agent sgx can't read.</p>
            ) : (
              <ul className="flex flex-col gap-2">
                {r.sessions.map((s) => (
                  <li key={s.id}>
                    <a href={href.session(s.id)} className="block rounded-md border border-line bg-panel px-3 py-2 hover:bg-hov">
                      <p className="text-[12px] text-mut">
                        <span className="font-medium text-tx">{agentName(s.agent)}</span> {s.state === "working" ? "working now" : ago(s.ended)}, edited {s.edited.length} of these files
                      </p>
                      <p className="mt-0.5 line-clamp-2 text-[13px] text-tx">{s.intent.replace(/\s+/g, " ")}</p>
                    </a>
                  </li>
                ))}
              </ul>
            )}
          </Section>
        </div>
      </div>

      <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_440px] gap-6 max-[1150px]:grid-cols-1">
        <Section title="Save this review">
          <form
            className="flex flex-col gap-2 rounded-lg border border-line bg-panel p-3"
            onSubmit={(e) => {
              e.preventDefault();
              save.mutate();
            }}
          >
            <Toggle
              label="Verdict"
              value={verdict}
              onChange={setVerdict}
              options={[
                { id: "approved", label: "Approve" },
                { id: "changes", label: "Request changes" },
                { id: "comment", label: "Comment only" },
              ]}
            />
            <textarea value={comment} onChange={(e) => setComment(e.target.value)} rows={3} placeholder="What you checked, what you accepted and why, what has to change" aria-label="Review comment" className="w-full rounded-md border border-line bg-bg px-2.5 py-1.5 text-[13px] outline-none focus:border-acc" />
            <div className="flex items-center gap-3">
              <Button type="submit" tone="primary" disabled={save.isPending}>
                Save review
              </Button>
              <span className="text-[12px] text-mut">{save.data ? `Saved ${save.data.file}. Commit it with the change.` : "Writes the packet and your verdict to .sgx/reviews/, to commit with the change."}</span>
            </div>
            {save.error && <p className="text-[12.5px] text-bad">{save.error.message}</p>}
          </form>
        </Section>
        <Section title="Saved reviews">
          {(saved.data ?? []).length === 0 ? (
            <p className="text-[13px] text-mut">None yet. Saved reviews show up in the graph beside every file they covered.</p>
          ) : (
            <ul className="flex flex-col gap-2">
              {saved.data!.slice(0, 8).map((x) => (
                <li key={x.slug}>
                  <a href={href.graph(`review:${x.slug}`)} className="block rounded-md border border-line bg-panel px-3 py-2 hover:bg-hov">
                    <p className={cn("text-[12px] font-medium", x.verdict === "approved" ? "text-ok" : x.verdict === "changes" ? "text-warn" : "text-mut")}>{x.verdict === "approved" ? "Approved" : x.verdict === "changes" ? "Changes requested" : "Comment"}, {x.created}</p>
                    <p className="mt-0.5 text-[13px] text-tx">{x.title}</p>
                  </a>
                </li>
              ))}
            </ul>
          )}
        </Section>
      </div>

      <Section title="Changed symbols, by reach">
        <div className="overflow-x-auto rounded-lg border border-line bg-panel">
          <table className="w-full min-w-[680px] text-left text-[12.5px]">
            <thead className="border-b border-line text-mut">
              <tr>
                <th className="px-3 py-2 font-medium">Symbol</th>
                <th className="px-3 py-2 font-medium">File</th>
                <th className="px-3 py-2 text-right font-medium">Call sites outside</th>
                <th className="px-3 py-2 font-medium">From areas</th>
                <th className="px-3 py-2 font-medium">Tests</th>
              </tr>
            </thead>
            <tbody>
              {r.symbols.slice(0, 40).map((s) => (
                <tr key={`${s.path}#${s.qualname}`} className="border-b border-line2 last:border-b-0">
                  <td className="px-3 py-1.5">
                    <a href={href.graph(`sym:${s.path}#${s.qualname}`)} className="hover:underline">
                      <Mono className="text-tx">{s.qualname}</Mono>
                    </a>
                  </td>
                  <td className="px-3 py-1.5">
                    <Mono className="text-mut">
                      {s.path}:{s.line}
                    </Mono>
                  </td>
                  <td className="px-3 py-1.5 text-right tabular-nums">{s.callers}</td>
                  <td className="px-3 py-1.5 text-mut">{s.callerAreas.slice(0, 3).join(", ")}</td>
                  <td className="px-3 py-1.5 text-mut">{s.tests.length ? `${s.tests.length}` : <span className="text-warn">none</span>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Section>
    </div>
  );
}
