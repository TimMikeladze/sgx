import type { Command } from "../cli.ts";
import { lookupSymbol } from "../index/handles.ts";
import { parseFlags, withFreshGraph } from "../index/cli.ts";
import { DEFAULT_MAP_BUDGET, repoMap } from "./map.ts";
import { outline } from "./outline.ts";
import { childrenOf, loadFileSyms, loadSymsById, renderSymbol, Sources, type Level } from "./symbols.ts";
import { estimateTokens } from "./tokens.ts";

/** A positive integer from a `--flag <n>` value, or a message naming the flag. */
export function intFlag(command: string, name: string, raw: string | undefined, fallback: number, min = 1): number | string {
  if (raw === undefined) return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n >= min ? n : `cairn ${command}: ${name} needs an integer >= ${min}`;
}

export const outlineCommand: Command = {
  summary: "skeleton of a file or directory",
  owner: "T4",
  run(ctx) {
    const flags = parseFlags(ctx.args);
    const target = flags.positional[0];
    if (!target) {
      console.error("cairn outline: needs a file or directory, e.g. `cairn outline src/auth/login.ts`");
      return 2;
    }
    return withFreshGraph(ctx, (graph) => {
      const result = outline(graph, target);
      if (!result) {
        console.error(`cairn outline: nothing indexed at '${target}'`);
        return 1;
      }
      ctx.out(ctx.json ? JSON.stringify(result) : result.text);
      return 0;
    });
  },
};

export const showCommand: Command = {
  summary: "full source of symbols by handle",
  owner: "T4",
  run(ctx) {
    const flags = parseFlags(ctx.args, ["--level"]);
    if (flags.positional.length === 0) {
      console.error("cairn show: needs a handle, `path#name` or unique name, e.g. `cairn show @k3f9a`");
      return 2;
    }
    const level = intFlag("show", "--level", flags.values.get("--level"), 3, 0);
    if (typeof level === "string" || level > 3) {
      console.error(typeof level === "string" ? level : "cairn show: --level is 0, 1, 2 or 3");
      return 2;
    }
    return withFreshGraph(ctx, (graph) => {
      const sources = new Sources(graph.root);
      const blocks: { handle: string; kind: string; path: string; startLine: number; endLine: number; level: number; tokens: number; text: string }[] = [];
      let status = 0;
      for (const ref of flags.positional) {
        const found = lookupSymbol(graph, ref);
        if ("none" in found) {
          console.error(`cairn show: no symbol matches '${ref}'`);
          status = 1;
          continue;
        }
        if ("candidates" in found) {
          console.error(`cairn show: '${ref}' is ambiguous; use a handle:\n${found.candidates.map((c) => `  ${c.handle} ${c.path}:${c.start_line}`).join("\n")}`);
          status = 1;
          continue;
        }
        const [sym] = loadSymsById(graph, [found.symbol.id]);
        if (!sym) continue;
        const kids = level === 2 ? childrenOf(loadFileSyms(graph, sym.fileId)) : new Map();
        const text = renderSymbol(sym, level as Level, sources, kids, { location: "path", lines: flags.bools.has("--lines") });
        blocks.push({ handle: sym.handle, kind: sym.kind, path: sym.path, startLine: sym.startLine, endLine: sym.endLine, level, tokens: estimateTokens(text), text });
      }
      if (blocks.length > 0) ctx.out(ctx.json ? JSON.stringify(blocks) : blocks.map((b) => b.text).join("\n\n"));
      return status;
    });
  },
};

export const mapCommand: Command = {
  summary: "budgeted repo map",
  owner: "T4",
  run(ctx) {
    const flags = parseFlags(ctx.args, ["--budget"]);
    const budget = intFlag("map", "--budget", flags.values.get("--budget"), DEFAULT_MAP_BUDGET);
    if (typeof budget === "string") {
      console.error(budget);
      return 2;
    }
    return withFreshGraph(ctx, (graph) => {
      const map = repoMap(graph, { budget });
      ctx.out(ctx.json ? JSON.stringify(map) : map.text);
      return 0;
    });
  },
};
