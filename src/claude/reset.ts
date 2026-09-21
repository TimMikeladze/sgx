/**
 * `sgx init --reset`: take sgx's own wiring out of an agent's configuration so the merge that
 * follows writes it fresh. `init` alone never overwrites an existing sgx entry, so after an upgrade,
 * a move of the checkout or a change of mode, a reset is how stale commands go. Only sgx's
 * entries are touched: a hook, server or block that does not run sgx is left as it is.
 */
import { FX_END, FX_START } from "./fx.ts";
import type { Json } from "./init.ts";

/** A command that runs sgx: the compiled binary, or bun on this checkout's entry. */
const RUNS_SGX = /sgx|cli\.ts/;

const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

/** Remove every sgx hook from Claude Code settings data; an entry left with no hooks goes too. */
export function stripClaudeHooks(config: Json): number {
  const hooks = config.hooks;
  if (!isObject(hooks)) return 0;
  let removed = 0;
  for (const [event, list] of Object.entries(hooks)) {
    if (!Array.isArray(list)) continue;
    const kept = list.flatMap((entry) => {
      if (!isObject(entry) || !Array.isArray(entry.hooks)) return [entry];
      const inner = entry.hooks.filter((h) => !(isObject(h) && typeof h.command === "string" && RUNS_SGX.test(h.command)));
      removed += entry.hooks.length - inner.length;
      return inner.length === 0 ? [] : [{ ...entry, hooks: inner }];
    });
    if (kept.length === 0) delete hooks[event];
    else hooks[event] = kept;
  }
  return removed;
}

/** Remove the `sgx` server from `.mcp.json`-shaped data (`mcpServers`) or opencode's (`mcp`). */
export function stripServer(config: Json, key: "mcpServers" | "mcp" = "mcpServers"): number {
  const servers = config[key];
  if (!isObject(servers) || !("sgx" in servers)) return 0;
  delete servers.sgx;
  return 1;
}

/** Remove the sgx block (between its markers) from AGENTS.md text. */
export function stripAgentsBlock(text: string): { text: string; removed: number } {
  const start = text.indexOf(FX_START);
  const end = text.indexOf(FX_END, start);
  if (start < 0 || end < 0) return { text, removed: 0 };
  const rest = `${text.slice(0, start).replace(/\s*$/, "")}\n\n${text.slice(end + FX_END.length).replace(/^\s*/, "")}`.trim();
  return { text: rest ? `${rest}\n` : "", removed: 1 };
}

/**
 * Remove sgx's tables from a Codex config.toml: `[mcp_servers.sgx]` and each `[[hooks.<Event>]]`
 * whose `[[hooks.<Event>.hooks]]` runs sgx. Tables are cut at their headers; nothing else is parsed.
 */
export function stripCodex(toml: string): { toml: string; removed: number } {
  const sections: { header: string; body: string[] }[] = [{ header: "", body: [] }];
  for (const line of toml.split("\n")) {
    if (/^\s*\[/.test(line)) sections.push({ header: line.trim(), body: [] });
    else sections.at(-1)!.body.push(line);
  }
  const out: typeof sections = [];
  let removed = 0;
  for (let i = 0; i < sections.length; i++) {
    const s = sections[i]!;
    if (/^\[mcp_servers\.sgx(\.|\])/.test(s.header)) {
      removed++;
      continue;
    }
    const event = /^\[\[hooks\.(\w+)\]\]$/.exec(s.header)?.[1];
    if (event) {
      // The event table and the command tables under it, as one hook.
      const group = [s];
      while (sections[i + 1]?.header === `[[hooks.${event}.hooks]]`) group.push(sections[++i]!);
      if (group.slice(1).some((g) => g.body.some((l) => /^\s*command\s*=/.test(l) && RUNS_SGX.test(l)))) {
        removed++;
        continue;
      }
      out.push(...group);
      continue;
    }
    out.push(s);
  }
  const text = out
    .map((s) => [s.header, ...s.body].filter((l, k) => k > 0 || l !== "").join("\n"))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/^# sgx — a live code knowledge graph\..*\n?/m, "");
  return { toml: text.trim() ? `${text.trim()}\n` : "", removed };
}

/** The line a reset reports for one file. */
export const resetLine = (removed: number): string[] => (removed > 0 ? [`reset: removed ${removed} sgx ${removed === 1 ? "entry" : "entries"}`] : []);
