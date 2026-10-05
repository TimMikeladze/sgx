/** Text forms of a map: ASCII tree for people, outline for prompts, Mermaid for docs. */
import type { MapNode, NodeKind } from "./map.ts";
import type { StaleAnchor } from "./stale.ts";

const GLYPH: Record<NodeKind, string> = { topic: "", decision: "◆ ", idea: "✦ ", risk: "⚠ ", task: "☐ " };

/** `[decision·open]` for typed nodes, `[suggested]` for unkept suggestions, empty for topics. */
export function tagOf(n: MapNode): string {
  const flags = n.flags.filter((f) => f !== "suggested").map((f) => `{${f}}`).join("");
  if (n.flags.includes("suggested")) return `[suggested] ${flags}`;
  const kind = n.kind === "topic" ? "" : `[${n.kind}${n.status ? `·${n.status}` : ""}] `;
  return `${kind}${flags ? `${flags} ` : ""}`;
}

/** `├──` tree. Stale anchors mark their node with `~changed` / `~dangling`. */
export function toAscii(root: MapNode, opts: { notes?: boolean; stale?: StaleAnchor[] } = {}): string {
  const stale = new Map((opts.stale ?? []).map((s) => [s.node, s.state] as const));
  const lines = [root.label];
  const walk = (node: MapNode, prefix: string) => {
    node.children.forEach((c, i) => {
      const last = i === node.children.length - 1;
      const note = opts.notes !== false && c.note ? ` — ${c.note}` : "";
      const mark = stale.has(c.id) ? ` ~${stale.get(c.id)}` : "";
      const flags = c.flags.filter((f) => f !== "suggested").map((f) => ` {${f}}`).join("");
      lines.push(`${prefix}${last ? "└── " : "├── "}${GLYPH[c.kind]}${c.label}${flags}${mark}${note}`);
      walk(c, prefix + (last ? "    " : "│   "));
    });
  };
  walk(root, "");
  return lines.join("\n");
}

/**
 * Indented outline with ids, options and anchor counts, for prompts and the MCP tool. Stops adding
 * lines at `maxChars` (≈ 4 chars per token) and says how many nodes were left out.
 */
export function toOutline(root: MapNode, maxChars = Infinity): string {
  const lines: string[] = [];
  let used = 0;
  let omitted = 0;
  const walk = (node: MapNode, depth: number) => {
    for (const c of node.children) {
      const options = c.options.length ? ` {options: ${c.options.map((o) => o.label).join(" | ")}}` : "";
      const chosen = c.chosen ? ` {chosen: ${c.chosen}}` : "";
      const anchors = c.anchors.length ? ` (${c.anchors.length} anchor${c.anchors.length === 1 ? "" : "s"})` : "";
      const line = `${"  ".repeat(depth)}- ${tagOf(c)}${c.label} [${c.id}]${c.note ? `: ${c.note}` : ""}${options}${chosen}${anchors}`;
      if (used + line.length + 1 > maxChars) omitted++;
      else {
        lines.push(line);
        used += line.length + 1;
      }
      walk(c, depth + 1);
    }
  };
  walk(root, 0);
  if (omitted) lines.push(`… ${omitted} more node${omitted === 1 ? "" : "s"} (sgx map for all)`);
  return lines.join("\n");
}

const mermaidText = (s: string) => s.replace(/[()[\]{}"]/g, " ").replace(/\s+/g, " ").trim() || "?";

export function toMermaid(root: MapNode): string {
  const lines = ["mindmap", `  root((${mermaidText(root.label)}))`];
  const walk = (node: MapNode, depth: number) => {
    for (const c of node.children) {
      lines.push(`${"  ".repeat(depth + 2)}${mermaidText(c.label)}`);
      walk(c, depth + 1);
    }
  };
  walk(root, 0);
  return lines.join("\n");
}
