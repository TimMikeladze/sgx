/** `sgx mindmap`: the companion map from the shell (docs/companion.md §11). */
import { readFileSync, writeFileSync } from "node:fs";
import type { CliContext, Command } from "../cli.ts";
import type { Graph } from "../db/graph.ts";
import { parseFlags, withFreshGraph } from "../index/cli.ts";
import { exportMap, importMap, parseMap, serializeMap } from "./export.ts";
import type { MapStore, NodeKind } from "./map.ts";
import { listKind, renderTree, runMapAction, type MapArgs } from "./ops.ts";
import { loadMapFile, saveMapFile } from "./policy.ts";
import { tagOf, toMermaid } from "./render.ts";
import { openMap, openRepoMap, scopeKey } from "./scope.ts";
import { seedMap } from "./seed.ts";

export const MINDMAP_USAGE = `usage: sgx mindmap [view]                      the map as a tree (~changed / ~dangling mark stale anchors)
       sgx mindmap show <node>                  a node with its anchors, callers, tests
       sgx mindmap decisions|risks|tasks|ideas [--open]
       sgx mindmap needs                        what waits on you
       sgx mindmap add <label> [--parent <node>] [--kind k] [--note t] [--symbol s]… [--file f]… [--option o]…
       sgx mindmap update <node> [--label l] [--note t] [--status s] [--kind k] [--symbol s]… [--file f]…
       sgx mindmap decide <node> <option>
       sgx mindmap move <node> <parent> | rm <node> | focus <node>
       sgx mindmap freeze <node> [--ask] | unfreeze <node> | approve <node>
       sgx mindmap seed [--no-flow] [--no-docs] | mermaid
       sgx mindmap export [<file>] | import <file>   (import also reads mind-map-mod's .claude/codemap/map.json)
       sgx mindmap inbox | post <answer|steer|accept|reject> <text> [--node n] | ack <id>
       sgx mindmap events [--since <id>]
<node> is an id (n3), a unique label, or a path (Auth / Login).`;

const VALUED = ["--parent", "--kind", "--note", "--label", "--status", "--symbol", "--file", "--doc", "--concept", "--option", "--since", "--node", "--chosen"];

/** Every value of a repeatable flag, in order. */
function all(args: string[], name: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === name && args[i + 1] !== undefined) out.push(args[++i]!);
    else if (args[i]!.startsWith(`${name}=`)) out.push(args[i]!.slice(name.length + 1));
  }
  return out;
}

const KIND_LISTS: Record<string, NodeKind> = { decisions: "decision", risks: "risk", tasks: "task", ideas: "idea" };

async function run(ctx: CliContext, store: MapStore, graph: Graph | null): Promise<number> {
  const flags = parseFlags(ctx.args, VALUED);
  const [sub = "view", ...rest] = flags.positional;
  const v = (n: string) => flags.values.get(n);
  const actor = { by: "human" as const, agent: "cli" };
  const emit = (ok: boolean, text: string, json: unknown = { ok, text }) => {
    if (ctx.json) ctx.out(JSON.stringify(json));
    else if (ok) ctx.out(text);
    else console.error(`sgx mindmap: ${text}`);
    return ok ? 0 : 1;
  };
  const anchors = () => ({
    ...(all(ctx.args, "--symbol").length ? { symbols: all(ctx.args, "--symbol") } : {}),
    ...(all(ctx.args, "--file").length ? { files: all(ctx.args, "--file") } : {}),
    ...(all(ctx.args, "--doc").length ? { documents: all(ctx.args, "--doc") } : {}),
    ...(all(ctx.args, "--concept").length ? { concepts: all(ctx.args, "--concept") } : {}),
  });
  const act = async (args: MapArgs) => {
    const r = await runMapAction(store, graph, args, actor, graph?.root);
    return emit(r.ok, r.text, r);
  };

  switch (sub) {
    case "view":
    case "tree":
      return emit(true, renderTree(store), store.tree());
    case "show":
      return act({ action: "show", node: rest.join(" ") });
    case "needs": {
      const nodes = store.needsYou();
      const inbox = store.inbox().filter((i) => i.kind === "ask");
      const text = [...nodes.map((n) => `${tagOf(n)}${n.label} [${n.id}]${n.options.length ? ` {${n.options.map((o) => o.label).join(" | ")}}` : ""}`), ...inbox.map((i) => `[approve? ${i.node}] ${i.text}`)].join("\n") || "nothing waits on you";
      return emit(true, text, { nodes, asks: inbox });
    }
    case "decisions":
    case "risks":
    case "tasks":
    case "ideas": {
      const nodes = listKind(store, KIND_LISTS[sub]!, flags.bools.has("--open"));
      return emit(true, nodes.map((n) => `${tagOf(n)}${n.label} [${n.id}]${n.chosen ? ` → ${n.chosen}` : ""}${n.note ? ` — ${n.note}` : ""}`).join("\n") || `no ${sub}`, nodes);
    }
    case "add":
      return act({ action: "add", label: rest.join(" "), parent: v("--parent"), kind: v("--kind") as NodeKind | undefined, note: v("--note"), ...(all(ctx.args, "--option").length ? { options: all(ctx.args, "--option") } : {}), ...anchors() });
    case "update":
      return act({ action: "update", node: rest.join(" "), label: v("--label"), note: v("--note"), status: v("--status"), kind: v("--kind") as NodeKind | undefined, chosen: v("--chosen"), ...(all(ctx.args, "--option").length ? { options: all(ctx.args, "--option") } : {}), ...anchors() });
    case "decide":
      return act({ action: "decide", node: rest[0], chosen: rest.slice(1).join(" ") });
    case "move":
      return act({ action: "move", node: rest[0], parent: rest[1] ?? "root" });
    case "rm":
    case "remove":
      return act({ action: "remove", node: rest.join(" ") });
    case "focus":
      return act({ action: "focus", node: rest.join(" ") });
    case "freeze":
      return act({ action: "freeze", node: rest.join(" "), ask: flags.bools.has("--ask") });
    case "unfreeze":
      return act({ action: "unfreeze", node: rest.join(" ") });
    case "approve":
      return act({ action: "approve", node: rest.join(" ") });
    case "mermaid":
      return emit(true, toMermaid(store.tree()));
    case "seed": {
      if (!graph) return emit(false, "seed works on one repository's map");
      const r = seedMap(store, graph, { flow: !flags.bools.has("--no-flow"), docs: !flags.bools.has("--no-docs") });
      saveMapFile(store, graph.root);
      return emit(true, `seeded ${r.topics} topics, ${r.documents} documents, ${r.decisions} decisions · ${store.count()} nodes`, r);
    }
    case "export": {
      const text = serializeMap(exportMap(store));
      if (rest[0]) {
        writeFileSync(rest[0], text);
        return emit(true, `wrote ${rest[0]}`);
      }
      ctx.out(text.trimEnd());
      return 0;
    }
    case "import": {
      if (!rest[0]) return emit(false, "import needs a file");
      const r = importMap(store, parseMap(readFileSync(rest[0], "utf8")));
      if (graph) saveMapFile(store, graph.root);
      return emit(true, [`imported ${r.nodes} nodes`, ...r.skipped.map((s) => `  skipped ${s}`)].join("\n"), r);
    }
    case "inbox": {
      const items = store.inbox();
      return emit(true, items.map((i) => `#${i.id} [${i.kind}${i.node ? ` ${i.node}` : ""}] ${i.text}`).join("\n") || "inbox empty", items);
    }
    case "post": {
      const [kind, ...words] = rest;
      if (!kind || !["answer", "steer", "accept", "reject"].includes(kind) || words.length === 0) return emit(false, "post needs a kind (answer, steer, accept, reject) and text");
      const item = store.post(kind as "answer", words.join(" "), v("--node") ?? "");
      return emit(true, `queued #${item.id} for the agent`, item);
    }
    case "ack": {
      const id = Number(rest[0]);
      return emit(Number.isInteger(id) && store.ack(id), Number.isInteger(id) ? `acknowledged #${id}` : "ack needs an id");
    }
    case "events": {
      const events = store.events(Number(v("--since") ?? 0));
      return emit(true, events.map((e) => `${e.id} ${new Date(e.at).toISOString()} ${e.type} ${e.node} ${JSON.stringify(e.payload)}`).join("\n") || "no events", events);
    }
    default:
      console.error(MINDMAP_USAGE);
      return 2;
  }
}

export const mindmapCommand: Command = {
  summary: "the companion map: topics, decisions, ideas, risks, tasks anchored to code (view, add, decide, seed, …)",
  owner: "companion",
  ownScope: true,
  async run(ctx) {
    if (ctx.args[0] === "--help" || ctx.args[0] === "help") {
      ctx.out(MINDMAP_USAGE);
      return 0;
    }
    if (scopeKey("", ctx.scope) === "" && !ctx.scope.repo) {
      return withFreshGraph(ctx, (graph) => {
        const store = openRepoMap(graph);
        loadMapFile(store, graph.root);
        return run(ctx, store, graph);
      });
    }
    const opened = openMap(ctx.root, ctx.scope);
    try {
      return await run(ctx, opened.store, null);
    } finally {
      opened.close();
    }
  },
};
