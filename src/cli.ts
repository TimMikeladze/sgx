#!/usr/bin/env bun
/** sgx's entry point. Every command lives in src/v2/cli.ts (docs/v2/design.md). */
import { resolve } from "node:path";
import pkg from "../package.json" with { type: "json" };
import { findRoot } from "./root.ts";

export const VERSION: string = pkg.version;

export async function main(argv: string[], out: (text: string) => void = (t) => console.log(t)): Promise<number> {
  let root: string | undefined;
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--version" || a === "-v") {
      out(VERSION);
      return 0;
    }
    if (a === "--help" || a === "-h") return (await import("./v2/cli.ts")).runV2(findRoot(), ["help"], out);
    if (a === "--root") {
      root = argv[++i];
      if (!root) {
        console.error("sgx: --root needs a directory");
        return 2;
      }
    } else if (a.startsWith("--root=")) root = a.slice("--root=".length);
    else rest.push(a);
  }
  const at = findRoot(root ? resolve(root) : process.cwd());
  // The relay every host session keeps open loads only what it needs (docs/v2/shared-mcp.md).
  if (rest.length === 1 && rest[0] === "mcp" && !process.env.SGX_MCP_BACKEND && process.env.SGX_MCP_MODE !== "local") {
    const { relay } = await import("./v2/mcp-relay.ts");
    await relay(at);
    return 0;
  }
  const { runV2 } = await import("./v2/cli.ts");
  return runV2(at, rest, out);
}

if (import.meta.main) {
  if (process.argv[2] === "--check-updates") {
    const { checkUpdates } = await import("./v2/updates.ts");
    await checkUpdates();
  } else {
    const code = await main(process.argv.slice(2));
    const { exitProcess } = await import("./search/vectors.ts");
    await exitProcess(code);
  }
}
