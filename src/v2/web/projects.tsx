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
  const [picking, setPicking] = useState(false);
  const [typing, setTyping] = useState(false);
  const [hi, setHi] = useState(-1);
  const box = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const list = useQuery({ queryKey: ["projects"], queryFn: api.projects, enabled: open });
  const current = PROJECT || list.data?.home || "";
  const folders = useQuery({ queryKey: ["folders", path], queryFn: () => api.folders(path), enabled: open && typing && path.trim().length > 0, placeholderData: (p) => p });
  const suggestions = typing && path.trim() ? (folders.data?.entries ?? []) : [];

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (box.current && !box.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      // The first Escape closes the suggestions, the next the menu.
      if (typing && document.activeElement === input.current && input.current?.value) setTyping(false);
      else setOpen(false);
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => (window.removeEventListener("mousedown", onDown), window.removeEventListener("keydown", onKey));
  }, [open, typing]);

  const openPath = async (target: string) => {
    setBusy(true);
    setError("");
    try {
      switchTo(await api.addProject(target));
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const s = suggestions[hi];
    if (s) return choose(s);
    void openPath(path);
  };
  /** A repository opens; any other folder is entered, to keep looking inside it. */
  const choose = (f: { path: string; repo: boolean }) => {
    if (f.repo) return void openPath(f.path);
    setPath(`${home(f.path)}/`);
    setHi(-1);
    input.current?.focus();
  };
  const onInputKey = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (!suggestions.length) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const n = suggestions.length;
      setHi((h) => (e.key === "ArrowDown" ? (h + 1) % n : (h - 1 + n) % n));
    } else if (e.key === "Tab" && !e.shiftKey) {
      // Tab completes to the highlighted folder, or the only one left.
      const s = suggestions[hi] ?? (suggestions.length === 1 ? suggestions[0] : undefined);
      if (!s) return;
      e.preventDefault();
      setPath(`${home(s.path)}/`);
      setHi(-1);
    }
  };
  const browse = async () => {
    setPicking(true);
    setError("");
    try {
      const picked = await api.pickFolder();
      if (picked) await openPath(picked);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setPicking(false);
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
              <input
                ref={input}
                id="sgx-open-path"
                value={path}
                onChange={(e) => (setPath(e.target.value), setTyping(true), setHi(-1))}
                onFocus={() => setTyping(true)}
                onKeyDown={onInputKey}
                placeholder="~/workspace/repo"
                spellCheck={false}
                autoComplete="off"
                role="combobox"
                aria-expanded={suggestions.length > 0}
                aria-controls="sgx-folders"
                aria-activedescendant={hi >= 0 ? `sgx-folder-${hi}` : undefined}
                className={cn(field, "font-mono")}
              />
              <button type="submit" disabled={busy || !path.trim()} className="flex-none rounded-md bg-tx px-3 text-[13px] font-medium text-pane disabled:opacity-40">
                {busy ? "Opening…" : "Open"}
              </button>
            </div>
            {suggestions.length > 0 && (
              <div id="sgx-folders" role="listbox" aria-label="Folders" className="scroll-thin mt-1.5 max-h-[180px] overflow-y-auto rounded-md border border-line">
                {suggestions.map((f, i) => (
                  <button
                    key={f.path}
                    id={`sgx-folder-${i}`}
                    type="button"
                    role="option"
                    aria-selected={i === hi}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => choose(f)}
                    onMouseEnter={() => setHi(i)}
                    title={f.repo ? `Open ${f.path}` : `Look inside ${f.path}`}
                    className={cn("flex w-full items-center gap-2 px-2.5 py-1 text-left font-mono text-[12px] text-tx", i === hi && "bg-raise")}
                  >
                    <span className="min-w-0 flex-1 truncate">
                      {f.name}
                      {!f.repo && <span className="text-dim">/</span>}
                    </span>
                    {f.repo && <span className="flex-none rounded border border-line px-1 text-[10px] text-mut">git</span>}
                  </button>
                ))}
                {folders.data?.more && <p className="px-2.5 py-1 text-[11px] text-dim">First 100 folders; type more of the name to narrow.</p>}
              </div>
            )}
            {list.data?.picker && (
              <button type="button" onClick={() => void browse()} disabled={picking || busy} className="mt-1.5 w-full rounded-md border border-line px-3 py-1.5 text-[13px] text-tx hover:bg-raise disabled:opacity-50">
                {picking ? "Waiting for the folder dialog…" : "Choose a folder…"}
              </button>
            )}
            {error && <p className="mt-1.5 text-[12px] text-bad">{error}</p>}
            <p className="mt-1.5 text-[11px] text-dim">Type a path for suggestions; Tab completes. A repository opened for the first time is indexed before it shows.</p>
          </form>
        </div>
      )}
    </div>
  );
}
