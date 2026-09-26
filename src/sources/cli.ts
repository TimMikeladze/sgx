/**
 * `sgx source add|list|show|sync|rm` — the only commands in sgx that touch the network.
 *
 * Everything else reads the mirror, so `check`, `context`, `find` and the hooks stay offline even
 * when a source is unreachable (docs/remote-sources.md §Refresh).
 */
import { relative } from "node:path";
import { PULSE_FRAMES, withSpinner } from "../render/term.ts";
import type { CliContext, Command } from "../cli.ts";
import { documentCovers } from "../analysis/documents.ts";
import type { Graph } from "../db/graph.ts";
import { parseFlags, withFreshGraph } from "../index/cli.ts";
import { plural } from "../render/tokens.ts";
import { formatTtl, getSource, listSources, parseTtl, prefixOf, type SourceRow, type SourceSpec } from "./store.ts";
import { addSource, dropSource, syncAll, type SyncResult } from "./sync.ts";

const SUBS = ["list", "add", "show", "sync", "rm"] as const;
type Sub = (typeof SUBS)[number];

const ago = (ts: number): string => {
  if (ts === 0) return "never";
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
};

const kb = (bytes: number): string => (bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`);

/** Past its TTL, and therefore worth a sync; a source without a TTL is never due on its own. */
export const isDue = (row: SourceRow, now = Date.now()): boolean => row.ttl !== undefined && now - row.fetchedTs >= row.ttl * 1000;

export function renderList(rows: SourceRow[]): string {
  if (rows.length === 0) return "no sources — `sgx source add <uri> --covers <glob>`";
  const lines = rows.map((r) => {
    const flags = [r.trust, `ttl ${formatTtl(r.ttl)}`, isDue(r) ? "due" : ""].filter(Boolean).join(" · ");
    const state = r.status === "ok" ? `${plural(r.files, "file")} · ${kb(r.bytes)}` : `${r.status}: ${r.error}`;
    return `${r.name}  ${r.uri}\n  ${state} · synced ${ago(r.fetchedTs)} · ${flags}${r.covers.length > 0 ? `\n  covers ${r.covers.join(", ")}` : ""}`;
  });
  return [`${plural(rows.length, "source")}`, "", ...lines].join("\n");
}

export function renderSync(rows: SyncResult[]): string {
  if (rows.length === 0) return "nothing to sync";
  return rows
    .map((r) =>
      r.status === "failed"
        ? `${r.name}: failed — ${r.error} (the mirror still answers)`
        : r.status === "skipped"
          ? `${r.name}: skipped — out of time this run`
          : `${r.name}: ${r.status} · ${plural(r.files, "file")} · ${kb(r.bytes)}`,
    )
    .join("\n");
}

/** Whether a run is worth telling anyone about: something changed, or something went wrong. */
export const worthReporting = (rows: SyncResult[]): boolean => rows.some((r) => r.status === "fetched" || r.status === "failed");

function renderShow(graph: Graph, row: SourceRow): string {
  const files = graph
    .stmt<{ path: string; loc: number }, [string]>("SELECT path, loc FROM files WHERE path LIKE ? || '%' ORDER BY path")
    .all(prefixOf(row.name));
  const covered = new Set<string>();
  for (const f of files) for (const c of documentCovers(graph, f.path)) covered.add(c.covered);
  return [
    `${row.name} · ${row.uri}`,
    `${row.trust} · ${row.kind} · ttl ${formatTtl(row.ttl)} · synced ${ago(row.fetchedTs)}${row.changedTs > 0 ? ` · changed ${ago(row.changedTs)}` : ""}`,
    row.status === "ok" ? `${plural(files.length, "file")} · ${kb(row.bytes)}` : `${row.status}: ${row.error}`,
    "",
    ...files.map((f) => `  ${f.path} · ${plural(f.loc, "line")}`),
    ...(covered.size > 0 ? ["", `covers ${[...covered].sort().join(", ")}`] : row.covers.length > 0 ? ["", `covers ${row.covers.join(", ")} (no file matches yet)`] : []),
  ].join("\n");
}

/** `--as` when given, else the last meaningful path segment of the URI. */
export function nameFor(uri: string, given: string | undefined): string {
  if (given !== undefined && given !== "") return given;
  const withoutScheme = uri.replace(/^[a-z+]+:\/\//i, "");
  const parts = withoutScheme.split(/[/?#]/).filter((p) => p !== "" && p !== ".");
  const last = parts.pop() ?? "source";
  const base = last.replace(/\.[^.]+$/, "") || parts.pop() || "source";
  const clean = base.replace(/[^\w.-]/g, "-").replace(/^-+|-+$/g, "");
  return clean === "" ? "source" : clean;
}

export const sourceCommand: Command = {
  summary: "remote sources: list, add, show, sync (--stale --deadline --quiet), rm",
  owner: "T18",
  run(ctx: CliContext) {
    const flags = parseFlags(ctx.args, ["--as", "--covers", "--ttl", "--deadline"]);
    const sub = (flags.positional[0] ?? "list") as Sub;
    if (!SUBS.includes(sub)) {
      console.error(`sgx source: unknown subcommand '${sub}' (${SUBS.join(", ")})`);
      return 2;
    }
    return withFreshGraph(ctx, async (graph) => {
      const emit = (data: unknown, text: string) => ctx.out(ctx.json ? JSON.stringify(data) : text);
      switch (sub) {
        case "list": {
          const rows = listSources(graph);
          emit(rows, renderList(rows));
          return 0;
        }
        case "add": {
          const uri = flags.positional[1];
          if (uri === undefined) {
            console.error("sgx source add: needs a uri (https://… or a path)");
            return 2;
          }
          const ttlText = flags.values.get("--ttl");
          const ttl = parseTtl(ttlText);
          if (ttlText !== undefined && ttl === undefined) {
            console.error("sgx source add: --ttl takes 90s, 30m, 12h, 7d or 2w");
            return 2;
          }
          const spec: SourceSpec = {
            name: nameFor(uri, flags.values.get("--as")),
            uri: uri.startsWith("http") || uri.startsWith("file://") || uri.startsWith("git+") ? uri : relative(graph.root, uri.startsWith("/") ? uri : `${graph.root}/${uri}`) || uri,
            covers: (flags.values.get("--covers") ?? "").split(",").map((c) => c.trim()).filter(Boolean),
            ttl,
          };
          if (!/^[\w.-]+$/.test(spec.name)) {
            console.error(`sgx source add: '${spec.name}' is not a usable name; pass --as`);
            return 2;
          }
          const result = await withSpinner(`fetching ${spec.name}`, () => addSource(graph, spec));
          emit(result, renderSync([result]));
          return result.status === "failed" ? 1 : 0;
        }
        case "show": {
          const name = flags.positional[1];
          const row = name === undefined ? undefined : getSource(graph, name);
          if (!row) {
            console.error(`sgx source show: no source '${name ?? ""}' — \`sgx source list\``);
            return 1;
          }
          emit(row, renderShow(graph, row));
          return 0;
        }
        case "sync": {
          const deadlineText = flags.values.get("--deadline");
          const deadline = deadlineText === undefined ? undefined : parseTtl(deadlineText);
          if (deadlineText !== undefined && (deadline === undefined || deadline <= 0)) {
            console.error("sgx source sync: --deadline takes seconds, or 90s, 5m, 1h");
            return 2;
          }
          const rows = await withSpinner(
            flags.positional[1] ? `syncing ${flags.positional[1]}` : "syncing remote sources",
            () =>
              syncAll(graph, {
                name: flags.positional[1],
                force: flags.bools.has("--force"),
                stale: flags.bools.has("--stale"),
                ...(deadline === undefined ? {} : { deadlineMs: deadline * 1000 }),
              }),
            { frames: PULSE_FRAMES },
          );
          // A named source that isn't in the manifest is a typo, not "nothing to sync".
          const named = flags.positional[1];
          if (named !== undefined && !getSource(graph, named)) {
            console.error(`sgx source sync: no source '${named}' — \`sgx source list\``);
            return 1;
          }
          // `--quiet` is for hooks and cron: say nothing unless something changed or broke.
          if (flags.bools.has("--quiet") && !worthReporting(rows)) return 0;
          emit(rows, renderSync(rows));
          return rows.some((r) => r.status === "failed") ? 1 : 0;
        }
        case "rm": {
          const name = flags.positional[1];
          if (name === undefined) {
            console.error("sgx source rm: needs a name");
            return 2;
          }
          const gone = await dropSource(graph, name);
          if (!gone) {
            console.error(`sgx source rm: no source '${name}'`);
            return 1;
          }
          emit({ removed: name }, `removed ${name}`);
          return 0;
        }
      }
    });
  },
};
