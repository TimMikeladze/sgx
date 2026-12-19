import { readFileSync } from "node:fs";
import { join } from "node:path";

export const MCP_TOOLS = ["explore", "read", "find", "ask", "graph", "brief", "trace", "review", "note"] as const;

/** The tools `"mcpTools"` in sgx.json, or `SGX_MCP_TOOLS` (comma-separated), lists; null when neither does. */
export function configuredTools(root: string, env: Record<string, string | undefined> = process.env): string[] | null {
  const valid = (list: unknown): string[] | null => (Array.isArray(list) ? list.filter((t): t is string => (MCP_TOOLS as readonly string[]).includes(t)) : null);
  if (env.SGX_MCP_TOOLS) return valid(env.SGX_MCP_TOOLS.split(",").map((t) => t.trim())) ?? [];
  try {
    return valid(JSON.parse(readFileSync(join(root, "sgx.json"), "utf8"))?.mcpTools);
  } catch {
    // no sgx.json, or not JSON: the default
    return null;
  }
}

/** Client name is retained for callers reporting per-host diagnostics. */
export function offeredTools(root: string, env: Record<string, string | undefined> = process.env, _client = ""): string[] {
  return configuredTools(root, env) ?? [...MCP_TOOLS];
}
