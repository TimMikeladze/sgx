import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { Component, StrictMode, useCallback, useEffect, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { applyTheme, storedTheme, useTheme } from "../../ui/web/lib/theme.ts";
import { api } from "./api.ts";
import { AskDialog } from "./ask.tsx";
import { AtlasPage } from "./atlas-page.tsx";
import { GraphPage } from "./graph.tsx";
import { NotesPage } from "./notes.tsx";
import { NowPage } from "./now.tsx";
import { ReviewPage } from "./review.tsx";
import { SessionPage } from "./session.tsx";
import { SessionsPage } from "./sessions.tsx";
import { cn, href, LiveDot, useLive, useRoute } from "./ui.tsx";

applyTheme(storedTheme());

const NAV = [
  { page: "now", label: "Now", to: href.now(), hint: "What the project is and what agents are doing" },
  { page: "atlas", label: "Atlas", to: href.atlas(), hint: "Areas of the code and how they fit" },
  { page: "graph", label: "Graph", to: href.graph(), hint: "Code, notes, commits, people, reviews and sessions, connected" },
  { page: "sessions", label: "Sessions", to: href.sessions(), hint: "Every agent session, filtered by agent, area and whether it was tested" },
  { page: "review", label: "Review", to: href.review(), hint: "The current change: reach, checks, notes" },
  { page: "notes", label: "Notes", to: href.notes(), hint: "Decisions, rules, gotchas, concepts, questions" },
] as const;

function Shell() {
  const route = useRoute();
  const live = useLive();
  const [asking, setAsking] = useState(false);
  const [theme, setTheme] = useTheme();
  const overview = useQuery({ queryKey: ["overview"], queryFn: api.overview });
  const close = useCallback(() => setAsking(false), []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const typing = (e.target as HTMLElement | null)?.closest("input, textarea, select");
      if ((e.key === "k" && (e.metaKey || e.ctrlKey)) || (e.key === "/" && !typing)) {
        e.preventDefault();
        setAsking(true);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  const needs = overview.data?.needs.length ?? 0;
  const working = overview.data?.sessions.filter((s) => s.state === "working").length ?? 0;
  const active = route.page === "session" ? "sessions" : route.page;
  const full = route.page === "atlas" || route.page === "notes";

  return (
    <div className="grid h-dvh grid-cols-[208px_minmax(0,1fr)] max-[760px]:grid-cols-1 max-[760px]:grid-rows-[auto_minmax(0,1fr)]">
      <nav aria-label="Main" className="flex flex-col gap-1 border-r border-line bg-side px-3 py-4 max-[760px]:flex-row max-[760px]:items-center max-[760px]:overflow-x-auto max-[760px]:border-r-0 max-[760px]:border-b max-[760px]:px-2 max-[760px]:py-2">
        <a href={href.now()} className="mb-3 px-2 max-[760px]:mb-0 max-[760px]:flex-none">
          <span className="block font-mono text-[14px] font-semibold text-tx">sgx</span>
          <span className="block truncate text-[11.5px] text-mut max-[760px]:hidden">{overview.data?.atlas.project.name ?? ""}</span>
        </a>
        {NAV.map((n) => (
          <a key={n.page} href={n.to} title={n.hint} aria-current={active === n.page ? "page" : undefined} className={cn("flex h-[32px] flex-none items-center gap-2 rounded-md px-2 text-[13px] font-medium", active === n.page ? "bg-hov text-tx" : "text-mut hover:bg-hov hover:text-tx")}>
            {n.label}
            {n.page === "now" && needs > 0 && <span className="ml-auto rounded-full bg-accbg px-1.5 text-[11px] font-semibold tabular-nums text-acc">{needs}</span>}
          </a>
        ))}
        <button type="button" onClick={() => setAsking(true)} className="mt-3 flex h-[32px] flex-none items-center gap-2 rounded-md border border-line bg-panel px-2 text-[13px] text-mut hover:text-tx max-[760px]:mt-0">
          Ask
          <kbd className="ml-auto rounded border border-line px-1 font-mono text-[10.5px] text-dim max-[760px]:hidden">⌘K</kbd>
        </button>
        <div className="mt-auto flex flex-col gap-3 px-2 pt-6 text-[12px] text-mut max-[760px]:hidden">
          <p className="flex items-center gap-2">
            <LiveDot live={live && working > 0} />
            {live ? (working ? `${working} agent${working === 1 ? "" : "s"} working` : "Live, no agent working") : "Reconnecting"}
          </p>
          <div className="flex gap-1" role="radiogroup" aria-label="Theme">
            {(["auto", "light", "dark"] as const).map((t) => (
              <button key={t} type="button" role="radio" aria-checked={theme === t} onClick={() => setTheme(t)} className={cn("rounded px-1.5 py-0.5 capitalize", theme === t ? "bg-hov text-tx" : "hover:text-tx")}>
                {t}
              </button>
            ))}
          </div>
        </div>
      </nav>
      <main className={cn("min-h-0 min-w-0", full ? "overflow-hidden" : "overflow-y-auto")}>
        <Boundary page={`${route.page}/${route.arg}`}>
          {route.page === "now" && <NowPage />}
          {route.page === "atlas" && <AtlasPage route={route} />}
          {route.page === "graph" && <GraphPage route={route} />}
          {route.page === "review" && <ReviewPage />}
          {route.page === "notes" && <NotesPage route={route} />}
          {route.page === "session" && <SessionPage id={route.arg} />}
          {route.page === "sessions" && <SessionsPage />}
        </Boundary>
      </main>
      <AskDialog open={asking} onClose={close} />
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
