/** Review (docs/v2/ui.md): the packet for the current change, drawn on the map, with checks, notes and saving a verdict. */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { api, type Overview, type ReviewPacket } from "./api.ts";
import { FlowMap, type FlowNode, type FlowReach } from "./flowmap.tsx";
import { agentName, ago, Block, Button, cn, CopyButton, Empty, Failed, field, href, Loading, Mono, NoteKind, oneLine, plainText, plural, Rows, Toggle } from "./ui.tsx";

function changeNodes(o: Overview, r: ReviewPacket): { nodes: FlowNode[]; reach: FlowReach[] } {
  const changed = new Map(r.areas.map((a) => [a.key, a]));
  const reachedBy = new Map<string, number>();
  for (const x of r.reach) reachedBy.set(x.from, (reachedBy.get(x.from) ?? 0) + x.callers);
  const nodes = o.atlas.areas.map((a): FlowNode => {
    const c = changed.get(a.key);
    const callers = reachedBy.get(a.key);
    if (c) return { id: a.key, title: a.key, desc: plainText(a.purpose), tone: "changed", foot: c.symbols ? `${plural(c.symbols, "symbol")} changed in ${plural(c.files, "file")}` : `${plural(c.files, "file")} changed, no symbols`, short: c.symbols ? `${c.symbols} changed` : plural(c.files, "file") };
    if (callers) return { id: a.key, title: a.key, desc: plainText(a.purpose), tone: "reached", foot: `${plural(callers, "caller")} into the change`, short: plural(callers, "caller") };
    return { id: a.key, title: a.key, desc: plainText(a.purpose), quiet: true, foot: "" };
  });
  return { nodes, reach: r.reach.map((x) => ({ from: x.from, to: x.to, n: x.callers, label: plural(x.callers, "caller") })) };
}

export function ReviewPage() {
  const qc = useQueryClient();
  const review = useQuery({ queryKey: ["review"], queryFn: () => api.review() });
  const overview = useQuery({ queryKey: ["overview"], queryFn: api.overview });
  const [verdict, setVerdict] = useState<"approved" | "changes" | "comment">("approved");
  const [comment, setComment] = useState("");
  const [selected, setSelected] = useState<string | null>(null);
  const saved = useQuery({ queryKey: ["reviews"], queryFn: api.reviews });
  const save = useMutation({ mutationFn: () => api.saveReview(verdict, comment), onSuccess: () => (setComment(""), void qc.invalidateQueries()) });
  const status = useMutation({ mutationFn: ({ slug, s }: { slug: string; s: "accepted" | "retired" }) => api.setStatus(slug, s), onSuccess: () => void qc.invalidateQueries() });
  const map = useMemo(() => (overview.data && review.data ? changeNodes(overview.data, review.data) : null), [overview.data, review.data]);
  if (review.isPending) return <Loading>Diffing against the base, refreshing the changed files, walking callers…</Loading>;
  if (review.error) return <Failed>Could not build the review: {review.error.message}</Failed>;
  const r = review.data;
  const code = r.files.filter((f) => !f.path.startsWith(".sgx/notes/"));
  const counts = { passed: r.tests.filter((t) => t.status === "passed").length, failed: r.tests.filter((t) => t.status === "failed").length, notRun: r.tests.filter((t) => t.status === "not run").length };

  const savedList = (
    <Block title="Saved reviews">
      {(saved.data ?? []).length === 0 ? (
        <p className="text-[12.5px] text-mut">None yet. A saved review is committed with the change and shows up beside every file it covered.</p>
      ) : (
        <Rows>
          {saved.data!.slice(0, 8).map((x) => (
            <li key={x.slug}>
              <a href={href.thing(`review:${x.slug}`)} className="block px-3 py-1.5 hover:bg-raise">
                <span className={cn("block text-[12px] font-medium", x.verdict === "approved" ? "text-agent" : x.verdict === "changes" ? "text-warn" : "text-mut")}>
                  {x.verdict === "approved" ? "Approved" : x.verdict === "changes" ? "Changes requested" : "Comment"}, {x.created}
                </span>
                <span className="mt-0.5 block text-[13px] text-tx">{x.title}</span>
              </a>
            </li>
          ))}
        </Rows>
      )}
    </Block>
  );

  if (!r.files.length)
    return (
      <div className="h-full overflow-y-auto bg-pane">
        <div className="flex max-w-[760px] flex-col gap-5 px-5 py-4 max-[760px]:px-4">
          <div>
            <h1 className="text-[14px] font-semibold leading-[1.3]">No change against {r.base.label}</h1>
            <p className="mt-2 max-w-[68ch] text-[14px] leading-[1.5] text-tx">Edits in the working tree, or commits on a branch since it left the default branch, show up here with what they reach, the tests run after them and the notes they touch. An agent gets the same packet from sgx review before it says it is done.</p>
          </div>
          {savedList}
        </div>
      </div>
    );

  return (
    <div className="grid h-full min-h-0 grid-cols-[minmax(0,1fr)_340px] max-[1180px]:block max-[1180px]:overflow-y-auto">
      <div className="scroll-thin min-h-0 min-w-0 overflow-y-auto bg-pane max-[1180px]:overflow-visible">
        <div className="flex flex-col gap-5 px-5 py-4 max-[760px]:px-4">
          <header className="flex flex-wrap items-start gap-4">
            <div className="max-w-[76ch]">
              <h1 className="text-[20px] font-semibold leading-[1.3]">
                {plural(code.length, "file")} changed in {plural(r.areas.length, "area")}
              </h1>
              <p className="mt-1.5 text-[13px] text-mut">
                Against {r.base.label}
                {r.base.branch ? ` on ${r.base.branch}` : ""}. {plural(r.symbols.length, "symbol")} changed; {plural(r.symbols.reduce((s, x) => s + x.callers, 0), "call site")} outside the change reach them. Tests: {counts.passed} passed, {counts.failed} failed, {counts.notRun} not run after the last edit.
              </p>
            </div>
            <CopyButton className="ml-auto" label="Copy as PR description" get={() => api.reviewMarkdown()} />
          </header>

          {r.missing.length > 0 && (
            <div className="rounded-md border border-[color-mix(in_srgb,var(--warn)_45%,var(--line))] bg-[color-mix(in_srgb,var(--warn)_8%,var(--pane))] px-4 py-3">
              <h2 className="text-[13px] font-semibold text-tx">Before this merges</h2>
              <ul className="mt-1 flex flex-col gap-0.5 text-[13px] text-tx">
                {r.missing.map((m) => (
                  <li key={m}>{m}</li>
                ))}
              </ul>
            </div>
          )}

          <Block title="Where it reaches">
            {map ? (
              <FlowMap nodes={map.nodes} edges={overview.data!.atlas.edges} reach={map.reach} unit="area" selected={selected} onSelect={(k) => setSelected(k === selected ? null : k)} label={`The change on the map: ${r.areas.length} changed areas and the areas that call into them`} className="h-[440px] max-[760px]:h-[380px]" />
            ) : (
              <div className="h-[440px] rounded-md border border-line" />
            )}
            <p className="mt-2 max-w-[92ch] text-[12.5px] text-mut">
              Blue areas hold the change. An orange arrow points from an area that calls changed code to the area it calls into, with the number of callers.
              {selected && (
                <>
                  {" "}
                  <a href={href.area(selected)} className="text-tx underline underline-offset-2">
                    Open {selected}
                  </a>
                </>
              )}
            </p>
          </Block>

          <Block title="Changed symbols, by reach">
            {r.symbols.length === 0 ? (
              <p className="text-[12.5px] text-mut">No symbol changed: the files are prose, config or new and empty.</p>
            ) : (
              <div className="overflow-x-auto rounded-md border border-line">
                <table className="w-full min-w-[680px] text-left text-[12.5px]">
                  <thead className="border-b border-line text-mut">
                    <tr>
                      <th className="px-3 py-1.5 font-medium">Symbol</th>
                      <th className="px-3 py-1.5 font-medium">File</th>
                      <th className="px-3 py-1.5 text-right font-medium">Call sites outside</th>
                      <th className="px-3 py-1.5 font-medium">From areas</th>
                      <th className="px-3 py-1.5 font-medium">Tests</th>
                    </tr>
                  </thead>
                  <tbody>
                    {r.symbols.slice(0, 60).map((s) => (
                      <tr key={`${s.path}#${s.qualname}`} className="border-b border-line2 last:border-b-0 hover:bg-raise">
                        <td className="px-3 py-1.5">
                          <a href={s.qualname ? href.symbol(s.path, s.qualname) : href.file(s.path)} className="font-mono text-[12px] text-tx hover:underline">
                            {s.qualname || s.path.slice(s.path.lastIndexOf("/") + 1)}
                          </a>
                        </td>
                        <td className="px-3 py-1.5">
                          <a href={href.file(s.path, s.line)} className="font-mono text-[12px] text-mut hover:text-tx hover:underline">
                            {s.path}:{s.line}
                          </a>
                        </td>
                        <td className="px-3 py-1.5 text-right tabular-nums">{s.callers}</td>
                        <td className="px-3 py-1.5 text-mut">{s.callerAreas.slice(0, 3).join(", ")}</td>
                        <td className="px-3 py-1.5 text-mut">{s.tests.length ? s.tests.length : <span className="text-warn">none</span>}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Block>

          <Block title="Changed files">
            <ul className="columns-2 gap-6 max-[900px]:columns-1">
              {r.files.map((f) => (
                <li key={f.path} className="flex items-baseline gap-2 py-0.5">
                  <span className={cn("w-[58px] flex-none text-[12px]", f.status === "added" ? "text-agent" : f.status === "deleted" ? "text-bad" : "text-mut")}>{f.status}</span>
                  {f.status === "deleted" ? (
                    <Mono className="truncate text-mut">{f.path}</Mono>
                  ) : (
                    <a href={f.path.startsWith(".sgx/notes/") ? href.note(f.path.slice(11).replace(/\.md$/, "")) : href.file(f.path)} className="truncate font-mono text-[12px] text-tx hover:underline">
                      {f.path}
                    </a>
                  )}
                </li>
              ))}
            </ul>
          </Block>
        </div>
      </div>

      <aside className="scroll-thin min-h-0 min-w-0 overflow-y-auto border-l border-line max-[1180px]:overflow-visible max-[1180px]:border-l-0 max-[1180px]:border-t">
        <div className="flex flex-col gap-4 px-4 py-5">
          <Block title="Checks">
            {r.tests.length === 0 ? (
              <p className="text-[12.5px] text-warn">No test file reaches this change.</p>
            ) : (
              <Rows>
                {r.tests.map((t) => (
                  <li key={t.file} className="flex items-baseline gap-2 px-3 py-1.5">
                    <span className={cn("w-[52px] flex-none text-[12px] font-medium", t.status === "passed" ? "text-agent" : t.status === "failed" ? "text-bad" : "text-warn")}>{t.status}</span>
                    <a href={href.file(t.file)} className="truncate font-mono text-[12px] text-tx hover:underline">
                      {t.file}
                    </a>
                    {t.run && <span className="ml-auto flex-none text-[11.5px] text-dim">{ago(t.run.ts)}</span>}
                  </li>
                ))}
              </Rows>
            )}
            {r.untested.length > 0 && (
              <p className="mt-2 text-[12.5px] text-mut">
                No test reaches {r.untested.slice(0, 4).map((u) => u.split(" ")[0]).join(", ")}
                {r.untested.length > 4 ? ` and ${r.untested.length - 4} more` : ""}.
              </p>
            )}
          </Block>

          <Block title="Notes this change touches">
            {r.governing.length === 0 ? (
              <p className="text-[12.5px] text-mut">No decision, rule or gotcha is anchored to the changed code.</p>
            ) : (
              <Rows>
                {r.governing.map((g) => (
                  <li key={g.slug}>
                    <a href={href.note(g.slug)} className="block px-3 py-1.5 hover:bg-raise">
                      <span className="flex flex-wrap items-baseline gap-x-2">
                        <NoteKind kind={g.kind} />
                        {g.freshness !== "current" && <span className="text-[12px] text-warn">anchor {g.freshness}: confirm it still holds</span>}
                        {g.status === "proposed" && <span className="text-[12px] text-mut">proposed</span>}
                      </span>
                      <span className="mt-0.5 block text-[13px] leading-[1.35] text-tx">{g.title}</span>
                      <span className="mt-0.5 block truncate font-mono text-[11.5px] text-mut">on {g.hits.join(", ")}</span>
                    </a>
                  </li>
                ))}
              </Rows>
            )}
          </Block>

          {r.proposed.length > 0 && (
            <Block title="Notes added or edited here">
              <Rows>
                {r.proposed.map((p) => (
                  <li key={p.slug} className="px-3 py-2">
                    <span className="flex items-baseline gap-2">
                      <NoteKind kind={p.kind} />
                      <span className="text-[12px] text-mut">{p.status}</span>
                    </span>
                    <a href={href.note(p.slug)} className="mt-0.5 block text-[13px] leading-[1.35] text-tx hover:underline">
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
              </Rows>
            </Block>
          )}

          <Block title="Who made it">
            {r.sessions.length === 0 ? (
              <p className="text-[12.5px] text-mut">No agent session recorded edits to these files; the change came from a person or an agent sgx can't read.</p>
            ) : (
              <Rows>
                {r.sessions.map((s) => (
                  <li key={s.id}>
                    <a href={href.session(s.id)} className="block px-3 py-1.5 hover:bg-raise">
                      <span className="block text-[12px] text-mut">
                        <span className="font-medium text-tx">{agentName(s.agent)}</span> {s.state === "working" ? "working now" : ago(s.ended)}, edited {s.edited.length} of these files
                      </span>
                      <span className="mt-0.5 line-clamp-2 text-[13px] text-tx">{oneLine(s.intent)}</span>
                    </a>
                  </li>
                ))}
              </Rows>
            )}
          </Block>

          <Block title="Save this review">
            <form
              className="flex flex-col gap-2"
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
              <textarea value={comment} onChange={(e) => setComment(e.target.value)} rows={3} placeholder="What you checked, what you accepted and why, what has to change" aria-label="Review comment" className={field} />
              <div className="flex items-center gap-3">
                <Button type="submit" tone="primary" disabled={save.isPending}>
                  Save review
                </Button>
                <span className="text-[12px] text-mut">{save.data ? `Saved ${save.data.file}. Commit it with the change.` : "Writes the packet and your verdict to .sgx/reviews/."}</span>
              </div>
              {save.error && <p className="text-[12.5px] text-bad">{save.error.message}</p>}
            </form>
          </Block>

          {savedList}
        </div>
      </aside>
    </div>
  );
}
