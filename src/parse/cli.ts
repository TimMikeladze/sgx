import { readdirSync, statSync } from "node:fs";
import { PULSE_FRAMES, withSpinner } from "../render/term.ts";
import { join, relative, resolve } from "node:path";
import type { CliContext, Command } from "../cli.ts";
import { INLINE_BELOW, ParsePool, defaultWorkerCount, parseFiles } from "./pool.ts";
import type { ParseRequest } from "./types.ts";

const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build", ".sgx", "vendor", "target"]);

function collect(root: string, target: string, out: ParseRequest[]): void {
  const abs = resolve(root, target);
  let st;
  try {
    st = statSync(abs);
  } catch {
    out.push({ path: relative(root, abs) || target, absPath: abs });
    return;
  }
  if (!st.isDirectory()) {
    out.push({ path: relative(root, abs), absPath: abs });
    return;
  }
  for (const e of readdirSync(abs, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name)) collect(root, join(abs, e.name), out);
    } else if (e.isFile()) out.push({ path: relative(root, join(abs, e.name)), absPath: join(abs, e.name) });
  }
}

/**
 * Developer command (not in the help table): parse files or directories and print
 * the extraction summary. `--pool` forces the worker pool, `--workers <n>` sizes it.
 */
export const parseCommand: Command = {
  summary: "parse files and print extraction counts (developer tool)",
  owner: "T2",
  async run(ctx: CliContext) {
    let forcePool = false;
    let workers = defaultWorkerCount();
    const targets: string[] = [];
    for (let i = 0; i < ctx.args.length; i++) {
      const a = ctx.args[i]!;
      if (a === "--pool") forcePool = true;
      else if (a === "--workers") workers = Math.max(1, Number(ctx.args[++i]) || workers);
      else targets.push(a);
    }
    const requests: ParseRequest[] = [];
    for (const t of targets.length ? targets : ["."]) collect(ctx.root, t, requests);
    const usePool = forcePool || requests.length >= INLINE_BELOW;
    const started = performance.now();
    const pool = usePool ? new ParsePool(workers) : undefined;
    let results;
    let failures = 0;
    try {
      results = await withSpinner(`parsing ${requests.length} ${requests.length === 1 ? "file" : "files"}`, () => parseFiles(requests, pool ? { pool } : {}), requests.length >= INLINE_BELOW ? { frames: PULSE_FRAMES } : {});
      failures = pool?.failures ?? 0;
    } finally {
      pool?.close();
    }
    const ms = Math.round(performance.now() - started);
    if (ctx.json) {
      ctx.out(JSON.stringify(results));
      return failures > 0 ? 1 : 0;
    }
    for (const r of results) {
      const state = r.status === "skipped" ? `skipped (${r.skipped})` : r.status;
      ctx.out(`${r.path}  ${r.lang ?? "-"}  ${state}  symbols=${r.symbols.length} refs=${r.refs.length} imports=${r.imports.length} tests=${r.tests.length}`);
    }
    ctx.out(`parsed ${results.length} files in ${ms} ms via ${usePool ? `worker pool (${workers} workers)` : "inline"}`);
    if (failures > 0) {
      console.error(`sgx parse: ${failures} worker(s) crashed; their files were parsed inline`);
      return 1;
    }
    return 0;
  },
};
