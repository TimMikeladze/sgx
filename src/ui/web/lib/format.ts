export const fmt = (n: number): string => n.toLocaleString("en-US");

/** `1.9k`, `12k`, `1.2M`: compact counts for tile suffixes and estimates. */
export function compact(n: number): string {
  if (n < 1000) return String(n);
  if (n < 1_000_000) return n < 10_000 ? `${(n / 1000).toFixed(1)}k` : `${Math.round(n / 1000)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}

export function bytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

export function ago(ts: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - ts) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}

export function clock(ts: number): string {
  return ts === 0 ? "" : new Date(ts).toTimeString().slice(0, 8);
}

/** Split `src/a/b.ts` into directory (with trailing slash) and file name. */
export function splitPath(path: string): { dir: string; file: string } {
  const i = path.lastIndexOf("/");
  return { dir: path.slice(0, i + 1), file: path.slice(i + 1) };
}
