import type { Command } from "../cli.ts";
import { withSpinner } from "../render/term.ts";
import { openGraph } from "../db/graph.ts";
import { parseFlags, renderIndexResult, withFreshGraph } from "../index/cli.ts";
import { indexRepo } from "../index/indexer.ts";
import { lookupSymbol } from "../index/handles.ts";
import { changeBatch, renderChange } from "./feed.ts";
import { addNote, editNote, listNotes, removeNote, renderNote } from "./notes.ts";
import { DEFAULT_SYNC_EVERY_MS, startWatcher } from "./watcher.ts";
import { parseTtl } from "../sources/store.ts";
import { renderSync } from "../sources/cli.ts";
import { federatedChanges } from "../workspace/federate.ts";
import { renderFederatedChanges } from "../workspace/render.ts";
import { ENRICH_DEBOUNCE_MS, maybeAutoEnrich } from "../semantic/auto.ts";

export const watchCommand: Command = {
  summary: "keep the graph current while files change (--sync-sources refreshes due sources; --enrich judges pending symbols)",
  owner: "T6",
  async run(ctx) {
    const flags = parseFlags(ctx.args, ["--sync-every"]);
    const syncSources = flags.bools.has("--sync-sources");
    const everyText = flags.values.get("--sync-every");
    const every = everyText === undefined ? DEFAULT_SYNC_EVERY_MS : (parseTtl(everyText) ?? 0) * 1000;
    if (every <= 0) {
      console.error("sgx watch: --sync-every takes 90s, 15m, 12h, 7d or 2w");
      return 2;
    }
    if (everyText !== undefined && !syncSources) {
      console.error("sgx watch: --sync-every needs --sync-sources");
      return 2;
    }
    const graph = openGraph(ctx.root);
    const initial = await withSpinner("indexing before watching", () => indexRepo(graph));
    // Register the filesystem hooks and the subscriber *before* announcing readiness. Anything
    // watching this output — a test, a script, an editor — writes the moment it sees `ready`, and
    // an edit landing between the two is an edit the watcher never sees.
    const watcher = startWatcher(graph, {
      ...(syncSources ? { syncSources, syncEveryMs: every } : {}),
      onSourceSync: (results) => ctx.out(ctx.json ? JSON.stringify({ event: "sources", results }) : renderSync(results)),
    });
    watcher.feed.subscribe((e) => {
      if (ctx.json) ctx.out(JSON.stringify({ event: "epoch", ...e }));
      else ctx.out([`epoch ${e.epoch} · ${e.changed} file${e.changed === 1 ? "" : "s"} changed`, ...e.changes.map(renderChange), ...(e.omitted ? [`… ${e.omitted} older changes omitted; use sgx changes --since ${e.epoch - 1} --limit ${e.changes.length + e.omitted}`] : [])].join("\n"));
      considerAutoEnrich();
    });
    // Auto-enrichment rides on settled epochs, not on the watcher's own loop: a burst of edits is
    // one pass, ten seconds after the last one commits. Config-gated unless --enrich forces it.
    const enrichForced = flags.bools.has("--enrich");
    let enrichTimer: ReturnType<typeof setTimeout> | undefined;
    function considerAutoEnrich(): void {
      clearTimeout(enrichTimer);
      enrichTimer = setTimeout(() => {
        enrichTimer = undefined;
        maybeAutoEnrich(ctx.root, graph, {
          ...(enrichForced ? { force: true } : {}),
          announce: ({ pending, log }) =>
            ctx.out(ctx.json ? JSON.stringify({ event: "auto-enrich", pending, log }) : `auto-enriching ${pending} symbol${pending === 1 ? "" : "s"} in the background · log: ${log}`),
        });
      }, ENRICH_DEBOUNCE_MS);
      enrichTimer.unref?.();
    }
    considerAutoEnrich();
    const note = syncSources ? ` · syncing due sources every ${everyText ?? "15m"}` : "";
    ctx.out(ctx.json ? JSON.stringify({ event: "ready", syncSources, ...initial }) : `watching ${ctx.root} · ${renderIndexResult(initial)}${note}`);
    await new Promise<void>((resolve) => {
      process.once("SIGINT", resolve);
      process.once("SIGTERM", resolve);
    });
    await watcher.stop();
    clearTimeout(enrichTimer);
    graph.close();
    return 0;
  },
};

export const changesCommand: Command = {
  summary: "change feed since an epoch",
  owner: "T6",
  run(ctx) {
    const flags = parseFlags(ctx.args, ["--since", "--limit"]);
    const since = flags.values.has("--since") ? Number(flags.values.get("--since")) : 0;
    const limit = flags.values.has("--limit") ? Number(flags.values.get("--limit")) : 500;
    if (!Number.isInteger(since) || since < 0) {
      console.error("sgx changes: --since needs an epoch number (0 or more)");
      return 2;
    }
    if (!Number.isInteger(limit) || limit < 1) {
      console.error("sgx changes: --limit needs a positive integer");
      return 2;
    }
    return withFreshGraph(ctx, (graph) => {
      const batch = changeBatch(graph, since, limit);
      ctx.out(ctx.json ? JSON.stringify({ since, epoch: batch.epoch, changes: batch.rows, omitted: batch.omitted }) : batch.text);
      return 0;
    });
  },
  federated(ctx, scope) {
    const limit = Number(parseFlags(ctx.args, ["--since", "--limit"]).values.get("--limit") ?? 200);
    if (!Number.isInteger(limit) || limit < 1) {
      console.error("sgx changes: --limit needs a positive integer");
      return 2;
    }
    const rows = federatedChanges(scope, limit);
    ctx.out(ctx.json ? JSON.stringify({ workspace: scope.workspace, changes: rows }) : renderFederatedChanges(rows));
    return 0;
  },
};

/** `note list` prints ids as `#3`; accept them pasted back as-is. */
function noteId(arg: string | undefined): number | undefined {
  const raw = arg?.replace(/^#/, "");
  const id = raw === undefined || raw === "" ? NaN : Number(raw);
  return Number.isInteger(id) && id >= 1 ? id : undefined;
}

const NOTE_USAGE = "usage: sgx note add <handle|path#name|name> <text…> [--author <name>] | list [<handle>] [--stale] | edit <id> <text…> | rm <id>";

export const noteCommand: Command = {
  summary: "attach a note to a symbol (add, list, rm)",
  owner: "T6",
  run(ctx) {
    const flags = parseFlags(ctx.args, ["--author"]);
    const [action, ...rest] = flags.positional;
    if (action === "add") {
      const [ref, ...words] = rest;
      // A trailing `--author` with nothing after it would otherwise save the note unattributed without a word.
      if (flags.values.has("--author") && !flags.values.get("--author")!.trim()) {
        console.error(`sgx note add: --author needs a name\n${NOTE_USAGE}`);
        return 2;
      }
      if (!ref || words.length === 0) {
        console.error(`sgx note add: needs a symbol and the note text\n${NOTE_USAGE}`);
        return 2;
      }
      return withFreshGraph(ctx, (graph) => {
        const r = addNote(graph, ref, words.join(" "), flags.values.get("--author") ?? "");
        if ("none" in r) {
          console.error(`sgx note: no symbol matches '${ref}'`);
          return 1;
        }
        if ("candidates" in r) {
          console.error(`sgx note: '${ref}' is ambiguous; use a handle:\n${r.candidates.map((c) => `  ${c.handle} ${c.path}:${c.start_line}`).join("\n")}`);
          return 1;
        }
        if ("empty" in r) {
          console.error("sgx note add: the note text is empty");
          return 2;
        }
        ctx.out(ctx.json ? JSON.stringify(r.note) : renderNote(r.note));
        return 0;
      });
    }
    if (action === "list" || action === "ls") {
      const ref = rest[0];
      return withFreshGraph(ctx, (graph) => {
        let handle: string | undefined;
        if (ref !== undefined) {
          const found = lookupSymbol(graph, ref);
          if ("none" in found) {
            console.error(`sgx note: no symbol matches '${ref}'`);
            return 1;
          }
          if ("candidates" in found) {
            console.error(`sgx note: '${ref}' is ambiguous; use a handle:\n${found.candidates.map((c) => `  ${c.handle} ${c.path}:${c.start_line}`).join("\n")}`);
            return 1;
          }
          handle = found.symbol.handle;
        }
        const stale = flags.bools.has("--stale");
        const notes = listNotes(graph, handle).filter((n) => !stale || n.stale);
        ctx.out(ctx.json ? JSON.stringify(notes) : notes.length === 0 ? (stale ? "no stale notes" : "no notes") : notes.map(renderNote).join("\n"));
        return 0;
      });
    }
    if (action === "edit") {
      const [rawId, ...words] = rest;
      const id = noteId(rawId);
      if (id === undefined) {
        console.error(rawId === undefined ? `sgx note edit: needs a note id and the new text\n${NOTE_USAGE}` : `sgx note edit: '${rawId}' is not a note id — ids are the #n from \`sgx note list\``);
        return 2;
      }
      if (words.length === 0) {
        console.error(`sgx note edit: needs the new text\n${NOTE_USAGE}`);
        return 2;
      }
      return withFreshGraph(ctx, (graph) => {
        const r = editNote(graph, id, words.join(" "));
        if ("empty" in r) {
          console.error("sgx note edit: the note text is empty");
          return 2;
        }
        if ("none" in r) {
          console.error(`sgx note edit: no note #${id}`);
          return 1;
        }
        ctx.out(ctx.json ? JSON.stringify(r.note) : renderNote(r.note));
        return 0;
      });
    }
    if (action === "rm" || action === "remove") {
      const id = noteId(rest[0]);
      if (id === undefined) {
        console.error(rest[0] === undefined ? `sgx note rm: needs a note id\n${NOTE_USAGE}` : `sgx note rm: '${rest[0]}' is not a note id — ids are the #n from \`sgx note list\``);
        return 2;
      }
      const graph = openGraph(ctx.root);
      try {
        const removed = removeNote(graph, id);
        if (!removed) {
          console.error(`sgx note rm: no note #${id}`);
          return 1;
        }
        ctx.out(ctx.json ? JSON.stringify({ removed: id }) : `removed note #${id}`);
        return 0;
      } finally {
        graph.close();
      }
    }
    console.error(NOTE_USAGE);
    return 2;
  },
};
