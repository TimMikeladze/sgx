/** The Needs you tab: every choice the agent left to the human, answerable in place. */
import type { ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Kbd } from "@/components/ui/kbd";
import { cn } from "@/lib/utils";
import type { MapActions } from "./actions";
import { KIND, pathTo, type Needs, type TreeIndex } from "./model";
import { KindIcon, LockIcon } from "./ui";

function Card({ title, sub, note, onOpen, children, tone }: { title: ReactNode; sub?: string; note?: ReactNode; onOpen?: () => void; children?: ReactNode; tone?: "ask" }) {
  return (
    <div className={cn("mb-2.5 rounded-lg border border-line bg-bg px-3.5 py-3", tone === "ask" && "border-[var(--m-decision)] bg-[color-mix(in_srgb,var(--m-decision)_8%,var(--bg))]")}>
      <header className="mb-1 flex items-center justify-between gap-2">
        {onOpen ? (
          <button className="text-left text-[13.5px] font-semibold hover:underline" onClick={onOpen}>
            {title}
          </button>
        ) : (
          <h4 className="text-[13.5px] font-semibold">{title}</h4>
        )}
        {sub && <small className="truncate text-[11.5px] text-dim">{sub}</small>}
      </header>
      {note && <p className="mb-2.5 mt-0.5 text-[12.5px] text-mut">{note}</p>}
      {children && <div className="flex flex-wrap gap-1.5">{children}</div>}
    </div>
  );
}

function Group({ icon, title, children, right }: { icon: ReactNode; title: string; children: ReactNode; right?: ReactNode }) {
  return (
    <section className="mb-1">
      <h3 className="mb-2.5 mt-5 flex items-center gap-2 text-[12.5px] font-semibold first:mt-0">
        {icon}
        {title}
        {right && <span className="ml-auto flex gap-1">{right}</span>}
      </h3>
      {children}
    </section>
  );
}

export function NeedsYou({ needs, tree, actions, readOnly, onSelect }: { needs: Needs; tree: TreeIndex; actions: MapActions; readOnly: boolean; onSelect: (id: string) => void }) {
  const where = (id: string) => pathTo(tree, id).slice(1, -1).map((p) => p.label).join(" / ");
  const { decisions, ideas, risks, notes, suggested, asks, branches, question } = needs;
  const empty = !question && !decisions.length && !ideas.length && !risks.length && !notes.length && !suggested.length && !asks.length && !branches.length;
  if (empty)
    return (
      <div className="rounded-md border border-dashed border-line p-5 text-[12.5px] leading-relaxed text-mut">
        Nothing is waiting on you.
        <br />
        <br />
        When a choice is yours, the agent adds it to the map as a decision and it shows up here. Ideas it suggests but does not act on land here too, as do approvals for ask-first topics. To get some now, select a topic and press <Kbd>I</Kbd> for ideas or <Kbd>R</Kbd> for risks.
      </div>
    );

  return (
    <div>
      {question && (
        <Card tone="ask" title={question.text} note="Answer it in the terminal; Claude is paused until you do.">
          <span className="text-[12px] font-semibold text-[var(--m-decision)]">Claude is asking in the terminal</span>
        </Card>
      )}
      {asks.length > 0 && (
        <Group icon={<span className="text-[var(--m-decision)]"><LockIcon ask /></span>} title="Approvals">
          {asks.map((a) => (
            <Card key={a.id} tone="ask" title={a.text} onOpen={a.node ? () => onSelect(a.node) : undefined} note="An agent wants to edit code under an ask-first topic.">
              <Button disabled={readOnly || !a.node} onClick={() => void actions.act({ action: "approve", node: a.node })}>
                Approve for an hour
              </Button>
              {a.node && (
                <Button variant="secondary" onClick={() => onSelect(a.node)}>
                  Open topic
                </Button>
              )}
            </Card>
          ))}
        </Group>
      )}
      {decisions.length > 0 && (
        <Group icon={<KindIcon kind="decision" color={KIND.decision.color!} />} title="Decisions for you">
          {decisions.map((n) => (
            <Card key={n.id} title={n.label} sub={where(n.id)} note={n.note || undefined} onOpen={() => onSelect(n.id)}>
              {n.options.length ? (
                n.options.map((o) => (
                  <Button key={o.label} variant="secondary" title={o.note} disabled={readOnly} onClick={() => void actions.ask("decide", n.id, { choice: o.label })}>
                    {o.label}
                  </Button>
                ))
              ) : (
                <span className="text-[12px] text-mut">No options listed. Open it to add some.</span>
              )}
            </Card>
          ))}
        </Group>
      )}
      {ideas.length > 0 && (
        <Group icon={<KindIcon kind="idea" color={KIND.idea.color!} />} title="Ideas from the agent">
          {ideas.map((n) => (
            <Card key={n.id} title={n.label} note={n.note || undefined} onOpen={() => onSelect(n.id)}>
              <Button disabled={readOnly} onClick={() => void actions.ask("accept", n.id, { mode: "main" })}>Accept and build it</Button>
              <Button variant="secondary" onClick={() => void actions.dismiss(n.id)}>Dismiss</Button>
            </Card>
          ))}
        </Group>
      )}
      {risks.length > 0 && (
        <Group icon={<KindIcon kind="risk" color={KIND.risk.color!} />} title="Open risks">
          {risks.map((n) => (
            <Card key={n.id} title={n.label} note={n.note || undefined} onOpen={() => onSelect(n.id)}>
              <Button variant="secondary" onClick={() => void actions.ask("prompt", n.id, { question: "Fix this risk, then mark it resolved on the map.", mode: "main" })}>
                Ask the agent to fix it
              </Button>
              <Button variant="ghost" onClick={() => void actions.act({ action: "update", node: n.id, status: "resolved" })}>Mark resolved</Button>
            </Card>
          ))}
        </Group>
      )}
      {notes.length > 0 && (
        <Group icon={<KindIcon kind="task" color="var(--m-decision)" />} title="Notes to review">
          {notes.map((n) => (
            <Card
              key={n.id}
              title={n.label}
              onOpen={() => onSelect(n.id)}
              note={
                <>
                  {n.note && <s>{n.note}</s>}
                  {n.note && <br />}
                  {n.proposedNote}
                </>
              }
            >
              <Button onClick={() => void actions.useNote(n.id, n.proposedNote)}>Use new note</Button>
              <Button variant="secondary" onClick={() => void actions.keepNote(n.id)}>Keep mine</Button>
            </Card>
          ))}
        </Group>
      )}
      {suggested.length > 0 && (
        <Group
          icon={<KindIcon kind="topic" color="var(--mut)" />}
          title="Suggested concepts"
          right={
            suggested.length > 1 && (
              <>
                <Button variant="ghost" onClick={() => void Promise.all(suggested.map((n) => actions.keep(n.id)))}>Keep all</Button>
                <Button variant="ghost" onClick={() => void Promise.all(suggested.map((n) => actions.dismiss(n.id)))}>Dismiss all</Button>
              </>
            )
          }
        >
          {suggested.map((n) => (
            <Card key={n.id} title={n.label} sub={where(n.id)} note={n.note || undefined} onOpen={() => onSelect(n.id)}>
              <Button onClick={() => void actions.keep(n.id)}>Keep</Button>
              <Button variant="secondary" onClick={() => void actions.dismiss(n.id)}>Dismiss</Button>
            </Card>
          ))}
        </Group>
      )}
      {branches.length > 0 && (
        <Group icon={<KindIcon kind="task" color="var(--acc)" />} title="Branches to review">
          {branches.slice(-6).reverse().map((b) => (
            <Card key={b.req} title={b.question} onOpen={() => onSelect(b.nodeId || "root")} note={`${(b.answer ?? "").replace(/[#*_`>]/g, "").slice(0, 220)}…`}>
              <Button onClick={() => void actions.ask("adopt", undefined, { branch: b.req })}>Adopt: hand to Claude</Button>
              <Button variant="secondary" onClick={() => onSelect(b.nodeId || "root")}>Read it</Button>
            </Card>
          ))}
        </Group>
      )}
    </div>
  );
}
