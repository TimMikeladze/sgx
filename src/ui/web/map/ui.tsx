/** Small pieces the map screen's panels share: kind icons, sections, write-ups, diagrams and diffs. */
import { Check, Copy } from "lucide-react";
import { useState, type ReactNode } from "react";
import { cn } from "@/lib/utils";
import { renderMarkdown } from "./markdown";
import type { NodeKind, PlanItem } from "./model";

export const ICON_PATH: Record<Exclude<NodeKind, "topic">, string> = {
  decision: "M0,-5 L5,0 L0,5 L-5,0Z",
  idea: "M0,-5.5 L1.5,-1.5 L5.5,0 L1.5,1.5 L0,5.5 L-1.5,1.5 L-5.5,0 L-1.5,-1.5Z",
  risk: "M0,-5 L5.2,4.2 L-5.2,4.2Z",
  task: "M-4,-4 h8 v8 h-8Z",
};

export function KindIcon({ kind, color, filled = false, size = 12 }: { kind: NodeKind; color: string; filled?: boolean; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="-6 -6 12 12" aria-hidden className="flex-none">
      {kind === "topic" ? (
        <circle r="3.5" style={{ fill: color }} />
      ) : (
        <path d={ICON_PATH[kind]} strokeWidth="1.4" strokeLinejoin="round" style={{ fill: filled ? color : "none", stroke: color }} />
      )}
    </svg>
  );
}

export function StepIcon({ status }: { status: PlanItem["status"] }) {
  if (status === "completed")
    return (
      <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden className="mt-0.5 flex-none">
        <circle cx="7" cy="7" r="6" style={{ fill: "var(--m-done)" }} />
        <path d="M4.2 7.2 6.2 9 9.8 5" fill="none" strokeWidth="1.6" style={{ stroke: "var(--panel)" }} />
      </svg>
    );
  if (status === "in_progress")
    return (
      <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden className="mt-0.5 flex-none">
        <circle cx="7" cy="7" r="5.5" fill="none" strokeWidth="1.5" style={{ stroke: "var(--acc)" }} />
        <path d="M7 1.5a5.5 5.5 0 0 1 0 11z" style={{ fill: "var(--acc)" }} />
      </svg>
    );
  return (
    <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden className="mt-0.5 flex-none">
      <circle cx="7" cy="7" r="5.5" fill="none" strokeWidth="1.5" style={{ stroke: "var(--line)" }} />
    </svg>
  );
}

export const Spinner = ({ className }: { className?: string }) => (
  <span aria-hidden className={cn("map-spin inline-block size-3 flex-none rounded-full border-2 border-current border-r-transparent", className)} />
);

export function Section({ title, sub, children, className }: { title: string; sub?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={cn("mt-5", className)}>
      <h3 className="mb-2 flex flex-wrap items-baseline justify-between gap-x-2.5 text-[12px] font-semibold">
        {title}
        {sub && <small className="text-[11.5px] font-normal text-dim">{sub}</small>}
      </h3>
      {children}
    </section>
  );
}

export const Placeholder = ({ children }: { children: ReactNode }) => (
  <div className="rounded-md border border-dashed border-line px-3 py-2.5 text-[12px] text-mut">{children}</div>
);

/** A write-up from the agent, rendered from markdown with raw HTML escaped. */
export function Markdown({ text, clamp = false, className }: { text: string; clamp?: boolean; className?: string }) {
  return <div className={cn("map-md", clamp && "map-clamp", className)} dangerouslySetInnerHTML={{ __html: renderMarkdown(text) }} />;
}

/** Long markdown with Show all / Show less. */
export function LongMarkdown({ text, limit = 500 }: { text: string; limit?: number }) {
  const [open, setOpen] = useState(false);
  const long = text.length > limit;
  return (
    <>
      <Markdown text={text} clamp={long && !open} />
      {long && (
        <button className="mt-1 text-[12px] text-acc" onClick={() => setOpen(!open)}>
          {open ? "Show less" : "Show all"}
        </button>
      )}
    </>
  );
}

/** Mermaid source with a copy button; the page does not load a renderer. */
export function MermaidBlock({ source }: { source: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="relative rounded-md border border-line bg-bg">
      <button
        className="absolute right-1.5 top-1.5 inline-flex items-center gap-1 rounded-[4px] border border-line bg-panel px-1.5 py-0.5 text-[11px] text-mut hover:text-tx"
        onClick={() => {
          void navigator.clipboard?.writeText(source).then(() => {
            setCopied(true);
            setTimeout(() => setCopied(false), 1500);
          });
        }}
        aria-label="Copy mermaid source"
      >
        {copied ? <Check size={11} /> : <Copy size={11} />}
        {copied ? "Copied" : "Copy"}
      </button>
      <div className="px-3 pt-2 text-[10.5px] font-medium uppercase tracking-[0.06em] text-dim">mermaid</div>
      <pre className="max-h-[320px] overflow-auto px-3 pb-2.5 pt-1 font-mono text-[11.5px] leading-[1.5]">{source}</pre>
    </div>
  );
}

export function DiffView({ text }: { text: string }) {
  return (
    <pre className="map-diff mt-1.5">
      {text.split("\n").map((l, i) => (
        <span
          key={i}
          className={
            l.startsWith("@@") ? "hunk" : /^(\+\+\+|---|diff |index )/.test(l) ? "meta" : l.startsWith("+") ? "add" : l.startsWith("-") ? "del" : undefined
          }
        >
          {l || " "}
        </span>
      ))}
    </pre>
  );
}

export function DiffStat({ stat }: { stat: { path: string; added: number; removed: number }[] }) {
  if (!stat.length) return <div className="font-mono text-[12px] text-dim">no code changes</div>;
  return (
    <div className="grid gap-0.5 font-mono text-[12px]">
      {stat.map((f) => (
        <div key={f.path} className="flex min-w-0 gap-2">
          <span className="text-ok">+{f.added}</span>
          <span className="text-bad">−{f.removed}</span>
          <span className="min-w-0 flex-1 truncate">{f.path}</span>
        </div>
      ))}
    </div>
  );
}

/** Small lock: frozen (filled) or ask-first (outline). */
export function LockIcon({ ask = false, size = 11 }: { ask?: boolean; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 12 12" aria-hidden className="flex-none">
      <path d="M3.5 5.5V4a2.5 2.5 0 0 1 5 0v1.5" fill="none" stroke="currentColor" strokeWidth="1.3" />
      <rect x="2" y="5.5" width="8" height="5.5" rx="1.2" fill={ask ? "none" : "currentColor"} stroke="currentColor" strokeWidth="1.2" />
    </svg>
  );
}
