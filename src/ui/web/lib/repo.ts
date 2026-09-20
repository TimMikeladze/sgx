/**
 * Which repository the screens are about. The server serves a scope of repositories and takes
 * `?repo=<slug>` on every call; this is the one place the client decides what to send.
 */
import { useSyncExternalStore } from "react";

const KEY = "sgx.repo";

const read = (): string => {
  try {
    return localStorage.getItem(KEY) ?? "";
  } catch {
    return "";
  }
};

let current = read();
const listeners = new Set<() => void>();

/** Empty means "whichever the server serves first". */
export const currentRepo = (): string => current;

export function setCurrentRepo(slug: string): void {
  current = slug;
  try {
    if (slug) localStorage.setItem(KEY, slug);
    else localStorage.removeItem(KEY);
  } catch {}
  for (const fn of [...listeners]) fn();
}

function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}

export const useRepo = (): string => useSyncExternalStore(subscribe, currentRepo, currentRepo);
