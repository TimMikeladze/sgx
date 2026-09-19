import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { Search } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Empty, ErrorNote, HandlePill, PathText, Panel } from "@/components/bits";
import { Input } from "@/components/ui/input";
import { api, type FindHit } from "@/lib/api";
import { fmt } from "@/lib/format";
import { cn } from "@/lib/utils";

const KINDS = ["all", "function", "method", "class", "interface", "type", "const"] as const;

function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const id = setTimeout(() => setV(value), ms);
    return () => clearTimeout(id);
  }, [value, ms]);
  return v;
}

function Hit({ hit }: { hit: FindHit }) {
  return (
    <li className="border-b border-line2 last:border-b-0">
      <Link to="/symbol/$handle" params={{ handle: hit.handle }} className="grid grid-cols-[64px_minmax(0,1fr)_auto] items-baseline gap-x-3 px-3 py-[7px] hover:bg-hov max-[760px]:grid-cols-[64px_minmax(0,1fr)]">
        <span>
          <HandlePill handle={hit.handle} link={false} />
        </span>
        <span className="min-w-0">
          <span className="flex items-baseline gap-2">
            <span className="w-[52px] flex-none font-mono text-[11px] text-dim">{hit.kind}</span>
            <b className="truncate font-mono text-[12px] font-medium">{hit.qualname}</b>
            {hit.exported && <span className="font-mono text-[10.5px] text-dim">export</span>}
          </span>
          <span className="block truncate pl-[60px] font-mono text-[11.5px] text-mut" title={hit.signature}>
            {hit.signature}
          </span>
        </span>
        <span className="min-w-0 max-w-[320px] max-[760px]:col-start-2 max-[760px]:pl-[60px]">
          <PathText path={`${hit.path}:${hit.line}`} />
        </span>
      </Link>
    </li>
  );
}

export function SearchPage({ q }: { q: string }) {
  const navigate = useNavigate();
  const [text, setText] = useState(q);
  const [kind, setKind] = useState<(typeof KINDS)[number]>("all");
  const ref = useRef<HTMLInputElement>(null);
  const term = useDebounced(text.trim(), 80);
  /** The query this page last wrote to the URL: a different `q` came from elsewhere (jump box, back button). */
  const written = useRef(q);
  useEffect(() => {
    if (q !== written.current) {
      written.current = q;
      setText(q);
    }
  }, [q]);
  useEffect(() => ref.current?.focus(), []);
  useEffect(() => {
    if (term !== written.current.trim()) {
      written.current = term;
      void navigate({ to: "/search", search: { q: term }, replace: true });
    }
  }, [term, navigate]);
  const results = useQuery({
    queryKey: ["search", term, kind],
    queryFn: () => api.search(term, kind === "all" ? undefined : kind),
    enabled: term !== "",
    placeholderData: (prev) => prev,
  });
  const hits = term === "" ? [] : (results.data?.hits ?? []);
  return (
    <main className="mx-auto flex max-w-[1100px] flex-col gap-3.5 px-5 pb-8 pt-4 max-[760px]:p-3">
      <div className="flex items-center gap-2">
        <div className="relative flex-1">
          <Search size={13} strokeWidth={1.5} aria-hidden className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 text-dim" />
          <Input
            ref={ref}
            value={text}
            onChange={(e) => setText(e.target.value)}
            aria-label="Search symbols"
            placeholder="Search symbols by name, path or doc…"
            className="h-8 pl-7 font-mono text-[12px]"
          />
        </div>
      </div>
      <div className="flex flex-wrap gap-1.5 text-[11.5px]" role="group" aria-label="Filter by kind">
        {KINDS.map((k) => (
          <button key={k} aria-pressed={kind === k} onClick={() => setKind(k)} className={cn("rounded-[10px] border border-line px-2 py-px text-mut", kind === k && "border-transparent bg-accbg text-acc")}>
            {k}
          </button>
        ))}
      </div>
      <Panel title="Results" sub={term === "" ? "instant symbol search" : `${fmt(hits.length)} for “${term}”`} meta={<span className="font-mono">FTS5 trigram</span>}>
        {term === "" ? (
          <Empty>Type a symbol name, a path fragment or a word from a doc comment. Try “context”.</Empty>
        ) : results.isError ? (
          <ErrorNote error={results.error} />
        ) : results.isPending ? (
          <Empty>Searching…</Empty>
        ) : hits.length === 0 ? (
          <Empty>No symbols match “{term}”.</Empty>
        ) : (
          <ul>
            {hits.map((h) => (
              <Hit key={h.handle} hit={h} />
            ))}
          </ul>
        )}
      </Panel>
    </main>
  );
}
