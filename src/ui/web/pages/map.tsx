/**
 * `/map`: the companion mind map (docs/companion.md §7.1). The map of the code an agent curates,
 * where the agent is working and what it left to the human, all editable in place. State comes
 * from `/api/map` and refetches on the stream's named `map` event; the pure pieces live in `@/map`.
 */
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ErrorNote } from "@/components/bits";
import { api, type MapScope, type MapSnapshot } from "@/lib/api";
import { useLive } from "@/lib/live";
import { useRepo } from "@/lib/repo";
import { cn } from "@/lib/utils";
import { useMapActions } from "@/map/actions";
import { Composer } from "@/map/Composer";
import { Inspector } from "@/map/Inspector";
import { canvasMeasure, layoutMap, neighbor, type Direction, type LayoutMode } from "@/map/layout";
import { MapCanvas, type CanvasHandle, type NodeMarks } from "@/map/MapCanvas";
import {
  ASK_LABEL,
  countAll,
  fromExported,
  goalText,
  indexTree,
  KIND,
  needsOf,
  normSession,
  pathTo,
  requestState,
  stepsByNode,
  subline,
  touchedState,
  type MapNode,
  type Pending,
} from "@/map/model";
import { NeedsYou } from "@/map/NeedsYou";
import { NowBar } from "@/map/NowBar";
import { EmptyState, HistoryBar, KeysDialog, Lenses, PlanCard, ZoomControls, type Lens } from "@/map/Overlays";
import { Palette, type PaletteItem } from "@/map/Palette";
import { Timeline } from "@/map/Timeline";

type Tab = "inspect" | "needs" | "timeline";

const stored = <T,>(key: string, fallback: T): T => {
  try {
    const v = localStorage.getItem(`sgx.map.${key}`);
    return v === null ? fallback : (JSON.parse(v) as T);
  } catch {
    return fallback;
  }
};
const store = (key: string, value: unknown) => {
  try {
    localStorage.setItem(`sgx.map.${key}`, JSON.stringify(value));
  } catch {}
};

const typing = (t: EventTarget | null) => {
  const el = t as HTMLElement | null;
  return !!el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.isContentEditable);
};

/** The named `map` event on the shared stream, for this repository and scope. */
function useMapEvents(scope: MapScope) {
  const client = useQueryClient();
  const repo = useRepo();
  useEffect(() => {
    const qs = new URLSearchParams();
    if (repo) qs.set("repo", repo);
    if (scope === "workspace") qs.set("scope", "workspace");
    const source = new EventSource(`/api/events${qs.size ? `?${qs}` : ""}`);
    const onMap = (e: MessageEvent) => {
      const data = JSON.parse(e.data) as { repo?: string };
      if (repo && data.repo && data.repo !== repo) return;
      void client.invalidateQueries({ queryKey: ["map"] });
    };
    source.addEventListener("map", onMap);
    return () => source.close();
  }, [client, repo, scope]);
}

interface HistoryView {
  snaps: MapSnapshot[];
  i: number;
  added: Set<string>;
}

export function MapPage() {
  const navigate = useNavigate();
  const client = useQueryClient();
  const live = useLive();
  const repos = useQuery({ queryKey: ["repos"], queryFn: api.repos });
  const scopes = (repos.data?.repos.length ?? 0) > 1;
  const [scopeChoice, setScopeChoice] = useState<MapScope>(() => stored("scope", "repo"));
  const scope: MapScope = scopes ? scopeChoice : "repo";
  useMapEvents(scope);
  const query = useQuery({ queryKey: ["map", scope], queryFn: () => api.map(scope), placeholderData: (p) => p });
  const data = query.data;

  // ---- screen state ------------------------------------------------------------------------
  const [selected, setSelected] = useState("root");
  const [context, setContext] = useState<Set<string>>(new Set());
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set(stored<string[]>(`collapsed.${scope}`, [])));
  const [tab, setTab] = useState<Tab>("inspect");
  const [lens, setLens] = useState<Lens>("all");
  const [layout, setLayout] = useState<LayoutMode>(() => stored("layout", "balanced"));
  const [follow, setFollow] = useState<boolean>(() => stored("follow", true));
  const [panelOpen, setPanelOpen] = useState(true);
  const [composerMode, setComposerMode] = useState<"main" | "side">(() => stored("composerMode", "main"));
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [keysOpen, setKeysOpen] = useState(false);
  const [pending, setPending] = useState<Map<string, Pending>>(new Map());
  const [reading, setReading] = useState<Set<string>>(new Set());
  const [fresh, setFresh] = useState<Set<string>>(new Set());
  const [unread, setUnread] = useState(0);
  const [history, setHistory] = useState<HistoryView | null>(null);
  const [toastText, setToastText] = useState<string | null>(null);
  const toastTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const canvas = useRef<CanvasHandle>(null);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const branchRef = useRef<HTMLInputElement>(null);
  const seen = useRef<Set<number>>(new Set());
  const known = useRef<Set<string> | null>(null);
  const fitted = useRef(false);
  const lastFocus = useRef<number | null>(null);

  const toast = useCallback((text: string) => {
    setToastText(text);
    clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToastText(null), 2600);
  }, []);

  useEffect(() => store(`collapsed.${scope}`, [...collapsed]), [collapsed, scope]);

  // ---- derived -----------------------------------------------------------------------------
  const session = useMemo(() => normSession(data?.session), [data?.session]);
  const liveTree: MapNode | undefined = data?.tree;
  const snap = history ? history.snaps[history.i] : undefined;
  const tree = useMemo(() => (snap ? fromExported(snap.map) : liveTree), [snap, liveTree]);
  const index = useMemo(() => (tree ? indexTree(tree) : null), [tree]);
  const connected = !!data?.agent.connected;
  const readOnly = !!history;
  const edited = useMemo(() => new Set(data?.edited ?? []), [data?.edited]);
  const staleBy = useMemo(() => {
    const m = new Map<string, "changed" | "dangling">();
    for (const s of data?.stale ?? []) if (m.get(s.node) !== "dangling") m.set(s.node, s.state);
    return m;
  }, [data?.stale]);
  const glyphs = useCallback(
    (n: MapNode) => (n.doc ? 1 : 0) + (n.mermaid ? 1 : 0) + (n.flags.includes("frozen") || n.flags.includes("ask-first") ? 1 : 0) + (staleBy.has(n.id) ? 1 : 0),
    [staleBy],
  );
  const boxes = useMemo(() => (tree ? layoutMap(tree, { mode: layout, collapsed, measure: canvasMeasure, subline, glyphs }) : new Map()), [tree, layout, collapsed, glyphs]);
  const needs = useMemo(() => (index ? needsOf(index, data?.inbox ?? [], session) : null), [index, data?.inbox, session]);
  const goal = goalText(data?.goal ?? null, data?.feed ?? []);
  const isEdited = useCallback((n: MapNode) => touchedState(n, edited, session.touched) === "edit", [edited, session.touched]);
  const focus = data?.focus ?? session.focus ?? null;
  const labelOf = (id: string | undefined) => (id ? (index?.byId.get(id)?.label ?? id) : (data?.title ?? "the project"));

  const actions = useMapActions({
    scope,
    connected,
    readOnly,
    labelOf,
    toast,
    onPending: (req, p) => setPending((m) => new Map(m).set(req, p)),
  });

  const statusOf = (id: string): string | null => {
    for (const [req, p] of pending) {
      if ((p.nodeId || "root") !== id) continue;
      const st = requestState(req, p, session, data?.queue ?? []);
      if (st) return `${ASK_LABEL[p.kind]}: ${st}`;
    }
    return null;
  };

  // ---- reacting to new state ---------------------------------------------------------------
  useEffect(() => {
    if (!data || !index || history) return;
    const first = known.current === null;
    // Fresh nodes pop in; the first load does not.
    const ids = new Set(index.all.map((n) => n.id));
    if (known.current) {
      const added = [...ids].filter((id) => !known.current!.has(id));
      if (added.length) {
        setFresh(new Set(added));
        setTimeout(() => setFresh(new Set()), 900);
      }
    }
    known.current = ids;
    // New feed events: pings on the topics the agent reads, toasts, the unread count.
    const newEvents = first ? [] : data.feed.filter((e) => !seen.current.has(e.id));
    for (const e of data.feed) seen.current.add(e.id);
    if (newEvents.length) {
      const pinged = new Set<string>();
      for (const ev of newEvents) {
        if (ev.kind === "activity" && ev.nodeId) pinged.add(ev.nodeId);
        if (ev.kind === "explain" || ev.kind === "diagram") toast(`${ev.kind === "explain" ? "New explanation" : "New diagram"}: ${ev.title}`);
      }
      if (pinged.size) {
        setReading(pinged);
        setTimeout(() => setReading(new Set()), 3000);
      }
      if (tab !== "timeline") setUnread((u) => u + newEvents.filter((e) => e.kind !== "activity").length);
    }
    // Requests the page sent: done once the agent reports them, and queued ones survive a reload.
    setPending((prev) => {
      const next = new Map(prev);
      for (const [req, p] of prev) {
        if (requestState(req, p, session, data.queue) !== null) continue;
        next.delete(req);
        const st = session.requests[req];
        if (st?.status === "failed") toast(`${ASK_LABEL[p.kind]} failed: ${st.error || "no answer"}`);
        else if (!(st?.how === "branch" && st.status === "running")) toast(`Done: ${ASK_LABEL[p.kind]}${p.nodeId ? ` · ${labelOf(p.nodeId)}` : ""}`);
      }
      for (const q of data.queue) if (q.req && !next.has(q.req)) next.set(q.req, { kind: q.kind, nodeId: q.nodeId, since: Date.now(), mode: q.mode });
      return next;
    });
    if (!index.byId.has(selected)) setSelected("root");
    setContext((c) => (([...c].every((id) => index.byId.has(id)) ? c : new Set([...c].filter((id) => index.byId.has(id))))));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data]);

  // First fit, then follow the agent's marker as it moves.
  useEffect(() => {
    if (!fitted.current && boxes.size > 1) {
      fitted.current = true;
      requestAnimationFrame(() => canvas.current?.fit(false));
    }
  }, [boxes]);
  useEffect(() => {
    if (!focus || !index) return;
    const moved = focus.at !== lastFocus.current;
    const firstSeen = lastFocus.current === null;
    lastFocus.current = focus.at;
    if (moved && !firstSeen && follow && session.status !== "idle") {
      let id: string | undefined = focus.node;
      while (id && !boxes.has(id)) id = index.parent.get(id)?.id;
      if (id) canvas.current?.reveal(id);
    }
  }, [focus, follow, session.status, boxes, index]);
  useEffect(() => {
    const onResize = () => canvas.current?.fit(false);
    let t: ReturnType<typeof setTimeout>;
    const debounced = () => {
      clearTimeout(t);
      t = setTimeout(onResize, 150);
    };
    window.addEventListener("resize", debounced);
    return () => window.removeEventListener("resize", debounced);
  }, []);

  // ---- commands ----------------------------------------------------------------------------
  const select = (id: string) => {
    if (!index?.byId.has(id)) return;
    setSelected(id);
    setTab("inspect");
    setPanelOpen(true);
    requestAnimationFrame(() => canvas.current?.reveal(id));
  };
  const toggleContext = (id: string) => {
    if (id === "root") return;
    setContext((c) => {
      const n = new Set(c);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });
  };
  const toggleFold = (id: string) =>
    setCollapsed((c) => {
      const n = new Set(c);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });
  const showTab = (t: Tab) => {
    setTab(t);
    setPanelOpen(true);
    if (t === "timeline") setUnread(0);
  };
  const toggleLayout = () => {
    const next = layout === "balanced" ? "tree" : "balanced";
    setLayout(next);
    store("layout", next);
    requestAnimationFrame(() => canvas.current?.fit());
  };
  const setFollowing = (on: boolean) => {
    setFollow(on);
    store("follow", on);
    if (on && focus) canvas.current?.reveal(focus.node, true);
  };
  const addTopic = async (parent: string) => {
    if (readOnly) return toast('Viewing history. Press H or "Back to live" to edit');
    const r = await api.mapAction({ action: "add", label: "New topic", parent }, scope).catch((e: Error) => ({ ok: false, text: e.message, node: undefined }));
    if (!r.ok || !r.node) return toast(r.text);
    setCollapsed((c) => {
      const n = new Set(c);
      n.delete(parent);
      return n;
    });
    await client.invalidateQueries({ queryKey: ["map"] });
    setSelected(r.node.id);
    setTimeout(() => canvas.current?.startEdit(r.node!.id), 60);
  };
  const removeTopic = async (id: string) => {
    const n = index?.byId.get(id);
    if (!n || id === "root") return;
    if (n.children.length && !confirm(`Delete "${n.label}" and its ${countAll(n)} subtopics?`)) return;
    setSelected(index?.parent.get(id)?.id ?? "root");
    setContext((c) => {
      const x = new Set(c);
      x.delete(id);
      return x;
    });
    await actions.act({ action: "remove", node: id });
  };
  const contextIds = () => [...new Set([...(selected !== "root" ? [selected] : []), ...context])].filter((id) => index?.byId.has(id));
  const send = async (text: string, mode: "main" | "side") => {
    const [first, ...rest] = contextIds();
    return actions.ask("prompt", first, { question: text, mode, ...(rest.length ? { nodeIds: rest } : {}) });
  };

  const openHistory = async () => {
    if (history) return setHistory(null);
    const r = await client.fetchQuery({ queryKey: ["map", scope, "snapshots"], queryFn: () => api.mapSnapshots(scope), staleTime: 0 }).catch(() => null);
    if (!r?.snapshots.length) return toast("No history yet. A snapshot is saved after each turn that changes the map");
    showSnap(r.snapshots, r.snapshots.length - 1);
  };
  const showSnap = (snaps: MapSnapshot[], i: number) => {
    const ids = (s: MapSnapshot) => new Set(indexTree(fromExported(s.map)).all.map((n) => n.id));
    const prev = i > 0 ? ids(snaps[i - 1]!) : null;
    const added = prev ? new Set([...ids(snaps[i]!)].filter((id) => !prev.has(id))) : new Set<string>();
    setHistory({ snaps, i, added });
  };
  useEffect(() => {
    if (history && index && !index.byId.has(selected)) setSelected("root");
  }, [history, index, selected]);

  const ask = (kind: Parameters<typeof actions.ask>[0], id = selected) => void actions.ask(kind, id);
  const commands = (): [string, string, () => void][] => [
    ["Ask the agent to map this codebase", "", () => ask("map", "root")],
    ...(data && data.count === 0 && scope === "repo" ? ([["Seed the map from the index", "", () => void actions.seed()]] as [string, string, () => void][]) : []),
    ["Fit the map to the screen", "F", () => canvas.current?.fit()],
    [`Switch to ${layout === "balanced" ? "tree" : "mind map"} layout`, "L", toggleLayout],
    [`${follow ? "Stop following" : "Follow"} Claude`, ".", () => setFollowing(!follow)],
    ["Show what needs you", "2", () => showTab("needs")],
    ["Show the timeline", "3", () => showTab("timeline")],
    [history ? "Back to the live map" : "Scrub through map history", "H", () => void openHistory()],
    ["Expand every branch", "", () => setCollapsed(new Set())],
    ["Collapse to the first level", "", () => setCollapsed(new Set(tree?.children.filter((c) => c.children.length).map((c) => c.id) ?? []))],
    ["Keyboard shortcuts", "?", () => setKeysOpen(true)],
  ];
  const paletteItems = (raw: string): PaletteItem[] => {
    const q = raw.trim().toLowerCase();
    const text = raw.trim();
    const nodes = (index?.all ?? [])
      .filter((n) => !q || `${n.label} ${n.note} ${n.anchors.map((a) => a.target).join(" ")}`.toLowerCase().includes(q))
      .slice(0, 8)
      .map((n) => ({ label: n.label, hint: pathTo(index!, n.id).slice(1, -1).map((p) => p.label).join(" / ") || KIND[n.kind].name, run: () => select(n.id) }));
    const cmds = commands()
      .filter(([l]) => !q || l.toLowerCase().includes(q))
      .slice(0, q ? 4 : 11)
      .map(([label, hint, run]) => ({ label, hint, run }));
    const items: PaletteItem[] = q ? [...nodes, ...cmds] : [...cmds, ...nodes.slice(0, 4)];
    if (q) {
      const [f, ...r] = contextIds();
      const about = contextIds().length ? `about ${contextIds().map(labelOf).join(", ")}` : "about the project";
      if (connected) {
        items.push({ label: `Ask on the side: ${text}`, hint: "Claude keeps working", send: true, run: () => void actions.ask("prompt", f, { question: text, mode: "side", ...(r.length ? { nodeIds: r } : {}) }) });
        items.push({ label: `Explore in a branch: ${text}`, hint: "a subagent investigates", send: true, run: () => void actions.ask("branch", f, { question: text }) });
      }
      items.push({ label: `Tell the agent: ${text}`, hint: about, send: true, run: () => void actions.ask("prompt", f, { question: text, mode: "main", ...(r.length ? { nodeIds: r } : {}) }) });
      items.push({ label: `Search the code for "${text}"`, hint: "/search", run: () => void navigate({ to: "/search", search: { q: text } }) });
    }
    return items;
  };

  // ---- keyboard ----------------------------------------------------------------------------
  const keyRef = useRef<(e: KeyboardEvent) => void>(() => {});
  keyRef.current = (e: KeyboardEvent) => {
    const dialogOpen = paletteOpen || keysOpen;
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
      // The shell's ⌘K focuses its jump box; on the map it opens the map's palette instead.
      e.preventDefault();
      e.stopPropagation();
      setPaletteOpen((o) => !o);
      return;
    }
    if (dialogOpen || typing(e.target) || e.metaKey || e.ctrlKey || e.altKey) return;
    const id = selected;
    if (e.key === "Escape") {
      if (context.size) setContext(new Set());
      else if (lens !== "all") setLens("all");
      else if (history) setHistory(null);
      return;
    }
    const move = (d: Direction) => {
      if (!index) return;
      const next = neighbor(boxes, (x) => index.parent.get(x), id, d);
      if (!next) return;
      if (collapsed.has(id) && index.byId.get(id)?.children.some((c) => c.id === next)) toggleFold(id);
      select(next);
    };
    const keys: Record<string, () => void> = {
      Tab: () => void addTopic(id),
      Enter: () => canvas.current?.startEdit(id),
      F2: () => canvas.current?.startEdit(id),
      Delete: () => void removeTopic(id),
      Backspace: () => void removeTopic(id),
      " ": () => {
        if (id !== "root" && index?.byId.get(id)?.children.length) toggleFold(id);
      },
      ArrowLeft: () => move("left"),
      ArrowRight: () => move("right"),
      ArrowUp: () => move("up"),
      ArrowDown: () => move("down"),
      e: () => ask("explain"),
      d: () => ask("diagram"),
      x: () => ask("map"),
      i: () => ask("ideas"),
      r: () => ask("risks"),
      m: () => composerRef.current?.focus(),
      b: () => {
        if (!connected) return toast("Side questions and branches need Claude Code with the sgx mod");
        showTab("inspect");
        setTimeout(() => branchRef.current?.focus(), 50);
      },
      "/": () => setPaletteOpen(true),
      f: () => canvas.current?.fit(),
      l: toggleLayout,
      ".": () => setFollowing(!follow),
      p: () => setPanelOpen((o) => !o),
      "1": () => showTab("inspect"),
      "2": () => showTab("needs"),
      "3": () => showTab("timeline"),
      "+": () => canvas.current?.zoomBy(1.25),
      "=": () => canvas.current?.zoomBy(1.25),
      "-": () => canvas.current?.zoomBy(0.8),
      "?": () => setKeysOpen(true),
      h: () => void openHistory(),
    };
    const fn = keys[e.key];
    if (!fn) return;
    e.preventDefault();
    // Keep the shell's own `/` and `g` shortcuts from firing for keys the map uses.
    e.stopPropagation();
    fn();
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => keyRef.current(e);
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  // ---- render ------------------------------------------------------------------------------
  if (query.isError && !data) return <ErrorNote error={query.error} />;
  if (!data || !index || !tree) return <div className="px-3 py-8 text-center text-[12px] text-mut">Loading the map…</div>;

  const node = index.byId.get(selected) ?? tree;
  const steps = stepsByNode(index, session.plan);
  const branchCount = new Map<string, { n: number; running: number }>();
  for (const b of session.branches) {
    const k = b.nodeId || "root";
    const c = branchCount.get(k) ?? { n: 0, running: 0 };
    c.n++;
    if (b.status === "running") c.running++;
    branchCount.set(k, c);
  }
  const pendingNodes = new Set<string>();
  for (const [req, p] of pending) if (requestState(req, p, session, data.queue)) pendingNodes.add(p.nodeId || "root");
  const nodes = index.all.filter((n) => n.id !== "root");
  const lensCounts = {
    decision: nodes.filter((n) => n.kind === "decision").length,
    idea: nodes.filter((n) => n.kind === "idea").length,
    risk: nodes.filter((n) => n.kind === "risk").length,
    changed: nodes.filter(isEdited).length,
    frozen: nodes.filter((n) => n.flags.includes("frozen") || n.flags.includes("ask-first")).length,
  };
  const lensMatch = (n: MapNode) =>
    lens === "all" ? true : lens === "changed" ? isEdited(n) : lens === "frozen" ? n.flags.includes("frozen") || n.flags.includes("ask-first") : n.kind === lens;
  const marks: NodeMarks = {
    selected,
    context,
    dimmed: (n) => !lensMatch(n),
    pending: pendingNodes,
    steps: history ? new Map() : steps,
    branches: history ? new Map() : branchCount,
    edited: isEdited,
    stale: staleBy,
    reading,
    fresh,
    added: history?.added ?? new Set(),
    collapsed,
  };
  const live2 = connected && session.status !== "idle";
  const trail = [...data.trail].reverse();
  const showPlan = !history && (!!goal.text || session.plan.length > 0 || session.agents.some((a) => !a.endedAt) || session.branches.length > 0);
  const wide = typeof window !== "undefined" && window.innerWidth > 1000;
  const waiting = [...pending.entries()];
  const queuedCount = waiting.filter(([req]) => data.queue.some((q) => q.req === req)).length;
  const runningMine = waiting.some(([req]) => session.turn?.req === req);
  const empty = data.count === 0 && !history;

  return (
    <main className="grid h-[calc(100dvh-44px)] min-h-[480px] grid-rows-[auto_minmax(0,1fr)] max-[760px]:h-auto">
      <NowBar
        session={session}
        live={live.connected}
        agent={connected}
        goal={goal.text}
        needs={needs?.count ?? 0}
        scope={scope}
        scopes={scopes}
        onScope={(s) => {
          setScopeChoice(s);
          store("scope", s);
          setSelected("root");
          setHistory(null);
          fitted.current = false;
          known.current = null;
        }}
        onNeeds={() => showTab("needs")}
        onPalette={() => setPaletteOpen(true)}
        onPanel={() => setPanelOpen((o) => !o)}
        onKeys={() => setKeysOpen(true)}
        panelOpen={panelOpen}
      />
      <div className={cn("grid min-h-0 grid-cols-[minmax(0,1fr)_clamp(320px,30vw,440px)] max-[760px]:grid-cols-1", !panelOpen && "grid-cols-[minmax(0,1fr)]")}>
        <div className="relative min-h-0 max-[760px]:h-[62vh]">
          <MapCanvas
            ref={canvas}
            boxes={boxes}
            tree={index}
            marks={marks}
            marker={focus && !history ? { node: focus.node, live: live2, why: focus.why } : null}
            trail={history ? [] : trail}
            inset={{ top: 64, bottom: 110, left: showPlan && wide ? 330 : 30, right: 30 }}
            onSelect={(id, add) => (add ? toggleContext(id) : select(id))}
            onToggleFold={toggleFold}
            onRename={(id, label) => void actions.act({ action: "update", node: id, label })}
            onPan={() => follow && setFollowing(false)}
          >
            {!empty && <Lenses lens={lens} counts={lensCounts} onLens={(l) => {
              setLens(l);
              if (l === "changed") {
                const first = nodes.find(isEdited);
                if (first) select(first.id);
              }
            }} />}
            {showPlan && !empty && <PlanCard session={session} goal={goal.text} pinned={goal.pinned} onPin={(t) => void actions.goal(t)} onSelect={select} />}
            {history && snap && (
              <HistoryBar index={history.i} total={history.snaps.length} at={snap.at} nodes={snap.nodes} added={history.added.size} prompt={snap.prompt} onIndex={(i) => showSnap(history.snaps, i)} onLive={() => setHistory(null)} />
            )}
            {!empty && (
              <ZoomControls
                layout={layout}
                follow={follow}
                history={!!history}
                onZoom={(f) => canvas.current?.zoomBy(f)}
                onFit={() => canvas.current?.fit()}
                onLayout={toggleLayout}
                onFollow={() => setFollowing(!follow)}
                onHistory={() => void openHistory()}
              />
            )}
            {empty && <EmptyState name={data.title || "this project"} canSeed={scope === "repo"} onSeed={() => void actions.seed()} onAsk={() => ask("map", "root")} />}
            {!history && (
              <Composer
                ref={composerRef}
                context={contextIds().map((id) => index.byId.get(id)!)}
                mode={composerMode}
                connected={connected}
                running={runningMine}
                queued={queuedCount}
                onMode={(m) => {
                  setComposerMode(m);
                  store("composerMode", m);
                }}
                onRemove={(id) => {
                  if (id === selected) setSelected("root");
                  setContext((c) => {
                    const n = new Set(c);
                    n.delete(id);
                    return n;
                  });
                }}
                onSend={send}
                onEscape={() => {}}
              />
            )}
          </MapCanvas>
        </div>
        {panelOpen && (
          <aside className="grid min-h-0 grid-rows-[40px_minmax(0,1fr)] overflow-hidden border-l border-line bg-panel max-[760px]:border-l-0 max-[760px]:border-t">
            <div role="tablist" className="flex items-stretch gap-1 border-b border-line px-2.5">
              {(
                [
                  ["inspect", "Inspect", 0, ""],
                  ["needs", "Needs you", needs?.count ?? 0, "bg-[var(--m-decision)] text-panel"],
                  ["timeline", "Timeline", unread, "bg-acc text-on-acc"],
                ] as [Tab, string, number, string][]
              ).map(([t, label, n, tone]) => (
                <button
                  key={t}
                  role="tab"
                  aria-selected={tab === t}
                  onClick={() => showTab(t)}
                  className={cn("flex items-center gap-1.5 border-b-2 border-transparent px-2.5 text-[12.5px] text-mut hover:text-tx", tab === t && "border-tx font-semibold text-tx")}
                >
                  {label}
                  {n > 0 && <span className={cn("inline-grid h-[18px] min-w-[18px] place-items-center rounded-full px-1 text-[11px] font-bold", tone)}>{n}</span>}
                </button>
              ))}
            </div>
            <div className="overflow-auto px-5 pb-12 pt-4">
              {tab === "inspect" && (
                <Inspector
                  key={node.id}
                  node={node}
                  tree={index}
                  scope={scope}
                  session={session}
                  connected={connected}
                  readOnly={readOnly}
                  stale={(data.stale ?? []).filter((s) => s.node === node.id)}
                  status={statusOf(node.id)}
                  actions={actions}
                  onSelect={select}
                  onDelete={(id) => void removeTopic(id)}
                  branchInputRef={branchRef}
                />
              )}
              {tab === "needs" && needs && <NeedsYou needs={needs} tree={index} actions={actions} readOnly={readOnly} onSelect={select} />}
              {tab === "timeline" && <Timeline feed={data.feed} session={session} tree={index} seen={seen.current} onSelect={select} />}
            </div>
          </aside>
        )}
      </div>
      <Palette open={paletteOpen} onClose={() => setPaletteOpen(false)} items={paletteItems} />
      <KeysDialog open={keysOpen} onClose={() => setKeysOpen(false)} />
      {toastText && (
        <div role="status" className="pointer-events-none fixed left-1/2 top-[60px] z-20 max-w-[80vw] -translate-x-1/2 rounded-md bg-tx px-3.5 py-2 text-[12.5px] text-bg shadow-lg">
          {toastText}
        </div>
      )}
    </main>
  );
}
