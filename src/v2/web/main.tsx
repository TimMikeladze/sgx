import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { Component, StrictMode, useCallback, useEffect, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { AgentsPage } from "./agents.tsx";
import { api } from "./api.ts";
import { ExplorePage } from "./explore.tsx";
import { applyTheme, storedTheme, useTheme, type ThemeChoice } from "./lib/theme.ts";
import { MemoryPage } from "./memory.tsx";
import { Palette } from "./palette.tsx";
import { ReviewPage } from "./review.tsx";
import { cn, href, LiveDot, useLive, useRoute, type Route } from "./ui.tsx";

applyTheme(storedTheme());

const NAV: { section: Route["section"]; label: string; to: string; hint: string }[] = [
  { section: "explore", label: "Explore", to: href.home(), hint: "The project, its areas, files and symbols, and what is connected to each" },
  { section: "memory", label: "Memory", to: href.note(), hint: "Decisions, rules, gotchas, concepts and questions, anchored to code" },
  { section: "agents", label: "Agents", to: href.session(), hint: "Agent sessions, and what sgx gives agents" },
  { section: "review", label: "Review", to: href.review(), hint: "The current change: what it reaches, checks, notes" },
];
const THEMES: ThemeChoice[] = ["auto", "light", "dark"];

function Shell() {
  const route = useRoute();
  const live = useLive();
  const [palette, setPalette] = useState(false);
  const [theme, setTheme] = useTheme();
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

  return (
    <div className="grid h-dvh grid-rows-[auto_minmax(0,1fr)]">
      <header className="flex h-[46px] items-center gap-1 border-b border-line bg-bg px-3 max-[760px]:h-auto max-[760px]:flex-wrap max-[760px]:py-1.5">
        <a href={href.home()} className="mr-2 flex items-baseline gap-2 px-1 max-[480px]:hidden" title={overview.data?.atlas.project.name}>
          <span className="font-mono text-[14px] font-bold text-tx">sgx</span>
        </a>
        <nav aria-label="Sections" className="flex items-center gap-0.5">
          {NAV.map((n) => (
            <a key={n.section} href={n.to} title={n.hint} aria-current={route.section === n.section ? "page" : undefined} className={cn("flex h-[30px] items-center gap-1.5 rounded-md px-2.5 text-[13px] font-medium max-[480px]:px-2", route.section === n.section ? "bg-raise text-tx" : "text-mut hover:text-tx")}>
              {n.label}
              {n.section === "memory" && waiting > 0 && (
                <span className="text-[11.5px] font-semibold tabular-nums text-note" title={`${waiting} waiting on a person`}>
                  {waiting}
                </span>
              )}
              {n.section === "agents" && working > 0 && (
                <span className="flex items-center gap-1 text-[11.5px] font-semibold tabular-nums text-agent" title={`${working} working now`}>
                  <LiveDot live />
                  {working}
                </span>
              )}
            </a>
          ))}
        </nav>
        <button type="button" onClick={() => setPalette(true)} className="ml-3 flex h-[30px] min-w-0 max-w-[420px] flex-1 items-center gap-2 rounded-md border border-line bg-pane px-2.5 text-left text-[13px] text-dim hover:border-mut max-[760px]:order-last max-[760px]:ml-0 max-[760px]:max-w-none max-[760px]:basis-full">
          <span className="truncate">Find a file or symbol, or ask a question</span>
          <kbd className="ml-auto flex-none rounded-sm border border-line px-1 font-mono text-[10.5px] text-dim">⌘K</kbd>
        </button>
        <div className="ml-auto flex items-center gap-3 pl-2 text-[12px] text-mut">
          {!live && <span className="text-warn">Reconnecting</span>}
          <button type="button" onClick={() => setTheme(THEMES[(THEMES.indexOf(theme) + 1) % THEMES.length]!)} title="Theme: system, light or dark" className="h-[26px] rounded-md px-2 capitalize hover:bg-raise hover:text-tx">
            {theme === "auto" ? "System" : theme}
          </button>
        </div>
      </header>
      <main className="min-h-0 min-w-0">
        <Boundary page={`${route.section}/${route.id}`}>
          {route.section === "explore" && <ExplorePage route={route} />}
          {route.section === "memory" && <MemoryPage route={route} />}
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
