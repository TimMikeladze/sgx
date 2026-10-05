/** ⌘K on the map: jump to a topic, run a map command, or send the typed text to the agent. */
import { useEffect, useRef, useState } from "react";
import { cn } from "@/lib/utils";

export interface PaletteItem {
  label: string;
  hint?: string;
  /** Sends text to the agent (styled in the accent). */
  send?: boolean;
  run: () => void;
}

export function Palette({ open, onClose, items }: { open: boolean; onClose: () => void; items: (q: string) => PaletteItem[] }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [q, setQ] = useState("");
  const [i, setI] = useState(0);
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) {
      setQ("");
      setI(0);
      d.showModal();
    }
    if (!open && d.open) d.close();
  }, [open]);
  const list = open ? items(q) : [];
  const at = Math.min(i, Math.max(0, list.length - 1));
  const run = (n: number) => {
    const it = list[n];
    onClose();
    it?.run();
  };
  return (
    <dialog
      ref={ref}
      onClose={onClose}
      onClick={(e) => e.target === ref.current && onClose()}
      className="mx-auto mt-[12vh] w-[min(600px,94vw)] rounded-xl border border-line bg-panel p-0 text-tx shadow-xl backdrop:bg-black/40"
    >
      <input
        autoFocus
        value={q}
        onChange={(e) => {
          setQ(e.target.value);
          setI(0);
        }}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown") {
            e.preventDefault();
            setI((at + 1) % Math.max(1, list.length));
          } else if (e.key === "ArrowUp") {
            e.preventDefault();
            setI((at - 1 + list.length) % Math.max(1, list.length));
          } else if (e.key === "Enter") {
            e.preventDefault();
            run(at);
          }
        }}
        placeholder="Jump to a topic, run an action, or ask the agent…"
        aria-label="Command"
        className="w-full border-b border-line bg-transparent px-4 py-3.5 text-[15px] outline-none placeholder:text-dim"
      />
      <ul role="listbox" className="max-h-[50vh] overflow-auto p-1.5">
        {list.map((it, n) => (
          <li
            key={`${it.label}-${n}`}
            role="option"
            aria-selected={n === at}
            onMouseEnter={() => setI(n)}
            onClick={() => run(n)}
            className={cn(
              "flex cursor-pointer justify-between gap-3 rounded-md px-3 py-2 text-[13px]",
              it.send && "font-semibold text-acc",
              n === at && (it.send ? "bg-acc text-on-acc" : "bg-hov"),
            )}
          >
            <span className="truncate">{it.label}</span>
            {it.hint && <small className={cn("max-w-[55%] truncate text-[11.5px] font-normal text-dim", n === at && it.send && "text-on-acc/80")}>{it.hint}</small>}
          </li>
        ))}
        {!list.length && <li className="px-3 py-2 text-[12.5px] text-dim">No matches</li>}
      </ul>
    </dialog>
  );
}
