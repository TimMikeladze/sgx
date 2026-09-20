import { existsSync, readFileSync } from "node:fs";
import { withSpinner } from "../render/term.ts";
import { dirname, join } from "node:path";
import type { CliContext, Command } from "../cli.ts";
import { parseFlags } from "../index/cli.ts";
import { findRoot } from "../root.ts";
import { startUiServer } from "./server.ts";

function parsePort(ctx: CliContext, name: string): number | undefined | "error" {
  const flags = parseFlags(ctx.args, ["--port"]);
  if (!flags.values.has("--port")) return undefined;
  const port = Number(flags.values.get("--port"));
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    console.error(`sgx ${name}: --port needs a port number (0-65535)`);
    return "error";
  }
  return port;
}

/** Serve until SIGINT/SIGTERM. */
async function serve(ctx: CliContext, root: string, port: number | undefined): Promise<number> {
  const ui = await withSpinner("starting the ui", () => startUiServer({ root, port, scope: ctx.scope }));
  const stats = ui.graph.epoch();
  const what = ui.repos.length > 1 ? `${ui.repos.length} repositories` : root;
  if (ctx.json) ctx.out(JSON.stringify({ event: "ready", url: ui.url, port: ui.port, root, epoch: stats, repos: ui.repos.map((r) => r.slug) }));
  else ctx.out(`sgx ui · ${what} · epoch ${stats}\nlistening on ${ui.url}`);
  await new Promise<void>((resolve) => {
    process.once("SIGINT", resolve);
    process.once("SIGTERM", resolve);
  });
  await ui.stop();
  return 0;
}

export const uiCommand: Command = {
  summary: "local web UI (--port <n>, else $PORT, else 4817)",
  owner: "T10",
  ownScope: true,
  async run(ctx) {
    const port = parsePort(ctx, "ui");
    if (port === "error") return 2;
    return serve(ctx, ctx.root, port);
  },
};

const isSgxRepo = (dir: string): boolean => {
  try {
    return existsSync(join(dir, ".git")) && (JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { name?: string }).name === "sgx.sh";
  } catch {
    return false;
  }
};

/** The sgx repository: the root given or the cwd's, else the one the binary was built in (`dist/sgx`). */
export function sgxRepo(root: string): string | undefined {
  const candidates = [root, findRoot(), findRoot(dirname(process.execPath)), findRoot(join(import.meta.dir, "..", ".."))];
  return candidates.find(isSgxRepo);
}

export const demoCommand: Command = {
  summary: "index sgx's own repository and serve the UI on $PORT",
  owner: "T10",
  async run(ctx) {
    const port = parsePort(ctx, "demo");
    if (port === "error") return 2;
    const root = sgxRepo(ctx.root);
    if (!root) {
      console.error("sgx demo: run it from the sgx repository (or pass --root <sgx checkout>)");
      return 1;
    }
    return serve(ctx, root, port);
  },
};
