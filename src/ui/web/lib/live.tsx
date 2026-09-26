import { useQueryClient } from "@tanstack/react-query";
import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { useRepo } from "./repo";

interface Live {
  /** Latest epoch announced on the SSE stream (null before the first event). */
  epoch: number | null;
  connected: boolean;
}

const LiveContext = createContext<Live>({ epoch: null, connected: false });

/**
 * Subscribes to `/api/events` and refetches every query on each new epoch.
 * Every served repository
 * streams on the one connection, so events for the repositories the screens are not showing are
 * dropped here rather than refetching the whole UI.
 */
export function LiveProvider({ children }: { children: ReactNode }) {
  const queryClient = useQueryClient();
  const repo = useRepo();
  const [live, setLive] = useState<Live>({ epoch: null, connected: false });

  useEffect(() => {
    const source = new EventSource(`/api/events${repo ? `?repo=${encodeURIComponent(repo)}` : ""}`);
    let last: number | null = null;
    source.onopen = () => setLive((l) => ({ ...l, connected: true }));
    source.onerror = () => setLive((l) => ({ ...l, connected: false }));
    source.onmessage = (e) => {
      const data = JSON.parse(e.data) as { repo?: string; epoch: number; changed: number };
      if (repo && data.repo && data.repo !== repo) return;
      setLive({ epoch: data.epoch, connected: true });
      if (last !== null && data.epoch !== last) void queryClient.invalidateQueries();
      last = data.epoch;
    };
    return () => source.close();
  }, [queryClient, repo]);

  return <LiveContext value={live}>{children}</LiveContext>;
}

export const useLive = (): Live => useContext(LiveContext);
