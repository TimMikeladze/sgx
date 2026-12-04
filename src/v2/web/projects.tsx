/** The project menu in the top bar: the repositories sgx has opened here, and a field to open another (docs/v2/project-switcher.md). */
import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { api, PROJECT } from "./api.ts";
import { ago, cn, field } from "./ui.tsx";

/** A full reload, so nothing cached from the old project is shown under the new one. */
const switchTo = (id: string): void => location.assign(`/?p=${encodeURIComponent(id)}#/`);

const home = (root: string): string => root.replace(/^\/(Users|home)\/[^/]+/, "~");

export function ProjectSwitcher({ name }: { name: string }) {
  const [open, setOpen] = useState(false);
  const [path, setPath] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const list = useQuery({ queryKey: ["projects"], queryFn: api.projects, enabled: open });
  const current = PROJECT || list.data?.home || "";

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (box.current && !box.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => (window.removeEventListener("mousedown", onDown), window.removeEventListener("keydown", onKey));
  }, [open]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      switchTo(await api.addProject(path));
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  };

  return (
    <div ref={box} className="relative flex items-center">
      <button type="button" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((o) => !o)} title="Switch project" className="flex h-[30px] max-w-[220px] items-center gap-1.5 rounded-md px-2 text-[13px] font-medium text-tx hover:bg-raise">
        <span className="truncate">{name || "Project"}</span>
        <svg aria-hidden viewBox="0 0 16 16" className="size-[12px] flex-none text-dim" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
          <path d="m5 6.5 3-3 3 3M5 9.5l3 3 3-3" />
        </svg>
      </button>
      {open && (
        <div role="menu" aria-label="Projects" className="absolute left-0 top-[calc(100%+6px)] z-50 w-[360px] max-w-[calc(100vw-24px)] overflow-hidden rounded-lg border border-line bg-pane shadow-lg">
          <div className="px-3 pb-1 pt-2.5 text-[11px] font-medium uppercase tracking-wide text-dim">Projects</div>
          <div className="scroll-thin max-h-[320px] overflow-y-auto pb-1">
            {list.isLoading && <p className="px-3 py-2 text-[13px] text-dim">Loading…</p>}
            {list.error && <p className="px-3 py-2 text-[13px] text-bad">{(list.error as Error).message}</p>}
            {list.data?.projects.map((p) => {
              const on = p.id === current;
              return (
                <button key={p.id} type="button" role="menuitemradio" aria-checked={on} onClick={() => (on ? setOpen(false) : switchTo(p.id))} className={cn("flex w-full items-center gap-2.5 px-3 py-1.5 text-left hover:bg-raise", on && "bg-raise")}>
                  <span aria-hidden className="grid size-[22px] flex-none place-items-center rounded-[5px] border border-line font-mono text-[11px] uppercase text-mut">{p.name.slice(0, 2)}</span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[13px] text-tx">{p.name}</span>
                    <span className="block truncate font-mono text-[11px] text-dim" title={p.root}>{home(p.root)}</span>
                  </span>
                  <span className="flex-none text-[11px] text-dim">{on ? "current" : p.open ? "open" : ago(p.opened)}</span>
                </button>
              );
            })}
          </div>
          <form onSubmit={submit} className="border-t border-line p-2.5">
            <label className="mb-1 block text-[12px] text-mut" htmlFor="sgx-open-path">
              Open a repository by path
            </label>
            <div className="flex gap-1.5">
              <input id="sgx-open-path" value={path} onChange={(e) => setPath(e.target.value)} placeholder="~/workspace/repo" spellCheck={false} autoComplete="off" className={cn(field, "font-mono")} />
              <button type="submit" disabled={busy || !path.trim()} className="flex-none rounded-md bg-tx px-3 text-[13px] font-medium text-pane disabled:opacity-40">
                {busy ? "Opening…" : "Open"}
              </button>
            </div>
            {error && <p className="mt-1.5 text-[12px] text-bad">{error}</p>}
            <p className="mt-1.5 text-[11px] text-dim">A repository opened for the first time is indexed before it shows.</p>
          </form>
        </div>
      )}
    </div>
  );
}
