import { readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import type { Graph } from "../db/graph.ts";
import { Sources } from "../render/symbols.ts";

export class LookupStale extends Error {
  constructor(readonly path?: string) { super("lookup-source-stale"); }
}
export function fileIdentity(path: string): string {
  try { const s = statSync(path); return `${s.dev}:${s.ino}`; } catch { return "missing"; }
}

/** Render the exact buffer whose hash was validated, even if the working file changes later. */
export class CheckedSources extends Sources {
  private checked = new Map<string, { text: string; buf: Buffer; lines: string[] }>();
  constructor(private graph: Graph) { super(graph.root); }
  override get(path: string) {
    const cached = this.checked.get(path);
    if (cached) return cached;
    if (isAbsolute(path) || path.split(/[\\/]/).includes("..")) throw new Error("lookup-path-outside-root");
    const indexed = this.graph.stmt<{ hash: string }, [string]>("SELECT hash FROM files WHERE path = ?").get(path);
    if (!indexed) throw new LookupStale(path);
    let real: string;
    let buf: Buffer;
    try {
      real = realpathSync(resolve(this.graph.root, path));
      const rel = relative(realpathSync(this.graph.root), real);
      if (isAbsolute(rel) || rel === ".." || rel.startsWith("../")) throw new Error("lookup-path-outside-root");
      buf = readFileSync(real);
    } catch (e) {
      if (e instanceof Error && e.message === "lookup-path-outside-root") throw e;
      throw new LookupStale(path);
    }
    if (Bun.hash(buf).toString(36) !== indexed.hash) throw new LookupStale(path);
    const text = buf.toString("utf8");
    const source = { text, buf, lines: text.split("\n") };
    this.checked.set(path, source);
    return source;
  }
}
