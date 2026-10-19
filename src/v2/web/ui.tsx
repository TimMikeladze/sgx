import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useState, type ReactNode } from "react";
import { cn } from "../../ui/web/lib/utils.ts";
import type { NoteView } from "./api.ts";

export { cn };

/** Hash routes: `#/`, `#/atlas?area=src/index`, `#/review`, `#/notes?slug=x`, `#/session/<id>`. */
export interface Route {
  page: "now" | "atlas" | "graph" | "review" | "notes" | "session" | "sessions";
  arg: string;
  params: URLSearchParams;
}

function parseHash(): Route {
  const raw = location.hash.replace(/^#\/?/, "");
  const [path = "", query = ""] = raw.split("?");
  const [page = "", ...rest] = path.split("/");
  const params = new URLSearchParams(query);
  const known = ["atlas", "graph", "review", "notes", "session", "sessions"] as const;
  return { page: (known as readonly string[]).includes(page) ? (page as Route["page"]) : "now", arg: decodeURIComponent(rest.join("/")), params };
}

export function useRoute(): Route {
  const [route, setRoute] = useState(parseHash);
  useEffect(() => {
    const on = () => setRoute(parseHash());
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);
  return route;
}

export const href = {
  now: () => "#/",
  atlas: (area?: string) => (area ? `#/atlas?area=${encodeURIComponent(area)}` : "#/atlas"),
  review: () => "#/review",
  graph: (id?: string) => (id ? `#/graph?id=${encodeURIComponent(id)}` : "#/graph"),
  notes: (slug?: string) => (slug ? `#/notes?slug=${encodeURIComponent(slug)}` : "#/notes"),
  session: (id: string) => `#/session/${encodeURIComponent(id)}`,
  sessions: () => "#/sessions",
};

export const go = (h: string): void => {
  location.hash = h.slice(1);
};

/** One EventSource for the app: any change on the server refetches what is on screen. */
export function useLive(): boolean {
  const qc = useQueryClient();
  const [up, setUp] = useState(false);
  useEffect(() => {
    const es = new EventSource("/api/events");
    let first = true;
    es.onopen = () => setUp(true);
    es.onerror = () => setUp(false);
    // An agent at work changes its transcript on every tool call; refresh at most every 5 s, and never
    // re-run what a person typed (Ask, graph search), which would redraw results under their cursor.
    let last = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const refresh = () => {
      last = Date.now();
      void qc.invalidateQueries({ predicate: (q) => !["ask", "graph-search"].includes(String(q.queryKey[0])) });
    };
    es.onmessage = () => {
      if (first) {
        first = false;
        return;
      }
      clearTimeout(timer);
      const wait = last + 5000 - Date.now();
      if (wait <= 0) refresh();
      else timer = setTimeout(refresh, wait);
    };
    return () => (clearTimeout(timer), es.close());
  }, [qc]);
  return up;
}

export function ago(ts: number, now = Date.now()): string {
  if (!ts) return "";
  const m = Math.round((now - ts) / 60_000);
  if (m < 1) return "just now";
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 36) return `${h} h ago`;
  const d = Math.round(h / 24);
  if (d < 45) return `${d} days ago`;
  return new Date(ts).toISOString().slice(0, 10);
}

export function Section({ title, aside, children, className }: { title: ReactNode; aside?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={cn("min-w-0", className)}>
      <div className="mb-2 flex items-baseline gap-3">
        <h2 className="text-[13px] font-semibold text-tx">{title}</h2>
        {aside && <div className="ml-auto text-[12px] text-mut">{aside}</div>}
      </div>
      {children}
    </section>
  );
}

export function Surface({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cn("rounded-lg border border-line bg-panel", className)}>{children}</div>;
}

const KIND_LABEL: Record<NoteView["kind"], string> = { decision: "Decision", rule: "Rule", gotcha: "Gotcha", concept: "Concept", question: "Question" };
const KIND_TONE: Record<NoteView["kind"], string> = {
  decision: "text-acc bg-accbg",
  rule: "text-tx bg-hov",
  gotcha: "text-warn bg-[color-mix(in_srgb,var(--warn)_12%,transparent)]",
  concept: "text-info bg-[color-mix(in_srgb,var(--info)_12%,transparent)]",
  question: "text-bad bg-[color-mix(in_srgb,var(--bad)_12%,transparent)]",
};

export function KindTag({ kind }: { kind: NoteView["kind"] }) {
  return <span className={cn("inline-flex h-[20px] items-center rounded-[5px] px-1.5 text-[11.5px] font-medium", KIND_TONE[kind])}>{KIND_LABEL[kind]}</span>;
}

export function StatusText({ note }: { note: Pick<NoteView, "status" | "freshness" | "source"> }) {
  const parts: ReactNode[] = [];
  if (note.source === "doc") parts.push(<span key="d">document</span>);
  else if (note.status === "proposed") parts.push(<span key="p">proposed</span>);
  else if (note.status === "retired") parts.push(<span key="r">retired</span>);
  else parts.push(<span key="a">accepted</span>);
  if (note.freshness === "changed") parts.push(<span key="c" className="text-warn">code changed since</span>);
  if (note.freshness === "missing") parts.push(<span key="m" className="text-bad">anchor gone</span>);
  return <span className="inline-flex gap-2 text-[12px] text-mut">{parts}</span>;
}

export function Mono({ children, className }: { children: ReactNode; className?: string }) {
  return <span className={cn("font-mono text-[12px]", className)}>{children}</span>;
}

export function Empty({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="rounded-lg border border-dashed border-line px-4 py-5 text-[13px] text-mut">
      <p className="font-medium text-tx">{title}</p>
      {children && <div className="mt-1">{children}</div>}
    </div>
  );
}

export function Button({ children, onClick, tone = "plain", disabled, className, type = "button" }: { children: ReactNode; onClick?: () => void; tone?: "plain" | "primary" | "danger"; disabled?: boolean; className?: string; type?: "button" | "submit" }) {
  return (
    <button
      type={type}
      onClick={onClick}
      disabled={disabled}
      className={cn(
        "inline-flex h-[28px] items-center gap-1.5 rounded-md border px-2.5 text-[12.5px] font-medium disabled:opacity-50",
        tone === "primary" && "border-acc bg-acc text-on-acc hover:opacity-90",
        tone === "plain" && "border-line bg-panel text-tx hover:bg-hov",
        tone === "danger" && "border-line bg-panel text-bad hover:bg-hov",
        className,
      )}
    >
      {children}
    </button>
  );
}

export function Toggle<T extends string>({ value, options, onChange, label }: { value: T; options: { id: T; label: string }[]; onChange: (v: T) => void; label: string }) {
  return (
    <div role="radiogroup" aria-label={label} className="inline-flex rounded-md border border-line bg-panel p-0.5">
      {options.map((o) => (
        <button
          key={o.id}
          type="button"
          role="radio"
          aria-checked={value === o.id}
          onClick={() => onChange(o.id)}
          className={cn("h-[24px] rounded-[5px] px-2.5 text-[12px] font-medium", value === o.id ? "bg-hov text-tx" : "text-mut hover:text-tx")}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

const esc = (s: string): string => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const inline = (s: string): string =>
  esc(s)
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");

/** The Markdown notes use: paragraphs, bullets, inline code and bold. Everything else is text. */
export function Markdown({ text, className }: { text: string; className?: string }) {
  const blocks = text.trim().split(/\n\s*\n/);
  const html = blocks
    .map((b) => {
      const lines = b.split("\n");
      if (lines.every((l) => /^\s*[-*]\s/.test(l))) return `<ul>${lines.map((l) => `<li>${inline(l.replace(/^\s*[-*]\s/, ""))}</li>`).join("")}</ul>`;
      return `<p>${inline(b.replace(/\n/g, " "))}</p>`;
    })
    .join("");
  return <div className={cn("prose-v2", className)} dangerouslySetInnerHTML={{ __html: html }} />;
}

export function LiveDot({ live, className }: { live: boolean; className?: string }) {
  return <span aria-hidden className={cn("inline-block size-[8px] flex-none rounded-full", live ? "bg-ok live-pulse" : "bg-dim", className)} />;
}

export const agentName = (a: string): string => (a === "claude" ? "Claude Code" : a === "codex" ? "Codex" : a);
