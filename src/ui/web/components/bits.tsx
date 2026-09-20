import { Link } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { Badge } from "@/components/ui/badge";
import { splitPath } from "@/lib/format";
import { cn } from "@/lib/utils";

export type Tone = "ok" | "warn" | "bad" | "info" | "acc" | "dim";

const TONE: Record<Tone, string> = { ok: "bg-ok", warn: "bg-warn", bad: "bg-bad", info: "bg-info", acc: "bg-acc", dim: "bg-dim" };

/** 7px status dot; `live` adds the 3px ring. */
export function Dot({ tone = "dim", live = false, className }: { tone?: Tone; live?: boolean; className?: string }) {
  return <span aria-hidden className={cn("inline-block size-[7px] flex-none rounded-full", TONE[tone], live && "live-ring", className)} />;
}

/** Panel: --panel, 1px --line, radius 8, no shadow. Header: bold title, muted subtitle, right meta. */
export function Panel({ title, sub, meta, children, className }: { title: string; sub?: ReactNode; meta?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={cn("overflow-hidden rounded-lg border border-line bg-panel", className)}>
      <div className="flex min-h-[34px] flex-wrap items-center gap-2 py-1 border-b border-line px-3 text-[12px] font-semibold">
        <h2 className="text-[12px] font-semibold">{title}</h2>
        {sub && <span className="truncate text-[11.5px] font-normal text-mut">{sub}</span>}
        {meta && <span className="ml-auto flex min-w-0 items-center gap-2.5 max-[760px]:whitespace-normal text-[11.5px] font-normal text-mut">{meta}</span>}
      </div>
      {children}
    </section>
  );
}

/** Mono value inside muted text. */
export const Val = ({ children }: { children: ReactNode }) => <span className="font-mono text-[12px] font-medium tabular-nums text-tx">{children}</span>;

/** Path in mono: directory muted, file name 500 tx, truncated with an ellipsis. */
export function PathText({ path, className }: { path: string; className?: string }) {
  const { dir, file } = splitPath(path);
  return (
    <span className={cn("block truncate font-mono text-[12px] text-mut", className)} title={path}>
      {dir}
      <b className="font-medium text-tx">{file}</b>
    </span>
  );
}

export function FileLink({ path, line, className }: { path: string; line?: number | null; className?: string }) {
  return (
    <Link to="/file/$" params={{ _splat: path }} className={cn("hover:underline", className)}>
      <PathText path={line ? `${path}:${line}` : path} />
    </Link>
  );
}

export function HandlePill({ handle, link = true }: { handle: string; link?: boolean }) {
  // Handles are shown exactly as stored (`@k3f9x`, spec §3) so they copy between the UI, the CLI and the agent.
  const pill = <Badge variant="handle">{handle}</Badge>;
  return link ? (
    <Link to="/symbol/$handle" params={{ handle }} className="inline-flex">
      {pill}
    </Link>
  ) : (
    pill
  );
}

/** 64×18 sparkline: 1.3px --acc stroke. Draws nothing below two points. */
export function Sparkline({ values, label, className }: { values: number[]; label: string; className?: string }) {
  if (values.length < 2) return null;
  const w = 64;
  const h = 18;
  const pad = 2;
  const lo = Math.min(...values);
  const hi = Math.max(...values);
  const y = (v: number) => (hi === lo ? h / 2 : h - pad - ((v - lo) / (hi - lo)) * (h - 2 * pad));
  const pts = values.map((v, i) => `${((i / (values.length - 1)) * (w - 2 * pad) + pad).toFixed(1)},${y(v).toFixed(1)}`).join(" ");
  return (
    <svg role="img" aria-label={label} viewBox={`0 0 ${w} ${h}`} width={w} height={h} className={cn("flex-none", className)}>
      <polyline points={pts} fill="none" strokeWidth="1.3" strokeLinejoin="round" strokeLinecap="round" className="stroke-acc" />
    </svg>
  );
}

/** Inline meter: 6px track (--line2) with an accent fill at .75 opacity; --warn for low confidence. */
export function Meter({ value, warn = false }: { value: number; warn?: boolean }) {
  return (
    <span className="block h-1.5 w-full rounded-[1px] bg-line2">
      <i className={cn("block h-full rounded-[1px] opacity-75", warn ? "bg-warn" : "bg-acc")} style={{ width: `${Math.max(0, Math.min(100, value))}%` }} />
    </span>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <div className="px-3 py-8 text-center text-[12px] text-mut">{children}</div>;
}

export function ErrorNote({ error }: { error: unknown }) {
  return (
    <div role="alert" className="px-3 py-6 text-center text-[12px] text-bad">
      {error instanceof Error ? error.message : "request failed"}
    </div>
  );
}

/** Table styles from the design: 11px dim headers, --line2 row dividers, hover --hov. */
export const tableClasses = {
  table: "w-full border-collapse",
  th: "whitespace-nowrap border-b border-line px-3 py-[5px] text-left text-[11px] font-medium text-dim",
  td: "whitespace-nowrap border-b border-line2 px-3 py-[5px] group-last/row:border-b-0",
  num: "text-right font-mono text-[12px] tabular-nums",
};
