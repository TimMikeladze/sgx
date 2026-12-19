/** Local installation identity, live MCP supervisors and pre-supervisor processes. */
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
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

function run(command: string, args: string[]) {
  return spawnSync(command, args, {
    encoding: "utf8", timeout: 800, maxBuffer: 8_000_000, env: { ...process.env, LC_ALL: "C" },
  }).stdout ?? "";
}

// A checkout can have several Claude Code and Codex processes. Resolve both sides
// from one snapshot so a new session never inherits another process's warning.
function connections(modified: number, managed: Set<number>) {
  const parents = new Map<number, number>();
  const hosts = new Map<number, string>();
  const candidates: number[] = [];
  const supported = process.platform === "darwin" || process.platform === "linux";
  const rows = supported ? run("ps", ["-axo", "pid=,ppid=,lstart=,args="]) : "";
  for (const row of rows.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.{24})\s+(.+)$/.exec(row);
    if (!m) continue;
    const pid = +m[1]!, parent = +m[2]!, command = m[4]!;
    parents.set(pid, parent);
    const exe = basename(command.split(/\s+/, 1)[0]!);
    if (exe === "claude" || exe === "claude-code") hosts.set(pid, "Claude Code");
    if (exe === "codex") hosts.set(pid, "Codex");
    if (managed.has(pid) || managed.has(parent)) continue;
    if (command !== entry + " mcp" && !command.endsWith(" " + entry + " mcp")) continue;
    if (Date.parse(m[3]!) + 1000 < modified) candidates.push(pid);
  }
  function owner(pid: number) {
    for (let i = 0; pid > 1 && i < 8; i++) {
      if (hosts.has(pid)) return pid;
      pid = parents.get(pid) ?? 0;
    }
    return undefined;
  }
  return { owner, hosts, candidates };
}

/** Hosts may start several processes or sessions. Group release reminders by application. */
export function hookHost(): string {
  const { owner, hosts } = connections(0, new Set());
  const name = hosts.get(owner(process.ppid) ?? 0);
  if (name) return name;
  if (process.env.CLAUDECODE || process.env.CLAUDE_CODE_SESSION_ID) return "Claude Code";
  if (process.env.CODEX_THREAD_ID || process.env.CODEX_SESSION_ID) return "Codex";
  return "agent";
}

/** Old releases never registered. Only count this installation, checkout and exact MCP invocation. */
function inCheckout(root: string, ids: number[]): number[] {
  if (!ids.length) return [];
  const cwd = realpathSync(root);
  if (process.platform === "linux") return ids.filter(pid => {
    try { return realpathSync("/proc/" + pid + "/cwd") === cwd; } catch { return false; }
  });
  return run("lsof", ["-n", "-a", "-p", ids.join(","), "-d", "cwd", "-Fp", cwd])
    .split("\n").filter(line => /^p\d+$/.test(line)).map(line => Number(line.slice(1)));
}

export function runtimeStatus(root: string, disk = tryBuild(), hookParent?: number) {
  const servers = liveServers(root);
  const { owner, hosts, candidates } = connections(disk?.modified ?? 0, new Set(servers.map(s => s.pid)));
  const host = hookParent === undefined ? undefined : owner(hookParent);
  const visible = (pid: number) => hookParent === undefined || (host !== undefined && owner(pid) === host);
  const warnings = new Set(servers.filter(s => visible(s.pid)).map(s => s.warning).filter(Boolean));
  let older: number[] = [];
  try {
    older = inCheckout(root, candidates.filter(visible));
  } catch {}
  const counts = new Map<string, number>();
  for (const pid of older) {
    const name = hosts.get(owner(pid) ?? 0) ?? "MCP";
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  for (const [name, count] of counts) {
    if (host !== undefined) {
      const action = name === "Codex" ? "Restart this Codex session" : "Reconnect SGX in this Claude Code session";
      warnings.add(`This session started SGX before an update. ${action} to load new tools.`);
      continue;
    }
    const plural = count === 1 ? "" : "s";
    const action = name === "Codex" ? "Restart the affected Codex session"
      : name === "Claude Code" ? "Reconnect SGX in the affected Claude Code session"
      : "Reconnect the affected MCP client";
    warnings.add(`${count} ${name} connection${plural} started before an SGX update. ${action}${plural} to load new tools.`);
  }
  if (hookParent === undefined && disk && servers.some(s => s.build !== disk.id && !s.warning)) warnings.add("An SGX update is waiting for the MCP server to reload.");
  // Any managed connection can refresh the shared index, regardless of which host launched it.
  return { build: disk?.id ?? null, managed: servers.length, older, warnings: [...warnings] };
}
