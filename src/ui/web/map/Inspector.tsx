/**
 * The Inspect tab: one topic with everything sgx knows about it. Its note and kind, the choices a
 * typed node offers, guards (frozen / ask-first), asks to the agent, branches, anchors with their
 * staleness, impact (callers, tests) and the diff since HEAD.
 */
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { FileLink, HandlePill } from "@/components/bits";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Kbd } from "@/components/ui/kbd";
import { api, type MapScope } from "@/lib/api";
import { ago } from "@/lib/format";
import { cn } from "@/lib/utils";
import type { MapActions } from "./actions";
import { branchColor, colorOf, KIND, KINDS, pathTo, SETTLED, type Branch, type MapNode, type Session, type TreeIndex } from "./model";
import { DiffStat, DiffView, KindIcon, LockIcon, LongMarkdown, Markdown, MermaidBlock, Placeholder, Section, Spinner } from "./ui";

export const MOD_HINT = "Side questions and branches need Claude Code with the sgx mod";

interface Props {
  node: MapNode;
  tree: TreeIndex;
  scope: MapScope;
  session: Session;
  connected: boolean;
  readOnly: boolean;
  stale: { target: string; state: "changed" | "dangling" }[];
  status: string | null;
  actions: MapActions;
  onSelect: (id: string) => void;
  onDelete: (id: string) => void;
  /** Focus the branch box (B). */
  branchInputRef?: React.Ref<HTMLInputElement>;
}

function Chip({ children, onClick, title }: { children: React.ReactNode; onClick?: () => void; title?: string }) {
  return (
    <button onClick={onClick} title={title} className="inline-flex h-[26px] max-w-full items-center gap-1.5 rounded-md border border-line bg-bg px-2.5 text-[12px] hover:border-tx">
      {children}
    </button>
  );
}

function OptionsSection({ node, actions, connected, readOnly }: { node: MapNode; actions: MapActions; connected: boolean; readOnly: boolean }) {
  const [draft, setDraft] = useState("");
  return (
    <Section title="Options" sub={node.status === "decided" ? "Decided" : "Your call"}>
      <div className="grid gap-1.5">
        {node.options.map((o) => {
          const chosen = node.chosen === o.label;
          return (
            <div key={o.label} className={cn("grid grid-cols-[1fr_auto] items-center gap-2.5 rounded-md border border-line bg-bg py-2 pl-3 pr-2", chosen && "border-[var(--m-decision)] bg-[color-mix(in_srgb,var(--m-decision)_9%,var(--bg))]")}>
              <div className="min-w-0">
                <b className="text-[13px] font-semibold">{o.label}</b>
                {o.note && <p className="mt-0.5 text-[12px] text-mut">{o.note}</p>}
              </div>
              <span className="flex items-center gap-1.5">
                {connected && (
                  <Button
                    variant="ghost"
                    title="Investigate this option in a branch; Claude keeps working"
                    onClick={() =>
                      void actions.ask("branch", node.id, {
                        question: `What would it take to choose "${o.label}" for "${node.label}" in this codebase, and what are the tradeoffs against the other options (${node.options.map((x) => x.label).filter((l) => l !== o.label).join(", ") || "none listed"})?`,
                      })
                    }
                  >
                    Explore
                  </Button>
                )}
                {chosen ? (
                  <span className="text-[12px] font-semibold text-[var(--m-decision)]">Chosen</span>
                ) : (
                  <Button variant={node.status === "open" ? "default" : "secondary"} disabled={readOnly} onClick={() => void actions.ask("decide", node.id, { choice: o.label })}>
                    Choose
                  </Button>
                )}
              </span>
            </div>
          );
        })}
        {!node.options.length && <Placeholder>No options yet. Add one below, or ask the agent to lay them out.</Placeholder>}
      </div>
      <form
        className="mt-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (!draft.trim()) return;
          void actions.act({ action: "update", node: node.id, options: [...node.options, { label: draft.trim() }] });
          setDraft("");
        }}
      >
        <Input value={draft} onChange={(e) => setDraft(e.target.value)} placeholder="Add an option" aria-label="Add an option" disabled={readOnly} />
      </form>
      {node.status === "decided" && (
        <Button variant="ghost" className="mt-2 -ml-2" onClick={() => void actions.act({ action: "update", node: node.id, status: "open", chosen: "" })}>
          Reopen decision
        </Button>
      )}
    </Section>
  );
}

function TypedSection({ node, actions, connected, readOnly }: { node: MapNode; actions: MapActions; connected: boolean; readOnly: boolean }) {
  const status = (s: string) => void actions.act({ action: "update", node: node.id, status: s });
  switch (node.kind) {
    case "decision":
      return <OptionsSection node={node} actions={actions} connected={connected} readOnly={readOnly} />;
    case "idea":
      return (
        <Section title="Suggestion" sub={node.status === "proposed" ? "Waiting on you" : node.status === "accepted" ? "Accepted" : "Dismissed"}>
          <div className="flex flex-wrap items-center gap-1.5">
            {node.status === "proposed" ? (
              <>
                <Button onClick={() => void actions.ask("accept", node.id, { mode: "main" })}>Accept and build it</Button>
                <Button variant="secondary" onClick={() => void actions.dismiss(node.id)}>Dismiss</Button>
              </>
            ) : (
              <>
                <span className="text-[12px] text-mut">{node.status === "accepted" ? "You accepted this idea." : "You dismissed this idea."}</span>
                <Button variant="ghost" onClick={() => status("proposed")}>Undo</Button>
              </>
            )}
          </div>
        </Section>
      );
    case "risk":
      return (
        <Section title="Risk" sub={node.status === "resolved" ? "Resolved" : "Open"}>
          <div className="flex flex-wrap gap-1.5">
            {node.status === "resolved" ? (
              <Button variant="secondary" onClick={() => status("open")}>Reopen</Button>
            ) : (
              <>
                <Button variant="secondary" onClick={() => void actions.ask("prompt", node.id, { question: "Fix this risk, then mark it resolved on the map.", mode: "main" })}>Ask the agent to fix it</Button>
                <Button variant="secondary" onClick={() => status("resolved")}>Mark resolved</Button>
              </>
            )}
          </div>
        </Section>
      );
    case "task":
      return (
        <Section title="Task">
          <div role="radiogroup" aria-label="Task status" className="inline-flex overflow-hidden rounded-md border border-line bg-panel">
            {["todo", "doing", "blocked", "done"].map((s) => (
              <button key={s} role="radio" aria-checked={node.status === s} onClick={() => status(s)} className={cn("border-l border-line px-2.5 py-1 text-[12px] capitalize text-mut first:border-l-0", node.status === s && "bg-hov text-tx")}>
                {s}
              </button>
            ))}
          </div>
        </Section>
      );
    default:
      return null;
  }
}

/** A prototype branch's full worktree diff, fetched when its card is opened. */
function BranchDiff({ req, scope }: { req: string; scope: MapScope }) {
  const q = useQuery({ queryKey: ["map", scope, "branch-diff", req], queryFn: () => api.mapBranchDiff(req, scope), retry: false });
  if (q.isLoading) return <div className="mt-1.5 text-[12px] text-dim">Loading diff…</div>;
  if (q.isError) return <div className="mt-1.5 text-[12px] text-bad">{q.error.message}</div>;
  return q.data?.diff ? <DiffView text={q.data.diff} /> : <Placeholder>No diff (the worktree may be gone).</Placeholder>;
}

function BranchCard({ b, actions, scope }: { b: Branch; actions: MapActions; scope: MapScope }) {
  const [showDiff, setShowDiff] = useState(false);
  return (
    <div className="mt-2 rounded-lg border border-line bg-bg px-3 py-2.5">
      <div className="mb-1 flex items-center justify-between gap-2 text-[12px]">
        <span className={cn("inline-flex items-center gap-1.5 font-semibold", b.status === "running" ? "text-acc" : b.status === "failed" ? "text-bad" : "text-ok")}>
          {b.status === "running" && <Spinner />}
          {b.status === "running" ? "Exploring" : b.status === "done" ? "Finished" : "Failed"}
        </span>
        <small className="text-dim">{ago(b.endedAt ?? b.startedAt)}</small>
      </div>
      <h4 className="text-[13px] font-semibold">{b.question}</h4>
      {b.answer && <div className="mt-1.5"><LongMarkdown text={b.answer} /></div>}
      {b.worktree && b.diffStat && <div className="mt-2"><DiffStat stat={b.diffStat} /></div>}
      {b.worktree && !b.discarded && (
        <>
          <button className="mt-1 text-[12px] text-acc" aria-expanded={showDiff} onClick={() => setShowDiff(!showDiff)}>
            {showDiff ? "Hide diff" : "Show diff"}
          </button>
          {showDiff && <BranchDiff req={b.req} scope={scope} />}
        </>
      )}
      {b.status === "done" && !b.discarded && (
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          {b.adopted ? (
            <span className="text-[12px] text-mut">Handed to Claude</span>
          ) : (
            <Button onClick={() => void actions.ask("adopt", undefined, { branch: b.req })}>{b.worktree ? "Adopt: hand code to Claude" : "Adopt: hand to Claude"}</Button>
          )}
          {b.worktree && (
            <Button variant="ghost" onClick={() => confirm("Remove this prototype's worktree and its git branch?") && void actions.ask("discard", undefined, { branch: b.req })}>
              Discard worktree
            </Button>
          )}
        </div>
      )}
      {b.discarded && <div className="mt-1.5 text-[12px] text-mut">Worktree discarded</div>}
    </div>
  );
}

export function Inspector({ node: n, tree, scope, session, connected, readOnly, stale, status, actions, onSelect, onDelete, branchInputRef }: Props) {
  const isRoot = n.id === "root";
  const detail = useQuery({
    queryKey: ["map", scope, "node", n.id],
    queryFn: () => api.mapNode(n.id, scope),
    enabled: !isRoot && !readOnly,
    retry: false,
  });
  const d = detail.data;
  const [title, setTitle] = useState(n.label);
  const [note, setNote] = useState(n.note);
  const [question, setQuestion] = useState("");
  const [branchQ, setBranchQ] = useState("");
  const [proto, setProto] = useState(false);
  const [showDiff, setShowDiff] = useState(false);
  useEffect(() => setTitle(n.label), [n.id, n.label]);
  useEffect(() => setNote(n.note), [n.id, n.note]);
  useEffect(() => setShowDiff(false), [n.id]);

  const crumbs = pathTo(tree, n.id).slice(0, -1);
  const lock = n.flags.includes("frozen") ? "frozen" : n.flags.includes("ask-first") ? "ask-first" : null;
  const branches = session.branches.filter((b) => (b.nodeId || "root") === n.id).slice().reverse();
  const staleOf = (target: string) => stale.find((s) => s.target === target)?.state;
  const symbols = d?.symbols ?? [];
  const otherAnchors = n.anchors.filter((a) => a.kind !== "symbol" || !symbols.some((s) => s.handle === a.target));
  const impact = d?.impact;
  const changes = d?.changes;

  return (
    <div>
      {crumbs.length > 0 && (
        <nav aria-label="Path" className="mb-1 flex flex-wrap gap-1 text-[11.5px] text-dim">
          {crumbs.map((p, i) => (
            <span key={p.id} className="flex gap-1">
              {i > 0 && <span>/</span>}
              <button className="text-mut hover:text-tx hover:underline" onClick={() => onSelect(p.id)}>
                {p.label}
              </button>
            </span>
          ))}
        </nav>
      )}
      {isRoot ? (
        <h2 className="text-[19px] font-semibold tracking-[-0.02em]">{n.label}</h2>
      ) : (
        <input
          value={title}
          disabled={readOnly}
          onChange={(e) => setTitle(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
          onBlur={() => title.trim() && title.trim() !== n.label && void actions.act({ action: "update", node: n.id, label: title.trim() })}
          aria-label="Title"
          className="-ml-2 w-[calc(100%+8px)] rounded-md border border-transparent bg-transparent px-2 py-0.5 text-[19px] font-semibold tracking-[-0.02em] hover:border-line focus:border-acc focus:outline-none"
        />
      )}

      {!isRoot && (
        <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[11.5px]">
          {lock && (
            <span className="inline-flex items-center gap-1 rounded-[4px] bg-[color-mix(in_srgb,var(--m-decision)_14%,transparent)] px-1.5 py-px font-medium text-[var(--m-decision)]">
              <LockIcon ask={lock === "ask-first"} />
              {lock === "frozen" ? "Frozen" : "Ask first"}
            </span>
          )}
          {[...new Set(stale.map((s) => s.state))].map((s) => (
            <span key={s} className="rounded-[4px] bg-[color-mix(in_srgb,var(--warn)_14%,transparent)] px-1.5 py-px font-mono text-warn" title={s === "changed" ? "Anchored code changed since it was anchored" : "An anchor no longer exists"}>
              ~{s}
            </span>
          ))}
          {n.flags.includes("suggested") && <span className="rounded-[4px] bg-hov px-1.5 py-px text-mut">suggested</span>}
          {n.ownerAgent && <span className="rounded-[4px] bg-hov px-1.5 py-px font-mono text-mut">claimed by {n.ownerAgent}</span>}
        </div>
      )}

      {!isRoot && (
        <div role="radiogroup" aria-label="Kind" className="mt-2.5 inline-flex max-w-full flex-wrap gap-0.5 rounded-md bg-hov p-[3px]">
          {KINDS.map((k) => (
            <button
              key={k}
              role="radio"
              aria-checked={n.kind === k}
              disabled={readOnly}
              onClick={() => n.kind !== k && void actions.act({ action: "update", node: n.id, kind: k })}
              className={cn("inline-flex h-6 items-center gap-1.5 rounded-[4px] px-2 text-[12px] text-mut", n.kind === k && "bg-panel font-semibold text-tx shadow-sm")}
            >
              <KindIcon kind={k} color={k === "topic" ? branchColor(tree, n.id) : KIND[k].color!} filled={n.kind === k} />
              {KIND[k].name}
            </button>
          ))}
        </div>
      )}

      {!isRoot && (
        <textarea
          value={note}
          disabled={readOnly}
          onChange={(e) => setNote(e.target.value)}
          onBlur={() => note.trim() !== n.note && void actions.note(n.id, note.trim())}
          rows={2}
          placeholder="Add a note…"
          aria-label="Note"
          className="mt-2 min-h-[44px] w-full resize-y rounded-md border border-line bg-bg px-2.5 py-2 text-[13px] leading-[1.45] focus:border-acc focus:outline-none"
        />
      )}
      {isRoot && n.note && <p className="mt-1 text-[13px] text-mut">{n.note}</p>}

      {n.proposedNote && (
        <div className="mt-2 rounded-md border border-dashed border-[var(--m-decision)] px-3 py-2.5 text-[13px]">
          <b>Note may be outdated.</b> Its code changed. Suggested:
          <div className="my-1.5">{n.proposedNote}</div>
          <div className="flex gap-1.5">
            <Button onClick={() => void actions.useNote(n.id, n.proposedNote)}>Use it</Button>
            <Button variant="secondary" onClick={() => void actions.keepNote(n.id)}>Keep mine</Button>
          </div>
        </div>
      )}

      {n.flags.includes("suggested") && (
        <Section title="Suggested concept" sub="from the agent's last answer">
          <div className="flex gap-1.5">
            <Button onClick={() => void actions.keep(n.id)}>Keep</Button>
            <Button variant="secondary" onClick={() => void actions.dismiss(n.id)}>Dismiss</Button>
          </div>
        </Section>
      )}

      <TypedSection node={n} actions={actions} connected={connected} readOnly={readOnly} />

      {readOnly && <p className="mt-4 rounded-md bg-hov px-3 py-2 text-[12px] text-mut">Viewing a history snapshot: read-only. Press H or “Back to live” to edit.</p>}

      {!isRoot && !readOnly && (
        <Section title="Guard" sub={lock === "frozen" ? "agents may not edit its code" : lock === "ask-first" ? "agents ask before editing its code" : "agents edit freely"}>
          <div className="flex flex-wrap gap-1.5">
            {lock !== "frozen" && (
              <Button variant="secondary" disabled={readOnly} onClick={() => void actions.act({ action: "freeze", node: n.id })}>
                <LockIcon /> Freeze
              </Button>
            )}
            {lock !== "ask-first" && (
              <Button variant="secondary" disabled={readOnly} onClick={() => void actions.act({ action: "freeze", node: n.id, ask: true })}>
                <LockIcon ask /> Ask first
              </Button>
            )}
            {lock && (
              <Button variant="ghost" disabled={readOnly} onClick={() => void actions.act({ action: "unfreeze", node: n.id })}>
                Unfreeze
              </Button>
            )}
          </div>
        </Section>
      )}

      {!readOnly && (
        <>
          <Section title={connected ? "Ask on the side" : "Ask the agent"} sub={connected ? "Claude keeps working on the goal" : "queued for the next agent turn"}>
            <div className="flex flex-wrap gap-1.5">
              {(
                [
                  ["explain", "Explain", "E"],
                  ["diagram", "Diagram", "D"],
                  ["map", "Expand", "X"],
                  ["ideas", "Suggest ideas", "I"],
                  ["risks", "Find risks", "R"],
                ] as const
              ).map(([kind, label, key]) => (
                <Button key={kind} variant="secondary" title={key} onClick={() => void actions.ask(kind, n.id)}>
                  {label}
                </Button>
              ))}
            </div>
            <form
              className="mt-2 flex gap-1.5"
              onSubmit={(e) => {
                e.preventDefault();
                if (!question.trim()) return;
                void actions.ask("ask", n.id, { question: question.trim() });
                setQuestion("");
              }}
            >
              <Input value={question} onChange={(e) => setQuestion(e.target.value)} placeholder={`Ask a question about ${isRoot ? "this project" : n.label}`} aria-label="Question" />
              <Button type="submit">Ask</Button>
            </form>
            {!connected && <p className="mt-1.5 text-[11.5px] text-dim">{MOD_HINT}.</p>}
            {status && (
              <div className="mt-2 flex items-center gap-2 rounded-md bg-accbg px-3 py-2 text-[12px] text-acc">
                <Spinner />
                {status}
              </div>
            )}
          </Section>
    
          <Section title="Branches" sub="explore an option beside the goal">
            {connected ? (
              <form
                className="flex flex-wrap gap-1.5"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (!branchQ.trim()) return;
                  void actions.ask("branch", n.id, { question: branchQ.trim(), ...(proto ? { prototype: true } : {}) });
                  setBranchQ("");
                }}
              >
                <Input ref={branchInputRef} value={branchQ} onChange={(e) => setBranchQ(e.target.value)} placeholder={isRoot ? "What if we…" : `What if ${n.label}…`} aria-label="Question to explore in a branch" className="flex-1" />
                <Button type="submit" variant="secondary">Explore</Button>
                <label className="flex basis-full items-center gap-1.5 text-[12px] text-mut">
                  <input type="checkbox" checked={proto} onChange={(e) => setProto(e.target.checked)} /> Prototype: write code in a separate git worktree
                </label>
              </form>
            ) : (
              <p className="text-[12px] text-dim">{MOD_HINT}.</p>
            )}
            {branches.map((b) => (
              <BranchCard key={b.req} b={b} actions={actions} scope={scope} />
            ))}
          </Section>
        </>
      )}

      {!isRoot && !readOnly && (
        <Section title="Anchors" sub={detail.isLoading ? "loading…" : `${n.anchors.length} anchor${n.anchors.length === 1 ? "" : "s"}`}>
          {n.anchors.length === 0 ? (
            <Placeholder>Not anchored to code yet. Agents anchor topics with symbols or files (<code className="font-mono text-[11.5px]">sgx mindmap update {n.id} --symbol …</code>).</Placeholder>
          ) : (
            <ul className="grid gap-1.5">
              {symbols.map((s) => (
                <li key={s.handle} className="flex min-w-0 items-center gap-2">
                  <HandlePill handle={s.handle} />
                  <Link to="/symbol/$handle" params={{ handle: s.handle }} className="truncate font-mono text-[12px] font-medium hover:underline" title={s.signature}>
                    {s.qualname || s.handle}
                  </Link>
                  <FileLink path={s.path} line={s.line} className="ml-auto min-w-0 max-w-[50%]" />
                  {staleOf(s.handle) && <span className="font-mono text-[11px] text-warn">~{staleOf(s.handle)}</span>}
                </li>
              ))}
              {otherAnchors.map((a) => (
                <li key={`${a.kind}:${a.target}`} className="flex min-w-0 items-center gap-2">
                  <span className="w-[62px] flex-none text-[11px] text-dim">{a.kind}</span>
                  {a.kind === "symbol" ? (
                    <HandlePill handle={a.target} />
                  ) : a.kind === "file" || a.kind === "document" ? (
                    <FileLink path={a.target} className="min-w-0" />
                  ) : (
                    <Link to="/concepts" className="font-mono text-[12px] hover:underline">{a.target}</Link>
                  )}
                  {staleOf(a.target) && <span className="ml-auto font-mono text-[11px] text-warn">~{staleOf(a.target)}</span>}
                </li>
              ))}
            </ul>
          )}
          {detail.isError && <p className="mt-1.5 text-[12px] text-bad">{detail.error.message}</p>}
        </Section>
      )}

      {impact && !readOnly && (
        <Section title="Impact" sub={impact.summary}>
          <div className="grid grid-cols-3 gap-2 border-y border-line2 py-2 text-center">
            <div><div className="text-[10.5px] text-dim">Callers</div><div className="font-mono text-[13px]">{impact.callerCount}</div></div>
            <div><div className="text-[10.5px] text-dim">In files</div><div className="font-mono text-[13px]">{impact.callerFiles}</div></div>
            <div><div className="text-[10.5px] text-dim">Tests</div><div className="font-mono text-[13px]">{impact.tests.length}</div></div>
          </div>
          {impact.callers.some((c) => c.qualname) && (
            <ul className="mt-2 grid gap-1">
              {impact.callers.filter((c) => c.qualname).slice(0, 8).map((c) => (
                <li key={c.handle} className="flex min-w-0 items-center gap-2">
                  <Link to="/symbol/$handle" params={{ handle: c.handle }} className="truncate font-mono text-[12px] hover:underline">{c.qualname}</Link>
                  <span className="text-[11px] text-dim">{c.via}</span>
                  <FileLink path={c.path} line={c.line} className="ml-auto min-w-0 max-w-[55%]" />
                </li>
              ))}
            </ul>
          )}
          {impact.tests.length > 0 && (
            <div className="mt-2 flex flex-wrap gap-1.5">
              {impact.tests.slice(0, 8).map((t) => <FileLink key={t} path={t} className="rounded-md border border-line bg-bg px-2 py-0.5" />)}
            </div>
          )}
          {impact.documents.length > 0 && (
            <div className="mt-2 flex flex-wrap gap-1.5 text-[11.5px] text-mut">
              documents: {impact.documents.map((x) => <FileLink key={x.path} path={x.path} />)}
            </div>
          )}
        </Section>
      )}

      {changes && changes.stat.length > 0 && !readOnly && (
        <Section title="Changes" sub="since the last commit">
          <DiffStat stat={changes.stat} />
          <button className="mt-1 text-[12px] text-acc" onClick={() => setShowDiff(!showDiff)}>{showDiff ? "Hide diff" : "Show diff"}</button>
          {showDiff && <DiffView text={changes.diff} />}
        </Section>
      )}

      <Section title="Explanation">
        {n.doc ? <Markdown text={n.doc} /> : <Placeholder>No explanation yet. Press <Kbd>E</Kbd> to ask for one.</Placeholder>}
      </Section>
      <Section title="Diagram">
        {n.mermaid ? <MermaidBlock source={n.mermaid} /> : <Placeholder>No diagram yet. Press <Kbd>D</Kbd> to ask for one.</Placeholder>}
      </Section>

      {n.children.length > 0 && (
        <Section title="Inside" sub={n.children.length}>
          <div className="flex flex-wrap gap-1.5">
            {n.children.map((c) => (
              <Chip key={c.id} onClick={() => onSelect(c.id)}>
                <KindIcon kind={c.kind} color={colorOf(tree, c)} filled={c.status === SETTLED[c.kind]} size={10} />
                <span className="truncate">{c.label}</span>
              </Chip>
            ))}
          </div>
        </Section>
      )}

      {!isRoot && !readOnly && (
        <div className="mt-5">
          <Button variant="ghost" className="-ml-2 text-bad hover:text-bad" onClick={() => onDelete(n.id)}>
            Delete topic
          </Button>
        </div>
      )}
    </div>
  );
}
