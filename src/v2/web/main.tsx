/** The shell: the top bar with the four sections and the find-or-ask field, the route switch, and the error boundary around each screen. */
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { Component, StrictMode, useCallback, useEffect, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { AgentsPage } from "./agents.tsx";
import { api } from "./api.ts";
import { AskPage } from "./ask.tsx";
import { ExplorePage } from "./explore.tsx";
import { applyTheme, storedTheme, useTheme, type ThemeChoice } from "./lib/theme.ts";
import { MemoryPage } from "./memory.tsx";
import { Palette } from "./palette.tsx";
import { ProjectSwitcher } from "./projects.tsx";
import { ReviewPage } from "./review.tsx";
import { cn, href, LiveDot, useLive, useRoute, type Route } from "./ui.tsx";

applyTheme(storedTheme());

const NAV: { section: Route["section"]; label: string; to: string; hint: string }[] = [
  { section: "explore", label: "Explore", to: href.home(), hint: "The project, its areas, files and symbols, and what is connected to each" },
  { section: "memory", label: "Memory", to: href.note(), hint: "What is written down: decisions, rules, gotchas, concepts and questions, anchored to code" },
  { section: "agents", label: "Agents", to: href.session(), hint: "Agent sessions, and what sgx gives agents" },
  { section: "review", label: "Review", to: href.review(), hint: "The current change: what it reaches, checks, notes" },
];
const THEMES: { id: ThemeChoice; label: string; icon: ReactNode }[] = [
  { id: "auto", label: "System", icon: <path d="M2.5 3.5h11v7h-11zM6 13.5h4M8 10.5v3" /> },
  { id: "light", label: "Light", icon: <path d="M8 5.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5ZM8 1.5v1.5M8 13v1.5M1.5 8H3M13 8h1.5M3.4 3.4l1 1M11.6 11.6l1 1M3.4 12.6l1-1M11.6 4.4l1-1" /> },
  { id: "dark", label: "Dark", icon: <path d="M13 9.5A5.5 5.5 0 0 1 6.5 3a5.5 5.5 0 1 0 6.5 6.5Z" /> },
];

/** System, light or dark, as three icon buttons. */
function ThemeSwitch({ theme, setTheme }: { theme: ThemeChoice; setTheme: (t: ThemeChoice) => void }) {
  return (
    <div role="radiogroup" aria-label="Theme" className="flex h-[30px] flex-none items-center rounded-full border border-line p-[3px] max-[480px]:hidden">
      {THEMES.map((t) => (
        <button key={t.id} type="button" role="radio" aria-checked={theme === t.id} title={t.label} aria-label={t.label} onClick={() => setTheme(t.id)} className={cn("grid size-[22px] place-items-center rounded-full", theme === t.id ? "bg-raise text-tx" : "text-dim hover:text-tx")}>
          <svg aria-hidden viewBox="0 0 16 16" className="size-[14px]" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round">
            {t.icon}
          </svg>
        </button>
      ))}
    </div>
  );
}

function Shell() {
  const route = useRoute();
  const live = useLive();
  const [palette, setPalette] = useState(false);
  const [theme, setTheme] = useTheme();
  const health = useQuery({ queryKey: ["health"], queryFn: api.health, refetchInterval: 30_000 });
  const overview = useQuery({ queryKey: ["overview"], queryFn: api.overview });
  const close = useCallback(() => setPalette(false), []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const typing = e.target instanceof Element && e.target.closest("input, textarea, select");
      if ((e.key === "k" && (e.metaKey || e.ctrlKey)) || (e.key === "/" && !typing)) {
        e.preventDefault();
        setPalette(true);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  const waiting = overview.data?.needs.filter((n) => n.link.note).length ?? 0;
  const working = overview.data?.sessions.filter((s) => s.state === "working").length ?? 0;
  const project = overview.data?.atlas.project.name ?? "";
  useEffect(() => {
    document.title = project ? `${project} · sgx` : "sgx";
  }, [project]);

  return (
    <div className="grid h-dvh grid-cols-[minmax(0,1fr)] grid-rows-[auto_auto_minmax(0,1fr)]">
      <header className="flex h-[44px] items-stretch gap-2 border-b border-line bg-pane px-3 max-[760px]:h-auto max-[760px]:flex-wrap max-[760px]:gap-y-0">
        <div className="flex min-w-0 flex-none items-center gap-1 pr-1">
          <a href={href.home()} className="flex flex-none items-center" title={project} aria-label="sgx home">
            <span className="grid h-[22px] place-items-center rounded-[5px] bg-tx px-1.5 font-mono text-[12px] font-bold leading-none text-pane">sgx</span>
          </a>
          <svg aria-hidden viewBox="0 0 24 24" className="size-[18px] flex-none text-line">
            <path d="M16.88 3.55 7.12 20.45" stroke="currentColor" strokeWidth="1.5" />
          </svg>
          <ProjectSwitcher name={project} />
        </div>
        <nav aria-label="Sections" className="scroll-thin -mb-px ml-2 flex min-w-0 items-stretch overflow-x-auto [overscroll-behavior-x:contain] max-[760px]:order-last max-[760px]:ml-0 max-[760px]:basis-full">
          {NAV.map((n) => {
            const on = route.section === n.section;
            return (
              <a key={n.section} href={n.to} title={n.hint} aria-current={on ? "page" : undefined} className={cn("group relative flex flex-none items-center px-1 text-[13px]", on ? "text-tx" : "text-mut hover:text-tx")}>
                <span className="flex h-[30px] items-center gap-1.5 rounded-md px-2.5 group-hover:bg-raise">
                  {n.label}
                  {n.section === "memory" && waiting > 0 && (
                    <span className="rounded-full bg-notebg px-1.5 text-[11px] font-medium tabular-nums leading-[17px] text-note" title={`${waiting} waiting on a person`}>
                      {waiting}
                    </span>
                  )}
                  {n.section === "agents" && working > 0 && (
                    <span className="flex items-center gap-1 text-[11px] font-medium tabular-nums text-agent" title={`${working} working now`}>
                      <LiveDot live />
                      {working}
                    </span>
                  )}
                </span>
                {on && <span aria-hidden className="absolute inset-x-2 bottom-0 h-[2px] rounded-full bg-tx" />}
              </a>
            );
          })}
        </nav>
        <div className="ml-auto flex min-w-0 items-center gap-2 py-1.5">
          {!live && <span className="text-[12px] text-warn">Reconnecting</span>}
          <button type="button" onClick={() => setPalette(true)} className="flex h-[30px] w-[260px] min-w-0 items-center gap-2 rounded-md border border-line bg-bg px-2 text-left text-[13px] text-dim hover:border-mut hover:text-mut max-[1000px]:w-[200px] max-[480px]:w-[140px]">
            <svg aria-hidden viewBox="0 0 16 16" className="size-[14px] flex-none">
              <circle cx="7" cy="7" r="4.5" fill="none" stroke="currentColor" strokeWidth="1.4" />
              <path d="m10.5 10.5 3 3" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
            </svg>
            <span className="truncate">Find or ask…</span>
            <kbd className="ml-auto flex-none">⌘K</kbd>
          </button>
          <ThemeSwitch theme={theme} setTheme={setTheme} />
        </div>
      </header>
      <div role="status" aria-live="polite">
        {!!health.data?.warnings.length && (
          <div className="flex items-center gap-3 border-b border-warn/40 bg-warn/10 px-4 py-2 text-[13px]">
            <span className="font-medium text-warn">SGX warning</span>
            <div className="min-w-0 flex-1">{health.data.warnings.map(w => <p key={w}>{w}</p>)}</div>
            <a className="shrink-0 text-tx underline underline-offset-2" href={href.session()}>Agent setup</a>
          </div>
        )}
      </div>
      <main className="min-h-0 min-w-0">
        <Boundary page={`${route.section}/${route.id}`}>
          {route.section === "explore" && <ExplorePage route={route} />}
          {route.section === "memory" && <MemoryPage route={route} />}
          {route.section === "ask" && <AskPage route={route} />}
          {route.section === "agents" && <AgentsPage route={route} />}
          {route.section === "review" && <ReviewPage />}
        </Boundary>
      </main>
      <Palette open={palette} onClose={close} />
    </div>
  );
}

/** A screen that throws shows what broke instead of a blank page; the rest of the app keeps working. */
class Boundary extends Component<{ children: ReactNode; page: string }, { error: Error | null }> {
  state = { error: null as Error | null };
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  componentDidUpdate(prev: { page: string }) {
    if (prev.page !== this.props.page && this.state.error) this.setState({ error: null });
  }
  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="p-6">
        <p className="text-[14px] font-medium text-bad">This screen failed to render: {this.state.error.message}</p>
        <pre className="mt-2 max-h-[300px] overflow-auto whitespace-pre-wrap font-mono text-[11.5px] text-mut">{this.state.error.stack}</pre>
      </div>
    );
  }
}

const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: 4000, refetchOnWindowFocus: false, retry: 1 } } });

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <Shell />
    </QueryClientProvider>
  </StrictMode>,
);
