import { useQuery } from "@tanstack/react-query";
import { Fragment, memo, useEffect, useMemo, useRef, useState } from "react";
import { api, type Source, type SourceNote, type SourceSymbol } from "./api.ts";
import { tokenize, type Token } from "./highlight.ts";
import { cn, href, NoteKind, oneLine, plainText, plural } from "./ui.tsx";

const MAX_LINES = 6000;

function lineTokens(text: string, lang: string): Token[][] {
  const lines = tokenize(text, lang);
  // A file that ends in a newline has no line after it.
  if (lines.length > 1 && lines[lines.length - 1]!.length === 0) lines.pop();
  return lines;
}

/** One line's tokens, with identifiers the index resolved turned into links. */
const Line = memo(function Line({ tokens, links, importTo, def }: { tokens: Token[]; links?: Map<string, string>; importTo?: string; def?: { name: string; to: string } }) {
  let defDone = false;
  return (
    <>
      {tokens.map((t, i) => {
        if (t.t === "id") {
          if (def && !defDone && t.s === def.name) {
            defDone = true;
            return (
              <a key={i} href={def.to} className="ref font-semibold text-tx">
                {t.s}
              </a>
            );
          }
          const to = links?.get(t.s);
          if (to)
            return (
              <a key={i} href={href.to(to)} className="ref">
                {t.s}
              </a>
            );
          return <Fragment key={i}>{t.s}</Fragment>;
        }
        if (t.t === "str" && importTo && t.s.length > 2)
          return (
            <a key={i} href={href.file(importTo)} className="ref t-str" title={importTo}>
              {t.s}
            </a>
          );
        if (t.t === "txt") return <Fragment key={i}>{t.s}</Fragment>;
        return (
          <span key={i} className={`t-${t.t}`}>
            {t.s}
          </span>
        );
      })}
    </>
  );
});

/** A note drawn above the code it is anchored to. */
function InlineNote({ n }: { n: SourceNote }) {
  const first = plainText(oneLine(n.body.split(/\n\s*\n/)[0] ?? ""));
  // A note about a whole directory applies to every file in it; one line is enough here.
  if (!n.line && n.on.endsWith("/"))
    return (
      <div className="wide py-1 pl-[54px] pr-4 font-sans">
        <a href={href.note(n.slug)} className="flex max-w-[78ch] items-baseline gap-2 rounded-md border border-[color-mix(in_srgb,var(--note)_30%,var(--line))] px-3 py-1 hover:bg-[color-mix(in_srgb,var(--note)_9%,var(--pane))]">
          <NoteKind kind={n.kind} />
          <span className="truncate font-serif text-[13.5px] text-tx">{n.title}</span>
          <span className="ml-auto flex-none text-[12px] text-mut max-[560px]:hidden">about everything in {n.on}</span>
        </a>
      </div>
    );
  return (
    <div className="wide py-1 pl-[54px] pr-4 font-sans">
      <a href={href.note(n.slug)} className="block max-w-[78ch] rounded-md border border-[color-mix(in_srgb,var(--note)_38%,var(--line))] bg-[color-mix(in_srgb,var(--note)_9%,var(--pane))] px-3 py-2 hover:bg-[color-mix(in_srgb,var(--note)_15%,var(--pane))]">
        <span className="flex flex-wrap items-baseline gap-x-2">
          <NoteKind kind={n.kind} />
          {n.status === "proposed" && <span className="text-[12px] text-mut">proposed</span>}
          {n.freshness !== "current" && <span className="text-[12px] text-warn">{n.freshness === "changed" ? "code changed since it was written" : "anchor gone"}</span>}
        </span>
        <span className="mt-0.5 block font-serif text-[14.5px] leading-[1.4] text-tx">{n.title}</span>
        {first && <span className="mt-0.5 line-clamp-2 font-serif text-[13px] leading-[1.45] text-mut">{first}</span>}
      </a>
    </div>
  );
}

/**
 * A file's source (docs/v2/ui.md, "Reading code"): notes above the code they are anchored to, the
 * caller count at the end of a definition line, and links from identifiers to their definitions.
 */
export function CodeView({ source, selected, line }: { source: Source; selected?: string | null; line?: number }) {
  const box = useRef<HTMLDivElement>(null);
  const [all, setAll] = useState(false);
  const tokens = useMemo(() => lineTokens(source.text, source.lang), [source.text, source.lang]);
  const linkAt = useMemo(() => {
    const m = new Map<number, Map<string, string>>();
    for (const l of source.links) {
      if (!m.has(l.line)) m.set(l.line, new Map());
      m.get(l.line)!.set(l.name, l.to);
    }
    return m;
  }, [source.links]);
  const importAt = useMemo(() => new Map(source.imports.map((i) => [i.line, i.to])), [source.imports]);
  const defAt = useMemo(() => {
    const m = new Map<number, SourceSymbol>();
    // The outermost symbol that starts on a line owns it.
    for (const s of source.symbols) if (!m.has(s.line)) m.set(s.line, s);
    return m;
  }, [source.symbols]);
  const notesAt = useMemo(() => {
    const m = new Map<number, SourceNote[]>();
    const comment = (i: number): boolean => !!tokens[i]?.length && tokens[i]!.every((t) => t.t === "com" || (t.t === "txt" && !t.s.trim())) && tokens[i]!.some((t) => t.t === "com");
    for (const n of source.notes) {
      // Above the symbol's doc comment, not between the comment and the code it describes.
      let at = Math.max(1, n.line);
      while (n.line && at > 1 && comment(at - 2)) at--;
      m.set(at, [...(m.get(at) ?? []), n]);
    }
    return m;
  }, [source.notes, tokens]);
  const sel = selected ? source.symbols.find((s) => s.qualname === selected) : undefined;
  const target = line ?? sel?.line;

  useEffect(() => {
    const el = box.current;
    if (!el) return;
    if (!target) {
      el.closest("[data-scroll]")?.scrollTo({ top: 0 });
      return;
    }
    el.querySelector(`[data-l="${target}"]`)?.scrollIntoView({ block: "start" });
  }, [target, source.path]);

  const count = all ? tokens.length : Math.min(tokens.length, MAX_LINES);
  const rows = [];
  for (let i = 0; i < count; i++) {
    const n = i + 1;
    const def = defAt.get(n);
    const notes = notesAt.get(n);
    if (notes) for (const note of notes) rows.push(<InlineNote key={`n${note.slug}`} n={note} />);
    const inSel = sel && n >= sel.line && n <= sel.end;
    rows.push(
      <div key={n} data-l={n} className={cn("row scroll-mt-16", inSel && "sel", line === n && "hit", def && "def")}>
        <span className="gut">{n}</span>
        <span className="src">
          <Line tokens={tokens[i]!} links={linkAt.get(n)} importTo={importAt.get(n)} def={def ? { name: def.name, to: href.symbol(source.path, def.qualname) } : undefined} />
          {def && (def.callers > 0 || def.tests > 0) && (
            <a href={href.symbol(source.path, def.qualname)} className="ml-6 font-sans text-[11px] text-dim hover:text-code">
              {[def.callers ? plural(def.callers, "caller") : "", def.tests ? plural(def.tests, "test") : ""].filter(Boolean).join(", ")}
            </a>
          )}
        </span>
      </div>,
    );
  }

  return (
    <div ref={box} className="code pb-10 pt-2">
      {rows}
      {count < tokens.length && (
        <div className="wide py-3 pl-[54px] font-sans">
          <button type="button" className="text-[12.5px] text-mut underline underline-offset-2 hover:text-tx" onClick={() => setAll(true)}>
            Show all {tokens.length.toLocaleString()} lines
          </button>
        </div>
      )}
      {source.truncated && <p className="wide py-3 pl-[54px] font-sans text-[12.5px] text-mut">The file is larger than 600 KB; this is its beginning.</p>}
    </div>
  );
}

/** A few lines of a file, for a note that points at them. */
export function Excerpt({ path, qualname, lines = 14 }: { path: string; qualname?: string; lines?: number }) {
  const q = useQuery({ queryKey: ["source", path], queryFn: () => api.source(path) });
  const tokens = useMemo(() => (q.data ? lineTokens(q.data.text, q.data.lang) : []), [q.data]);
  if (q.isPending) return <p className="text-[12.5px] text-mut">Reading {path}…</p>;
  if (q.error) return <p className="text-[12.5px] text-mut">{path} is not in the index, so there is no source to show.</p>;
  const sym = qualname ? q.data.symbols.find((s) => s.qualname === qualname) : undefined;
  const from = sym?.line ?? 1;
  const to = Math.min(tokens.length, sym ? Math.min(sym.end, from + lines - 1) : lines);
  const more = (sym ? sym.end : tokens.length) - to;
  return (
    <div className="overflow-hidden rounded-md border border-line bg-pane">
      <div className="scroll-thin code overflow-x-auto py-1.5">
        {tokens.slice(from - 1, to).map((t, i) => (
          <div key={i} className="row">
            <span className="gut">{from + i}</span>
            <span className="src">
              <Line tokens={t} />
            </span>
          </div>
        ))}
      </div>
      <a href={sym ? href.symbol(path, sym.qualname) : href.file(path)} className="block border-t border-line2 px-3 py-1.5 text-[12px] text-mut hover:bg-raise hover:text-tx">
        {more > 0 ? `${plural(more, "more line")}. ` : ""}Open {sym ? sym.qualname : path} in Explore
      </a>
    </div>
  );
}
