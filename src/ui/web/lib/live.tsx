import { useQueryClient } from "@tanstack/react-query";
import { createContext, useContext, useEffect, useState, type ReactNode } from "react";

interface Live {
  /** Latest epoch announced on the SSE stream (null before the first event). */
  epoch: number | null;
  connected: boolean;
}

const LiveContext = createContext<Live>({ epoch: null, connected: false });

/** Subscribes to `/api/events` and refetches every query on each new epoch. */
export function LiveProvider({ children }: { children: ReactNode }) {
  const queryClient = useQueryClient();
  const [live, setLive] = useState<Live>({ epoch: null, connected: false });

  useEffect(() => {
    const source = new EventSource("/api/events");
    let last: number | null = null;
    source.onopen = () => setLive((l) => ({ ...l, connected: true }));
    source.onerror = () => setLive((l) => ({ ...l, connected: false }));
    source.onmessage = (e) => {
      const { epoch } = JSON.parse(e.data) as { epoch: number; changed: number };
      setLive({ epoch, connected: true });
      if (last !== null && epoch !== last) void queryClient.invalidateQueries();
      last = epoch;
    };
    return () => source.close();
  }, [queryClient]);

  return <LiveContext value={live}>{children}</LiveContext>;
}

export const useLive = (): Live => useContext(LiveContext);
