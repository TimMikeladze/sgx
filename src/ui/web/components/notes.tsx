import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { ago } from "@/lib/format";
import { api, type NoteRecord } from "@/lib/api";
import { cn } from "@/lib/utils";

/** Fresh or stale tag: 1px outline pill in --ok or --warn. */
export function NoteTag({ stale, orphaned }: { stale: boolean; orphaned: boolean }) {
  const label = orphaned ? "orphaned" : stale ? "stale" : "fresh";
  return (
    <span className={cn("rounded-[10px] border px-1.5 font-mono text-[10.5px] font-medium", stale || orphaned ? "border-warn text-warn" : "border-ok text-ok")}>{label}</span>
  );
}

/**
 * Anchored notes. The note text is a React text child, so markup in it is escaped and never parsed as HTML.
 * Purely presentational (no router or query hooks) so it renders on its own.
 */
export function NoteList({ notes, now = Date.now(), onRemove }: { notes: NoteRecord[]; now?: number; onRemove?: (id: number) => void }) {
  if (notes.length === 0) return <div className="px-3 py-4 text-[12px] text-mut">No notes anchored here.</div>;
  return (
    <ul>
      {notes.map((n) => (
        <li key={n.id} data-stale={n.stale} className="border-b border-line2 px-3 py-2.5 last:border-b-0">
          <div className="flex items-center gap-2 text-[11px] text-mut">
            <NoteTag stale={n.stale} orphaned={n.orphaned} />
            <span className="truncate font-mono">
              {n.author} · {ago(n.createdTs, now)}
              {n.stale && !n.orphaned ? " · body changed since" : ""}
            </span>
            {onRemove && (
              <button className="ml-auto text-[11px] text-dim hover:text-tx" aria-label={`Remove note ${n.id}`} onClick={() => onRemove(n.id)}>
                dismiss
              </button>
            )}
          </div>
          <p className="mt-1 whitespace-pre-wrap break-words text-[12.5px]">{n.text}</p>
          {n.path && <span className="mt-0.5 block truncate font-mono text-[11px] text-dim">{n.qualname ? `${n.qualname} · ` : ""}{n.path}{n.line ? `:${n.line}` : ""}</span>}
        </li>
      ))}
    </ul>
  );
}

/** Notes of one symbol with add and dismiss, refetching the symbol page's queries on change. */
export function EditableNotes({ handle, notes }: { handle: string; notes: NoteRecord[] }) {
  const queryClient = useQueryClient();
  const [text, setText] = useState("");
  const refresh = () => queryClient.invalidateQueries({ queryKey: ["symbol", handle] });
  const add = useMutation({
    mutationFn: (t: string) => api.addNote(handle, t),
    onSuccess: () => {
      setText("");
      return refresh();
    },
  });
  const remove = useMutation({ mutationFn: (id: number) => api.removeNote(id), onSuccess: refresh });
  return (
    <>
      <NoteList notes={notes} onRemove={(id) => remove.mutate(id)} />
      <form
        className="flex items-center gap-2 border-t border-line px-3 py-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (text.trim()) add.mutate(text.trim());
        }}
      >
        <input
          value={text}
          onChange={(e) => setText(e.target.value)}
          aria-label="New note"
          placeholder="Add a note to this symbol…"
          className="h-7 min-w-0 flex-1 rounded-md border border-line bg-panel px-2 text-[12px] text-tx outline-none placeholder:text-dim"
        />
        <Button type="submit" disabled={add.isPending || text.trim() === ""}>
          Add
        </Button>
      </form>
      {(add.isError || remove.isError) && <div role="alert" className="px-3 pb-2 text-[11.5px] text-bad">{((add.error ?? remove.error) as Error).message}</div>}
    </>
  );
}
