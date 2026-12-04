/** Hash routes, the live-refresh hook, and the small pieces every screen uses: blocks, rows, buttons, note kinds, Markdown and agent text. */
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useState, type ReactNode } from "react";
import { cn } from "./lib/utils.ts";
import { apiUrl, type GraphNode, type NoteView } from "./api.ts";

export { cn };

/**
 * Hash routes (docs/v2/ui.md): `#/` is the project, `#/x/<id>` any other thing, `#/memory/<slug>`,
 * `#/ask?q=`, `#/agents/<session>`, `#/review`.
 */
export interface Route {
  section: "explore" | "memory" | "ask" | "agents" | "review";
  /** A graph id in Explore, a note slug in Memory, a session id in Agents. */
  id: string;
  params: URLSearchParams;
}

const enc = (s: string): string => encodeURIComponent(s).replace(/%2F/g, "/").replace(/%3A/g, ":").replace(/%40/g, "@");

export const href = {
  home: () => "#/",
  thing: (id: string, params?: Record<string, string | number | undefined>) => {
    const q = Object.entries(params ?? {})
      .filter(([, v]) => v !== undefined && v !== "")
      .map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`)
      .join("&");
    return `#/x/${enc(id)}${q ? `?${q}` : ""}`;
  },
  file: (path: string, line?: number) => href.thing(`file:${path}`, { line }),
  symbol: (path: string, qualname: string) => href.thing(`sym:${path}#${qualname}`),
  area: (key: string) => href.thing(`area:${key}`),
  /** `view` keeps the list the note was opened from: the review queue or the library. */
  note: (slug?: string, view?: "review" | "all") => `#/memory${slug ? `/${enc(slug)}` : ""}${view ? `?view=${view}` : ""}`,
  ask: (q?: string) => (q ? `#/ask?q=${encodeURIComponent(q)}` : "#/ask"),
  session: (id?: string) => (id ? `#/agents/${enc(id)}` : "#/agents"),
  review: () => "#/review",
  /** Where a graph id opens: notes in Memory, sessions in Agents, everything else in Explore. */
  to: (id: string): string => (id.startsWith("note:") ? href.note(id.slice(5)) : id.startsWith("session:") ? href.session(id.slice(8)) : href.thing(id)),
};

function parseHash(): Route {
  const raw = location.hash.replace(/^#\/?/, "");
  const cut = raw.indexOf("?");
  const path = cut < 0 ? raw : raw.slice(0, cut);
  const params = new URLSearchParams(cut < 0 ? "" : raw.slice(cut + 1));
  const slash = path.indexOf("/");
  const page = slash < 0 ? path : path.slice(0, slash);
  let rest = slash < 0 ? "" : path.slice(slash + 1);
  try {
    rest = decodeURIComponent(rest);
  } catch {}
  if (page === "x" && rest) return { section: "explore", id: rest, params };
  if (page === "memory") return { section: "memory", id: rest, params };
  if (page === "ask") return { section: "ask", id: "", params };
  if (page === "agents") return { section: "agents", id: rest, params };
  if (page === "review") return { section: "review", id: "", params };
  return { section: "explore", id: "", params };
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

export const go = (h: string): void => {
  location.hash = h.slice(1);
};

/** Single-key shortcuts for the page on screen. Ignored while typing, with a modifier held, or under an open dialog. */
export function useKeys(keys: Record<string, (() => void) | undefined>): void {
  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.target instanceof Element && e.target.closest("input, textarea, select, [contenteditable], [role=dialog]")) return;
      if (document.querySelector("[role=dialog]")) return;
      const f = keys[e.key.toLowerCase()];
      if (!f) return;
      e.preventDefault();
      f();
    };
    window.addEventListener("keydown", on);
    return () => window.removeEventListener("keydown", on);
  });
}

/** One EventSource for the app: any change on the server refetches what is on screen. */
export function useLive(): boolean {
  const qc = useQueryClient();
  const [up, setUp] = useState(false);
  useEffect(() => {
    const es = new EventSource(apiUrl("events"));
    let first = true;
    es.onopen = () => setUp(true);
    es.onerror = () => setUp(false);
    // An agent at work changes its transcript on every tool call; refresh at most every 5 s, and never
    // re-run what a person typed (the palette, the console), which would redraw results under their cursor.
    let last = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const refresh = () => {
      last = Date.now();
      void qc.invalidateQueries({ predicate: (q) => !["ask", "find", "tool"].includes(String(q.queryKey[0])) });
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

export const plural = (n: number, word: string, many = `${word}s`): string => `${n.toLocaleString()} ${n === 1 ? word : many}`;
export const agentName = (a: string): string => (a === "claude" ? "Claude Code" : a === "codex" ? "Codex" : a);
export const oneLine = (s: string): string => s.replace(/\s+/g, " ").trim();

/** A titled block inside a pane. The title is a sentence-case heading, never a badge. */
export function Block({ title, aside, children, className }: { title: ReactNode; aside?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={cn("min-w-0", className)}>
      <div className="mb-1.5 flex items-baseline gap-3">
        <h2 className="text-[13px] font-medium text-tx">{title}</h2>
        {aside && <div className="ml-auto flex-none text-[12px] text-mut">{aside}</div>}
      </div>
      {children}
    </section>
  );
}

/** Rows with dividers between them: the list form used everywhere instead of cards. */
export function Rows({ children, className }: { children: ReactNode; className?: string }) {
  return <ul className={cn("divide-y divide-line2 overflow-hidden rounded-md border border-line bg-pane", className)}>{children}</ul>;
}

export function Empty({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="rounded-md border border-dashed border-line px-3.5 py-3 text-[12.5px] text-mut">
      <p className="font-medium text-tx">{title}</p>
      {children && <div className="mt-1 max-w-[70ch]">{children}</div>}
    </div>
  );
}

export function Button({ children, onClick, tone = "plain", disabled, className, type = "button", title }: { children: ReactNode; onClick?: () => void; tone?: "plain" | "primary" | "danger"; disabled?: boolean; className?: string; type?: "button" | "submit"; title?: string }) {
  return (
    <button
      type={type}
      onClick={onClick}
      disabled={disabled}
      title={title}
      className={cn(
        "inline-flex h-[28px] flex-none items-center gap-1.5 rounded-md border px-2.5 text-[13px] font-medium transition-colors disabled:opacity-50",
        tone === "primary" && "border-tx bg-tx text-pane hover:opacity-90",
        tone === "plain" && "border-line bg-pane text-tx hover:bg-raise",
        tone === "danger" && "border-line bg-pane text-bad hover:bg-[color-mix(in_srgb,var(--bad)_10%,var(--pane))]",
        className,
      )}
    >
      {children}
    </button>
  );
}

export function Toggle<T extends string>({ value, options, onChange, label, className }: { value: T; options: readonly { id: T; label: string }[]; onChange: (v: T) => void; label: string; className?: string }) {
  return (
    <div role="radiogroup" aria-label={label} className={cn("inline-flex max-w-full flex-wrap self-start rounded-md border border-line bg-pane p-0.5", className)}>
      {options.map((o) => (
        <button key={o.id} type="button" role="radio" aria-checked={value === o.id} onClick={() => onChange(o.id)} className={cn("h-[22px] rounded-[4px] px-2 text-[12px] font-medium", value === o.id ? "bg-raise text-tx shadow-[0_0_0_1px_var(--line)]" : "text-mut hover:text-tx")}>
          {o.label}
        </button>
      ))}
    </div>
  );
}

/** Copies what `get` returns and says so for a moment. */
export function CopyButton({ label, get, className }: { label: string; get: () => Promise<string> | string; className?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <Button
      className={className}
      onClick={() =>
        void Promise.resolve(get()).then(async (t) => {
          await navigator.clipboard.writeText(t);
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        })
      }
    >
      {copied ? "Copied" : label}
    </Button>
  );
}

export const field = "w-full rounded-md border border-line bg-pane px-2.5 py-1.5 text-[13px] text-tx outline-none placeholder:text-dim focus:border-mut";

export function Mono({ children, className }: { children: ReactNode; className?: string }) {
  return <span className={cn("font-mono text-[12px]", className)}>{children}</span>;
}

export function LiveDot({ live, className }: { live: boolean; className?: string }) {
  return <span aria-hidden className={cn("inline-block size-[7px] flex-none rounded-full", live ? "bg-agent live-pulse" : "bg-dim", className)} />;
}

type Kind = GraphNode["kind"];

/** What each kind is called, and its hue: blue for code, amber for what was written down, green for agent work, grey for history. */
export const KIND: Record<Kind, { label: string; dot: string }> = {
  area: { label: "Area", dot: "bg-code" },
  file: { label: "File", dot: "bg-code" },
  symbol: { label: "Symbol", dot: "bg-code" },
  note: { label: "Note", dot: "bg-note" },
  doc: { label: "Document", dot: "bg-note" },
  concept: { label: "Concept", dot: "bg-note" },
  commit: { label: "Commit", dot: "bg-dim" },
  person: { label: "Person", dot: "bg-dim" },
  pr: { label: "Pull request", dot: "bg-dim" },
  review: { label: "Saved review", dot: "bg-dim" },
  session: { label: "Agent session", dot: "bg-agent" },
};

export function KindDot({ kind, className }: { kind: Kind; className?: string }) {
  // Code is a square, written knowledge a diamond, everything else round: the shape repeats the hue.
  const shape = kind === "area" || kind === "file" || kind === "symbol" ? "rounded-[2px]" : kind === "note" || kind === "doc" || kind === "concept" ? "rotate-45 rounded-[1px]" : "rounded-full";
  return <span aria-hidden className={cn("inline-block size-[7px] flex-none", shape, KIND[kind].dot, className)} />;
}

const NOTE_KIND: Record<NoteView["kind"], string> = { decision: "Decision", rule: "Rule", gotcha: "Gotcha", concept: "Concept", question: "Question" };

/** A note's kind as a word. Only a question, which waits on a person, gets a state colour. */
export function NoteKind({ kind, className }: { kind: NoteView["kind"]; className?: string }) {
  return <span className={cn("inline-flex h-[18px] flex-none items-center rounded-full px-1.5 text-[11px] font-medium leading-none", kind === "question" ? "bg-[color-mix(in_srgb,var(--bad)_12%,var(--pane))] text-bad" : "bg-notebg text-note", className)}>{NOTE_KIND[kind]}</span>;
}

export function NoteState({ note }: { note: Pick<NoteView, "status" | "freshness" | "source"> & { kind?: NoteView["kind"] } }) {
  const parts: ReactNode[] = [];
  if (note.source === "doc") parts.push("document");
  else parts.push(note.kind === "question" && note.status === "proposed" ? "open" : note.status);
  if (note.freshness === "changed")
    parts.push(
      <span key="c" className="text-warn">
        code changed since
      </span>,
    );
  if (note.freshness === "missing")
    parts.push(
      <span key="m" className="text-bad">
        anchor gone
      </span>,
    );
  return (
    <span className="text-[12px] text-mut">
      {parts.map((p, i) => (
        <span key={i}>
          {i > 0 && ", "}
          {p}
        </span>
      ))}
    </span>
  );
}

const esc = (s: string): string => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const inline = (s: string): string =>
  esc(s)
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");

/** One run of text with the inline Markdown notes use: code and bold. */
export function InlineMd({ text }: { text: string }) {
  return <span className="[&_code]:rounded-[3px] [&_code]:bg-raise [&_code]:px-1 [&_code]:font-mono [&_code]:text-[0.82em]" dangerouslySetInnerHTML={{ __html: inline(text) }} />;
}

/** The same text with the Markdown marks dropped, for places too small to style them. */
export const plainText = (s: string): string => s.replace(/`([^`]+)`/g, "$1").replace(/\*\*([^*]+)\*\*/g, "$1");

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
  return <div className={cn("prose", className)} dangerouslySetInnerHTML={{ __html: html }} />;
}

/** Text exactly as an agent receives it. */
export function AgentText({ text, empty, className }: { text: string; empty: string; className?: string }) {
  if (!text.trim()) return <p className={cn("text-[12.5px] text-mut", className)}>{empty}</p>;
  return (
    <div className={className}>
      <pre className="scroll-thin max-h-[380px] overflow-auto whitespace-pre-wrap rounded-md border border-line bg-bg px-3 py-2 font-mono text-[11.5px] leading-[1.55] text-tx">{text}</pre>
      <p className="mt-1 text-[11.5px] text-dim">
        {text.length.toLocaleString()} characters, about {Math.ceil(text.length / 4).toLocaleString()} tokens
      </p>
    </div>
  );
}

export function Loading({ children }: { children: ReactNode }) {
  return <p className="p-5 text-[13px] text-mut">{children}</p>;
}

export function Failed({ children }: { children: ReactNode }) {
  return <p className="p-5 text-[13px] text-bad">{children}</p>;
}
