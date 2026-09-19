import { Link } from "@tanstack/react-router";
import type { FileDetail } from "@/lib/api";
import { cn } from "@/lib/utils";

/** File-outline strip: one block per top-level symbol, width = lines, the highlighted one in --acc. */
export function OutlineStrip({ symbols, current }: { symbols: FileDetail["symbols"]; current?: string }) {
  const top = symbols.filter((s) => s.depth === 0);
  if (top.length === 0) return null;
  return (
    <div className="flex h-[34px] gap-0.5 px-3.5 pt-3 box-content" role="list" aria-label="Symbols in this file, width by lines">
      {top.map((s) => (
        <Link
          key={s.handle}
          role="listitem"
          to="/symbol/$handle"
          params={{ handle: s.handle }}
          title={`${s.qualname} · lines ${s.startLine}–${s.endLine}`}
          style={{ flexGrow: Math.max(1, s.endLine - s.startLine + 1), flexBasis: 0 }}
          className={cn("h-[34px] min-w-[3px] rounded-[2px] bg-line hover:bg-dim", s.handle === current && "bg-acc hover:bg-acc")}
        />
      ))}
    </div>
  );
}
