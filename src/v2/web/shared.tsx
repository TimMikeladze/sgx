/** Rows and forms used by more than one section: a session row, a note row, deciding a question, and the note composer. */
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState, type FormEvent } from "react";
import { areaOf } from "../area-key.ts";
import { api, type NoteView, type SessionRow } from "./api.ts";
import { agentName, ago, Button, cn, field, href, LiveDot, Mono, NoteKind, NoteState, oneLine, plural } from "./ui.tsx";

const CODE = /\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|cs|php|rb|lua)$/;

/** Did a test pass after the session's last code edit: the question a reviewer asks first. Null when it edited no code. */
export function testedAfterEdits(s: SessionRow): boolean | null {
  const code = s.edited.filter((e) => CODE.test(e.path));
  if (!code.length) return null;
  const last = Math.max(...code.map((e) => e.ts));
  return s.commands.some((c) => c.kind === "test" && c.ok && c.ts >= last);
}

/** One agent session as a row: who, when, what it was asked, what it touched. */
export function SessionItem({ s, selected }: { s: SessionRow; selected?: boolean }) {
  const areas = [...new Set(s.edited.map((e) => areaOf(e.path)))];
  const tests = s.commands.filter((c) => c.kind === "test");
  const failed = tests.filter((c) => !c.ok).length;
  const tested = testedAfterEdits(s);
  return (
    <a href={href.session(s.id)} aria-current={selected ? "page" : undefined} title={oneLine(s.intent)} className={cn("block px-3 py-1.5 hover:bg-raise", selected && "bg-raise")}>
      <span className="flex items-center gap-2">
        <LiveDot live={s.state === "working"} />
        <span className="min-w-0 flex-1 truncate text-[13px] text-tx">{oneLine(s.intent) || "No prompt recorded"}</span>
        <span className={cn("flex-none text-[11.5px]", s.state === "working" ? "text-agent" : "text-dim")}>{s.state === "working" ? "working now" : ago(s.ended)}</span>
      </span>
      <span className="mt-px block truncate pl-[15px] text-[11.5px] text-mut">
        {agentName(s.agent)}
        {s.branch ? ` on ${s.branch}` : ""}. {s.edited.length ? `Edited ${plural(s.edited.length, "file")}${areas.length ? ` in ${areas.slice(0, 2).join(", ")}${areas.length > 2 ? ` and ${areas.length - 2} more` : ""}` : ""}` : "No file edits"}
        {tests.length ? `. Tests: ${tests.length - failed} passed${failed ? `, ${failed} failed` : ""}` : ""}
        {tested === false && s.state !== "working" && <span className="text-warn">. Untested after the last edit</span>}
      </span>
    </a>
  );
}

/** One note as a single row: its kind, its title, and only the state that needs attention. */
export function NoteItem({ n, selected, showArea, view }: { n: Pick<NoteView, "slug" | "kind" | "title" | "status" | "freshness" | "source"> & { area?: string }; selected?: boolean; showArea?: boolean; view?: "review" | "all" }) {
  return (
    <a href={href.note(n.slug, view)} aria-current={selected ? "page" : undefined} title={n.title} className={cn("flex h-[32px] scroll-mt-8 items-center gap-2 px-3 hover:bg-raise", selected && "bg-raise")}>
      <NoteKind kind={n.kind} className="w-[66px] justify-center" />
      <span className={cn("min-w-0 flex-1 truncate text-[13px]", n.status === "retired" ? "text-dim line-through" : "text-tx")}>{n.title}</span>
      {n.freshness !== "current" && <span role="img" aria-label={n.freshness === "changed" ? "code changed since" : "anchor gone"} title={n.freshness === "changed" ? "Code changed since it was written" : "Its anchor is gone"} className={cn("size-[6px] flex-none rounded-full", n.freshness === "changed" ? "bg-warn" : "bg-bad")} />}
      {n.status === "accepted" && <span className="flex-none text-[11.5px] text-dim">accepted</span>}
      {showArea && n.area && <Mono className="max-w-[96px] flex-none truncate text-[11.5px] text-dim">{n.area}</Mono>}
    </a>
  );
}

/** Answer a question where it is listed; the note becomes an accepted decision. */
export function DecideInline({ slug, className, onDone }: { slug: string; className?: string; onDone?: () => void }) {
  const qc = useQueryClient();
  const [choice, setChoice] = useState("");
  const decide = useMutation({ mutationFn: () => api.answer(slug, choice), onSuccess: () => (setChoice(""), void qc.invalidateQueries(), onDone?.()) });
  return (
    <form
      className={cn("flex flex-wrap gap-2", className)}
      onSubmit={(e: FormEvent) => {
        e.preventDefault();
        if (choice.trim()) decide.mutate();
      }}
    >
      <input value={choice} onChange={(e) => setChoice(e.target.value)} data-decide placeholder="Your decision, in one sentence" aria-label="Decision" className={cn(field, "h-[28px] min-w-[180px] flex-1 py-0 text-[12.5px]")} />
      <Button type="submit" tone="primary" disabled={!choice.trim() || decide.isPending}>
        Decide
      </Button>
      {decide.error && <p className="w-full text-[12px] text-bad">{decide.error.message}</p>}
    </form>
  );
}

type Draft = { kind: NoteView["kind"]; title: string; body: string; anchors: string[] };

export function NoteComposer({ initial, onDone, save: saver, label = "Save note" }: { initial: { kind: NoteView["kind"]; title: string; anchors: string; body: string }; onDone: (slug?: string) => void; save?: (d: Draft) => Promise<string>; label?: string }) {
  const qc = useQueryClient();
  const [kind, setKind] = useState(initial.kind);
  const [title, setTitle] = useState(initial.title);
  const [anchors, setAnchors] = useState(initial.anchors);
  const [body, setBody] = useState(initial.body);
  const save = useMutation({
    mutationFn: () => {
      const d = { kind, title, body, anchors: anchors.split(/[\s,]+/).filter(Boolean) };
      return saver ? saver(d) : api.createNote(d).then((r) => r.note.slug);
    },
    onSuccess: (slug) => {
      void qc.invalidateQueries();
      onDone(slug);
    },
  });
  return (
    <form
      className="flex flex-col gap-2 rounded-md border border-line bg-bg p-3"
      onSubmit={(e) => {
        e.preventDefault();
        if (title.trim()) save.mutate();
      }}
    >
      <select value={kind} onChange={(e) => setKind(e.target.value as NoteView["kind"])} aria-label="Kind" className={cn(field, "h-[30px] py-0")}>
        <option value="decision">Decision: what we chose and why</option>
        <option value="rule">Rule: must stay true</option>
        <option value="gotcha">Gotcha: surprising behaviour, a past failure</option>
        <option value="concept">Concept: what an area or idea means</option>
        <option value="question">Question: needs a person to decide</option>
      </select>
      <input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Title, as one sentence" aria-label="Title" className={cn(field, " text-[13px]")} />
      <input value={anchors} onChange={(e) => setAnchors(e.target.value)} placeholder="Anchors: src/x.ts#symbol, src/dir/" aria-label="Anchors" className={cn(field, "font-mono text-[12px]")} />
      <textarea value={body} onChange={(e) => setBody(e.target.value)} placeholder="Why, and what someone changing this code must know" aria-label="Body" rows={4} className={cn(field, " text-[13px]")} />
      {save.error && <p className="text-[12.5px] text-bad">{save.error.message}</p>}
      <div className="flex gap-2">
        <Button type="submit" tone="primary" disabled={!title.trim() || save.isPending}>
          {label}
        </Button>
        <Button onClick={() => onDone()}>Cancel</Button>
      </div>
    </form>
  );
}
