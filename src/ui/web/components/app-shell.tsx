import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, Outlet, useNavigate, useRouterState } from "@tanstack/react-router";
import { Activity, AlignLeft, BarChart3, Boxes, BrainCircuit, Code2, FileText, GitBranch, GitPullRequest, LayoutGrid, Network, Search, Table2, Tags, Workflow, type LucideIcon } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Dot } from "@/components/bits";
import { Badge } from "@/components/ui/badge";
import { Kbd } from "@/components/ui/kbd";
import { api, type Overview } from "@/lib/api";
import { compact, fmt } from "@/lib/format";
import { useLive } from "@/lib/live";
import { setCurrentRepo, useRepo } from "@/lib/repo";
import { useTheme, type ThemeChoice } from "@/lib/theme";
import { cn } from "@/lib/utils";
import { languageMeta } from "../../../parse/language-meta";

interface NavItem {
  to: "/" | "/map" | "/search" | "/graph" | "/flow" | "/symbol" | "/file" | "/modules" | "/hotspots" | "/usage" | "/context" | "/concepts" | "/workspace" | "/git" | "/github";
  label: string;
  icon: LucideIcon;
  keys: string;
  /** Second key of the `g` chord. */
  chord: string;
}

export const NAV: NavItem[] = [
  { to: "/map", label: "Map", icon: BrainCircuit, keys: "g a", chord: "a" },
  { to: "/", label: "Overview", icon: LayoutGrid, keys: "g o", chord: "o" },
  { to: "/search", label: "Search", icon: Search, keys: "/", chord: "s" },
  { to: "/graph", label: "Graph", icon: Network, keys: "g g", chord: "g" },
  { to: "/flow", label: "Flow", icon: Workflow, keys: "g w", chord: "w" },
  { to: "/symbol", label: "Symbol", icon: Code2, keys: "g y", chord: "y" },
  { to: "/file", label: "Files", icon: FileText, keys: "g f", chord: "f" },
  { to: "/modules", label: "Modules", icon: Table2, keys: "g m", chord: "m" },
  { to: "/hotspots", label: "Hotspots", icon: BarChart3, keys: "g h", chord: "h" },
  { to: "/usage", label: "Usage", icon: Activity, keys: "g u", chord: "u" },
  { to: "/context", label: "Context", icon: AlignLeft, keys: "g c", chord: "c" },
  { to: "/concepts", label: "Concepts", icon: Tags, keys: "g n", chord: "n" },
  { to: "/git", label: "Git", icon: GitBranch, keys: "g t", chord: "t" },
  { to: "/github", label: "Pull requests", icon: GitPullRequest, keys: "g p", chord: "p" },
  { to: "/workspace", label: "Workspace", icon: Boxes, keys: "g k", chord: "k" },
];

const TITLES: [prefix: string, title: string][] = [
  ["/map", "Map"],
  ["/search", "Search"],
  ["/graph", "Graph"],
  ["/flow", "Flow"],
  ["/symbol", "Symbol"],
  ["/file", "Files"],
  ["/modules", "Modules"],
  ["/hotspots", "Hotspots"],
  ["/usage", "Usage"],
  ["/context", "Context"],
  ["/concepts", "Concepts"],
  ["/git", "Git"],
  ["/github", "Pull requests"],
  ["/workspace", "Workspace"],
];

function BrandMark() {
  return (
    <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden className="text-acc">
      <ellipse cx="9" cy="14.5" rx="7" ry="2.5" fill="currentColor" opacity=".9" />
      <ellipse cx="9" cy="9.6" rx="5" ry="2.1" fill="currentColor" opacity=".65" />
      <ellipse cx="9" cy="5.6" rx="3" ry="1.8" fill="currentColor" opacity=".4" />
    </svg>
  );
}

function ThemeSwitch() {
  const [theme, setTheme] = useTheme();
  return (
    <div role="radiogroup" aria-label="Theme" className="my-1.5 flex overflow-hidden rounded-md border border-line bg-panel max-[760px]:hidden">
      {(["auto", "light", "dark"] as ThemeChoice[]).map((t) => (
        <button
          key={t}
          role="radio"
          aria-checked={theme === t}
          onClick={() => setTheme(t)}
          className={cn("flex-1 border-l border-line py-[3px] text-center text-[11px] capitalize text-mut first:border-l-0", theme === t && "bg-hov text-tx")}
        >
          {t}
        </button>
      ))}
    </div>
  );
}

function topLanguages(o: Overview): string {
  return (
    o.stats.languages
      .filter((l) => l.lang !== "other")
      .slice(0, 2)
      .map((l) => languageMeta(l.lang)?.shortLabel ?? l.lang)
      .join(" · ") || "no source"
  );
}

/** Key graph numbers under the nav: label left, mono value right. */
function GraphSummary() {
  const { data } = useQuery({ queryKey: ["overview"], queryFn: api.overview });
  if (!data) return null;
  const s = data.stats;
  const rows: [string, string][] = [
    ["Symbols", fmt(s.symbols)],
    ["Edges", fmt(s.edges)],
    ["Tests linked", `${data.testsLinked.linked}/${data.testsLinked.total}`],
    ["Bodies skipped", `~${compact(data.ledger.tokens)} tok`],
  ];
  return (
    <div className="mt-4 max-[760px]:hidden">
      <div className="px-2 pb-1.5 text-[10.5px] font-medium uppercase tracking-[0.06em] text-dim">Graph</div>
      <dl className="flex flex-col gap-1 px-2 text-[11.5px] text-mut">
        {rows.map(([k, v]) => (
          <div key={k} className="flex items-baseline justify-between gap-2">
            <dt className="whitespace-nowrap">{k}</dt>
            <dd title={k === "Bodies skipped" ? "Estimated tokens in unchanged bodies not re-sent" : undefined} className="whitespace-nowrap font-mono text-[11px] tabular-nums text-tx">{v}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

/** Repository picker: one card when the server serves one repository, a select when it serves more. */
function RepoSwitch({ overview }: { overview?: Overview }) {
  const repos = useQuery({ queryKey: ["repos"], queryFn: api.repos });
  const queryClient = useQueryClient();
  const repo = useRepo();
  const list = repos.data?.repos ?? [];
  const active = list.find((r) => r.slug === repo) ?? list[0];
  return (
    <div className="mb-2.5 rounded-md border border-line bg-panel px-2 py-[7px] max-[760px]:hidden">
      {list.length > 1 ? (
        <select
          aria-label="Repository"
          value={active?.slug ?? ""}
          onChange={(e) => {
            setCurrentRepo(e.target.value);
            queryClient.clear();
          }}
          className="mb-1 w-full truncate rounded-[4px] border border-line bg-bg px-1 py-[3px] font-mono text-[12px] font-medium text-tx"
        >
          {list.map((r) => (
            <option key={r.slug} value={r.slug}>
              {r.project}/{r.slug}
            </option>
          ))}
        </select>
      ) : (
        <b className="block truncate font-mono text-[12px] font-medium">{active?.slug ?? overview?.repo.name ?? "…"}</b>
      )}
      <span className="block truncate text-[11px] text-mut">
        {overview ? `${overview.repo.branch ?? "detached"} · ${overview.repo.head ? overview.repo.head.slice(0, 7) : "no git"}` : "loading"}
      </span>
      <span className="block truncate text-[11px] text-dim">
        {repos.data && list.length > 1 ? `${repos.data.workspace} · ${list.length} repos · ` : ""}
        {overview ? `${overview.stats.files} files · ${topLanguages(overview)}` : ""}
      </span>
    </div>
  );
}

function Sidebar() {
  const { data } = useQuery({ queryKey: ["overview"], queryFn: api.overview });
  const live = useLive();
  const active = useRouterState({ select: (s) => s.location.pathname });
  const isActive = (to: string) => (to === "/" ? active === "/" : active === to || active.startsWith(`${to}/`));
  return (
    <aside className="sticky top-0 flex h-screen flex-col gap-0.5 border-r border-line bg-side px-2.5 py-3 max-[760px]:static max-[760px]:h-auto max-[760px]:border-r-0 max-[760px]:border-b max-[760px]:px-3 max-[760px]:pb-1.5 max-[760px]:pt-2.5">
      <div className="flex items-center gap-[9px] px-2 pb-3 pt-1 text-[14px] font-semibold tracking-[-0.01em] max-[760px]:pb-1.5">
        <BrandMark />
        sgx
        <small className="ml-auto font-mono text-[11px] font-normal tracking-normal text-dim">v{data?.version ?? "0.1.0"}</small>
      </div>
      <RepoSwitch overview={data} />
      <nav aria-label="Main" className="flex flex-col gap-px max-[760px]:flex-row max-[760px]:gap-0.5 max-[760px]:overflow-x-auto max-[760px]:pb-1">
        {NAV.map((n) => (
          <Link
            key={n.to}
            to={n.to}
            className={cn(
              "flex items-center gap-[9px] whitespace-nowrap rounded-[5px] px-2 py-[5px] text-[13px] font-medium text-mut hover:bg-hov max-[760px]:px-[9px]",
              isActive(n.to) && "bg-hov text-tx [&_svg]:text-acc",
            )}
            aria-current={isActive(n.to) ? "page" : undefined}
          >
            <n.icon size={14} strokeWidth={1.5} aria-hidden />
            {n.label}
            <Kbd className="ml-auto max-[760px]:hidden">{n.keys}</Kbd>
          </Link>
        ))}
      </nav>
      <GraphSummary />
      <div className="flex-1 max-[760px]:hidden" />
      <ThemeSwitch />
      <div className="flex items-center gap-[7px] px-2 py-1.5 text-[11.5px] text-mut max-[760px]:hidden">
        <Dot tone={live.connected ? "ok" : "warn"} live={live.connected} />
        {live.connected ? "Watching" : "Reconnecting"} · epoch <span className="font-mono text-[12px] text-tx">{live.epoch ?? data?.stats.epoch ?? "…"}</span>
      </div>
    </aside>
  );
}

function JumpBox() {
  const navigate = useNavigate();
  const ref = useRef<HTMLInputElement>(null);
  const [text, setText] = useState("");
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        ref.current?.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  return (
    <form
      role="search"
      className="ml-auto flex w-[300px] items-center gap-2 rounded-md border border-line bg-panel px-2 py-1 text-dim max-[760px]:hidden"
      onSubmit={(e) => {
        e.preventDefault();
        if (text.trim()) void navigate({ to: "/search", search: { q: text.trim() } });
      }}
    >
      <Search size={13} strokeWidth={1.5} aria-hidden />
      <input
        ref={ref}
        value={text}
        onChange={(e) => setText(e.target.value)}
        aria-label="Jump to symbol, file or handle"
        placeholder="Jump to symbol, file, handle…"
        className="min-w-0 flex-1 bg-transparent text-[13px] text-tx outline-none placeholder:text-dim"
      />
      <Kbd>⌘K</Kbd>
    </form>
  );
}

/** Keyboard: `/` opens search, `g` then a letter jumps to a screen. */
function useShortcuts() {
  const navigate = useNavigate();
  useEffect(() => {
    let chord = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (e.metaKey || e.ctrlKey || e.altKey || (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable))) return;
      if (chord) {
        chord = false;
        clearTimeout(timer);
        const item = NAV.find((n) => n.chord === e.key);
        if (item) void navigate({ to: item.to });
        return;
      }
      if (e.key === "/") {
        e.preventDefault();
        void navigate({ to: "/search", search: { q: "" } });
      } else if (e.key === "g") {
        chord = true;
        timer = setTimeout(() => (chord = false), 1200);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [navigate]);
}

export function TopBar({ title, children }: { title: string; children?: ReactNode }) {
  const { data } = useQuery({ queryKey: ["overview"], queryFn: api.overview });
  const { epoch } = useLive();
  const behind = data !== undefined && epoch !== null && epoch > data.stats.epoch;
  return (
    <header className="glass sticky top-0 z-10 flex h-11 items-center gap-3 border-b border-line px-5 max-[760px]:px-3">
      <span className="text-dim max-[760px]:hidden">{data?.repo.name ?? "sgx"} /</span>
      <h1 className="text-[13px] font-semibold">{title}</h1>
      <Badge>
        <Dot tone={behind ? "warn" : "ok"} />
        {behind ? "indexing" : "index current"}
      </Badge>
      <Badge className="max-[760px]:hidden">{location.host}</Badge>
      {children}
    </header>
  );
}

export function AppShell() {
  useShortcuts();
  const path = useRouterState({ select: (s) => s.location.pathname });
  const title = TITLES.find(([p]) => path === p || path.startsWith(`${p}/`))?.[1] ?? "Overview";
  return (
    <div className="grid min-h-screen grid-cols-[216px_1fr] max-[760px]:grid-cols-1">
      <Sidebar />
      <div className="min-w-0">
        {/* The map has its own ⌘K palette (it also jumps to code search). */}
        <TopBar title={title}>{path !== "/search" && path !== "/map" && <JumpBox />}</TopBar>
        <Outlet />
      </div>
    </div>
  );
}
