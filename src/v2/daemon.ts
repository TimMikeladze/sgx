/**
 * The sgx daemon: one process per machine serving MCP and the web UI for every project
 * (docs/v2/shared-mcp.md). This file owns its lifecycle: the lock, `daemon.json`, the build
 * watch and the handoff to a successor that loads new code without dropping a request.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import pkg from "../../package.json" with { type: "json" };
import { configDir } from "./projects.ts";
import { entry, tryBuild } from "./runtime.ts";

export interface DaemonInfo {
  pid: number;
  port: number;
  build: string;
  version: string;
  started: number;
  root: string;
  /** The installation that started it; a relay from another one still uses it. */
  entry: string;
}

export const DAEMON_PORT = 4827;
const compiled = import.meta.url.includes("/$bunfs/");
/** `sgx <args>` for this installation. */
export const cliArgs = (args: string[]): string[] => (compiled ? args : [entry, ...args]);

export const daemonFile = (): string => join(configDir(), "daemon.json");
const lockFile = (): string => join(configDir(), "daemon.lock");
export const logFile = (): string => join(configDir(), "daemon.log");

export function alive(pid: number): boolean {
  if (!(pid > 0)) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function readDaemon(): DaemonInfo | null {
  try {
    const d = JSON.parse(readFileSync(daemonFile(), "utf8")) as DaemonInfo;
    return d.pid > 0 && d.port > 0 ? d : null;
  } catch {
    return null;
  }
}

function writeDaemon(info: DaemonInfo): void {
  mkdirSync(configDir(), { recursive: true, mode: 0o700 });
  const file = daemonFile();
  writeFileSync(file + ".tmp", JSON.stringify(info), { mode: 0o600 });
  renameSync(file + ".tmp", file);
}

/** What `GET /api/daemon` says, or null when nothing sgx answers on that port. */
export async function probe(port: number, timeoutMs = 1000): Promise<DaemonInfo | null> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/daemon`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return null;
    const d = (await res.json()) as DaemonInfo & { sgx?: boolean };
    return d.sgx ? d : null;
  } catch {
    return null;
  }
}

/** The running daemon for this config dir, checked by asking it. */
export async function findDaemon(): Promise<DaemonInfo | null> {
  const d = readDaemon();
  if (!d || !alive(d.pid)) return null;
  const live = await probe(d.port);
  return live && live.pid === d.pid ? live : null;
}

/** Host-session variables stay out of the daemon: it serves every session, not the one that started it. */
function daemonEnv(): Record<string, string> {
  const env = { ...process.env } as Record<string, string>;
  for (const k of ["CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID", "CODEX_SESSION_ID", "CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "SGX_MCP_BACKEND", "SGX_MCP_TOOLS", "SGX_MCP_MODE", "PORT"]) delete env[k];
  return env;
}

/** Start a detached daemon that logs to `daemon.log`. */
export function spawnDaemon(root: string, opts: { takeover?: number; port?: number } = {}): ChildProcess {
  mkdirSync(configDir(), { recursive: true, mode: 0o700 });
  const log = openSync(logFile(), "a", 0o600);
  try {
    const args = cliArgs(["serve", "--daemon", "--root", root, ...(opts.takeover ? ["--takeover", String(opts.takeover)] : []), ...(opts.port ? ["--port", String(opts.port)] : [])]);
    const child = spawn(process.execPath, args, { cwd: root, detached: true, stdio: ["ignore", log, log], env: daemonEnv() });
    child.unref();
    return child;
  } finally {
    closeSync(log);
  }
}

/** The running daemon, starting one when there is none. Null when none answered within `timeoutMs`. */
export async function ensureDaemon(root: string, opts: { timeoutMs?: number; port?: number } = {}): Promise<DaemonInfo | null> {
  const found = await findDaemon();
  if (found) return found;
  const pid = spawnDaemon(root, { port: opts.port }).pid ?? 0;
  const deadline = Date.now() + (opts.timeoutMs ?? 15_000);
  while (Date.now() < deadline) {
    await Bun.sleep(100);
    const d = await findDaemon();
    if (d) return d;
    // A daemon that lost the lock race exits at once; the winner is the one to wait for.
    if (!alive(pid) && !readDaemon()) await Bun.sleep(200);
  }
  return null;
}

/** For the session hook: bring back a daemon that died without being stopped. Never waits. */
export function reviveDaemon(root: string): void {
  const d = readDaemon();
  if (d && !alive(d.pid)) {
    try {
      unlinkSync(daemonFile());
    } catch {}
    spawnDaemon(root, { port: d.port });
  }
}

/** Exclusive create; a lock whose pid is dead, or is the daemon being taken over, is ours to take. */
export function takeLock(takeover?: number): boolean {
  mkdirSync(configDir(), { recursive: true, mode: 0o700 });
  for (let i = 0; i < 2; i++) {
    try {
      const fd = openSync(lockFile(), "wx", 0o600);
      writeSync(fd, String(process.pid));
      closeSync(fd);
      return true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      const holder = Number(readFileSync(lockFile(), "utf8").trim());
      if (holder === takeover || holder === process.pid) {
        writeFileSync(lockFile(), String(process.pid), { mode: 0o600 });
        return true;
      }
      if (alive(holder)) return false;
      try {
        unlinkSync(lockFile());
      } catch {}
    }
  }
  return false;
}

function releaseLock(): void {
  try {
    if (Number(readFileSync(lockFile(), "utf8").trim()) === process.pid) unlinkSync(lockFile());
  } catch {}
}

export interface Served {
  port: number;
  /** Stop accepting; resolves when in-flight requests finish. */
  drain: () => Promise<void>;
  /** Close every project context. */
  close: () => void;
}

const log = (msg: string) => console.log(`${new Date().toISOString()} sgx daemon ${process.pid}: ${msg}`);

/**
 * Run the daemon in this process until it is stopped or hands off. `serve` binds and returns the
 * server; `ports` are tried in order, each with `reusePort` so a successor can bind beside it.
 */
export async function runDaemon(opts: {
  root: string;
  port?: number;
  takeover?: number;
  serve: (ports: number[], warning: () => string) => Promise<Served>;
  pollMs?: number;
}): Promise<number> {
  if (!takeLock(opts.takeover)) {
    const d = readDaemon();
    log(`another daemon holds the lock${d ? ` (pid ${d.pid}, port ${d.port})` : ""}`);
    return 0;
  }
  const previous = opts.takeover ? readDaemon() : null;
  let ports: number[];
  if (opts.takeover) {
    if (!previous || previous.pid !== opts.takeover) {
      releaseLock();
      log(`nothing to take over from pid ${opts.takeover}`);
      return 1;
    }
    ports = [previous.port];
  } else {
    const wanted = opts.port ?? (process.env.SGX_PORT ? Number(process.env.SGX_PORT) : DAEMON_PORT);
    // Another config dir's daemon also binds with reusePort: never share a port with it.
    ports = [];
    for (const p of [wanted, wanted + 1, wanted + 2]) if (!(await probe(p, 300))) ports.push(p);
    ports.push(0);
  }
  let warning = "";
  let served: Served;
  try {
    served = await opts.serve(ports, () => warning);
  } catch (e) {
    releaseLock();
    log(`could not listen: ${(e as Error).message}`);
    return 1;
  }
  const build = tryBuild()?.id ?? "";
  writeDaemon({ pid: process.pid, port: served.port, build, version: pkg.version, started: Date.now(), root: opts.root, entry });
  if (opts.takeover) {
    log(`took over port ${served.port} from pid ${opts.takeover}`);
    try {
      process.kill(opts.takeover, "SIGUSR2");
    } catch {}
  } else log(`listening on http://127.0.0.1:${served.port}`);

  let stopping = false;
  let seen = build;
  let retryAt = 0;
  let successor: ChildProcess | undefined;
  let handoffTimer: ReturnType<typeof setTimeout> | undefined;
  const failed = (why: string) => {
    if (stopping || !successor) return;
    clearTimeout(handoffTimer);
    warning = "SGX could not load the updated code. Retrying in 30 seconds. Check sgx serve status and daemon.log.";
    log(`successor ${successor.pid} ${why}; keeping this build`);
    if (successor.exitCode === null) successor.kill("SIGTERM");
    successor = undefined;
    retryAt = Date.now() + 30_000;
  };
  const timer = setInterval(() => {
    if (stopping || successor || Date.now() < retryAt) return;
    const disk = tryBuild();
    if (!disk || disk.id === build) {
      seen = build;
      return;
    }
    // Two matching observations, so a multi-file update has settled.
    if (disk.id !== seen) {
      seen = disk.id;
      return;
    }
    log(`build changed (${build} -> ${disk.id}); starting a successor`);
    const child = spawnDaemon(opts.root, { takeover: process.pid });
    successor = child;
    child.once("exit", (code) => {
      if (successor === child) failed(`exited with code ${code}`);
    });
    handoffTimer = setTimeout(() => failed("never took over"), 60_000);
  }, opts.pollMs ?? 10_000);

  const finished = new Promise<number>((resolve) => {
    const stop = async (handoff: boolean) => {
      if (stopping) return;
      stopping = true;
      successor = undefined;
      clearInterval(timer);
      clearTimeout(handoffTimer);
      // In-flight requests finish; event streams never do, so they get 30 seconds.
      await Promise.race([served.drain(), Bun.sleep(30_000)]);
      served.close();
      if (!handoff) {
        if (readDaemon()?.pid === process.pid) try { unlinkSync(daemonFile()); } catch {}
        releaseLock();
      }
      log(handoff ? "handed off" : "stopped");
      resolve(0);
    };
    process.once("SIGUSR2", () => void stop(true));
    process.once("SIGTERM", () => void stop(false));
    process.once("SIGINT", () => void stop(false));
  });
  return finished;
}

/** `sgx serve stop`: SIGTERM to the daemon. The next MCP request starts a fresh one. */
export async function stopDaemon(): Promise<DaemonInfo | null> {
  const d = readDaemon();
  if (!d || !alive(d.pid)) return null;
  process.kill(d.pid, "SIGTERM");
  for (let i = 0; i < 350 && alive(d.pid); i++) await Bun.sleep(100);
  return d;
}
