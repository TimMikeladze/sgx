#!/usr/bin/env bun
/** sgx's entry point. Every command lives in src/v2/cli.ts (docs/v2/design.md). */
import { resolve } from "node:path";
import pkg from "../package.json" with { type: "json" };
import { findRoot } from "./root.ts";
import { runV2 } from "./v2/cli.ts";
import { exitProcess } from "./search/vectors.ts";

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
    if (a === "--help" || a === "-h") return runV2(findRoot(), ["help"], out);
    if (a === "--root") {
      root = argv[++i];
      if (!root) {
        console.error("sgx: --root needs a directory");
        return 2;
      }
    } else if (a.startsWith("--root=")) root = a.slice("--root=".length);
    else rest.push(a);
  }
  return runV2(findRoot(root ? resolve(root) : process.cwd()), rest, out);
}

if (import.meta.main) {
  if (process.argv[2] === "--check-updates") {
    const { checkUpdates } = await import("./v2/updates.ts");
    await checkUpdates();
  } else {
    await exitProcess(await main(process.argv.slice(2)));
  }
}
