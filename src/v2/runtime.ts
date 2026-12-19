/** Local installation identity, live MCP supervisors and pre-supervisor processes. */
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { configDir, projectId } from "./projects.ts";

const compiled = import.meta.url.includes("/$bunfs/");
const source = resolve(import.meta.dir, "..");
export const entry = compiled ? process.execPath : join(source, "cli.ts");
export const mcpArgs = compiled ? ["mcp"] : [entry, "mcp"];

export interface Build {
  id: string;
  modified: number;
}

/** Also catches a source checkout edited without a version bump. Never consult the target project's package. */
export function installedBuild(dir = compiled ? null : source): Build {
  const paths = dir ? [join(dir, "../package.json"), ...readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter(p => /\.(?:tsx?|js|css|html)$/.test(p) && !p.endsWith(".test.ts"))
    .sort().map(p => join(dir, p))] : [entry];
  let modified = 0;
  const records = paths.map(path => {
    const s = statSync(path);
    modified = Math.max(modified, s.mtimeMs);
    return [path, s.size, s.mtimeMs, s.ino];
  });
  return { id: Bun.hash(JSON.stringify(records)).toString(36), modified };
}

export function tryBuild(): Build | null {
  try {
    return installedBuild();
  } catch {
    return null; // A package manager may be between two renames.
  }
}

interface Live {
  pid: number;
  build: string;
  warning: string;
  checked: number;
}
const directory = (root: string) => join(configDir(), "servers", projectId(realpathSync(root)));

/** Best effort. A read-only home must still be able to serve tools. */
export function publishRuntime(root: string, state: Pick<Live, "build" | "warning"> | null) {
  try {
    const dir = directory(root);
    const file = join(dir, process.pid + ".json");
    if (!state) return unlinkSync(file);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(file + ".tmp", JSON.stringify({ ...state, pid: process.pid, checked: Date.now() }), { mode: 0o600 });
    renameSync(file + ".tmp", file);
  } catch {}
}

function liveServers(root: string): Live[] {
  const active: Live[] = [];
  try {
    const dir = directory(root);
    for (const name of readdirSync(dir)) {
      if (!/^\d+\.json$/.test(name)) continue;
      try {
        const s = JSON.parse(readFileSync(join(dir, name), "utf8")) as Live;
        if (s.pid > 0 && name === s.pid + ".json" && Date.now() - s.checked < 90_000 && typeof s.warning === "string") {
          process.kill(s.pid, 0); // Existence check, no signal.
          active.push(s);
        }
      } catch {}
    }
  } catch {}
  return active;
}

/** Old releases never registered. Only count this installation, checkout and exact MCP invocation. */
function legacy(root: string, modified: number, managed: Set<number>): number[] {
  if (process.platform !== "darwin" && process.platform !== "linux") return [];
  const run = (command: string, args: string[]) => spawnSync(command, args, {
    encoding: "utf8", timeout: 800, maxBuffer: 8_000_000, env: { ...process.env, LC_ALL: "C" },
  }).stdout ?? "";
  const ids: number[] = [];
  for (const row of run("ps", ["-axo", "pid=,ppid=,lstart=,args="]).split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.{24})\s+(.+)$/.exec(row);
    if (!m || managed.has(+m[1]!) || managed.has(+m[2]!)) continue;
    const command = m[4]!;
    if (command !== entry + " mcp" && !command.endsWith(" " + entry + " mcp")) continue;
    if (Date.parse(m[3]!) + 1000 < modified) ids.push(+m[1]!);
  }
  if (!ids.length) return [];
  const cwd = realpathSync(root);
  if (process.platform === "linux") return ids.filter(pid => {
    try { return realpathSync("/proc/" + pid + "/cwd") === cwd; } catch { return false; }
  });
  return run("lsof", ["-n", "-a", "-p", ids.join(","), "-d", "cwd", "-Fp", cwd])
    .split("\n").filter(line => /^p\d+$/.test(line)).map(line => Number(line.slice(1)));
}

export function runtimeStatus(root: string, disk = tryBuild()) {
  const servers = liveServers(root);
  let older: number[] = [];
  try {
    if (disk) older = legacy(root, disk.modified, new Set(servers.map(s => s.pid)));
  } catch {}
  const warnings = new Set(servers.map(s => s.warning).filter(Boolean));
  if (older.length) warnings.add(`${older.length} SGX MCP connection${older.length === 1 ? "" : "s"} started before an update. Reconnect SGX in Claude Code or restart affected Codex sessions to load new tools.`);
  if (disk && servers.some(s => s.build !== disk.id && !s.warning)) warnings.add("An SGX update is waiting for the MCP server to reload.");
  return { build: disk?.id ?? null, managed: servers.length, older, warnings: [...warnings] };
}
