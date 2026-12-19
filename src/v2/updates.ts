/** Available releases, independent of the live MCP server's local installation checks. */
import { Database } from "bun:sqlite";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import pkg from "../../package.json" with { type: "json" };
import { gitSync } from "../git/git.ts";
import { configDir } from "./projects.ts";
import { entry, hookHost } from "./runtime.ts";

const interval = 12 * 60 * 60 * 1000;
// Overlapping callers can reach the database in a different order from their timestamps.
const clockSkew = 60_000;
const compiled = import.meta.url.includes("/$bunfs/");
const install = resolve(import.meta.dir, "../..");
const urls = {
  npm: "https://registry.npmjs.org/sgx.sh/latest",
  git: "https://api.github.com/repos/TimMikeladze/sgx/git/ref/heads/main",
};
type Source = keyof typeof urls;
const source: Source = !compiled && existsSync(join(install, ".git")) ? "git" : "npm";
const valid = { npm: /^(?:0|[1-9]\d{0,8})(?:\.(?:0|[1-9]\d{0,8})){2}$/, git: /^[a-f0-9]{40}$/ };

function disabled() {
  return process.env.SGX_OFFLINE === "1" || process.env.SGX_UPDATE_CHECK === "0";
}

// SQLite arbitrates simultaneous starts across hosts and projects. Never hold a
// transaction across a request, and never wait on a busy or read-only cache.
function cache<T>(fn: (db: Database) => T, readonly = false): T | undefined {
  if (disabled() || (process.env.NODE_ENV === "test" && !process.env.SGX_CONFIG_DIR)) return;
  try {
    if (!readonly) mkdirSync(configDir(), { recursive: true, mode: 0o700 });
    const db = new Database(join(configDir(), "updates.db"), readonly ? { readonly: true } : { create: true });
    try {
      db.exec("PRAGMA busy_timeout=0");
      if (!readonly) db.exec("CREATE TABLE IF NOT EXISTS updates (key TEXT PRIMARY KEY, checked INTEGER, latest TEXT)");
      return fn(db);
    } finally {
      db.close();
    }
  } catch {
    return;
  }
}

function claim(db: Database, key: string, now: number) {
  return db.run(`INSERT INTO updates(key, checked) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET checked=excluded.checked
    WHERE checked <= ? OR checked > ?`, [key, now, now - interval, now + clockSkew]).changes === 1;
}

type RequestVersion = (url: string, options: RequestInit) => Promise<Response>;
export async function checkUpdates(kind = source, request: RequestVersion = fetch, now = Date.now()) {
  if (request === fetch && (process.env.NODE_ENV === "test" || process.env.CI)) return;
  if (!cache(db => claim(db, kind, now))) return;
  try {
    const res = await request(urls[kind], { signal: AbortSignal.timeout(2500), redirect: "error", headers: { "User-Agent": "sgx-update-check" } });
    if (!res.ok) return;
    const data = await res.json() as { version?: string; object?: { sha?: string } };
    const latest = kind === "npm" ? data.version : data.object?.sha;
    if (typeof latest !== "string" || !valid[kind].test(latest)) return;
    cache(db => db.run("UPDATE updates SET latest=? WHERE key=? AND checked=?", [latest, kind, now]));
  } catch {
    // A failed request still consumes this window. Keep the last known release.
  }
}

function gitNotice(dir: string, latest: string): string {
  const git = (...args: string[]) => gitSync(dir, args, { env: { GIT_NO_LAZY_FETCH: "1" } });
  // Common case on the hook path. A loose main ref can be read without running git.
  try {
    if (readFileSync(join(dir, ".git/HEAD"), "utf8").trim() !== "ref: refs/heads/main") return "";
    if (readFileSync(join(dir, ".git/refs/heads/main"), "utf8").trim() === latest) return "";
  } catch {
    if (git("branch", "--show-current").stdout.trim() !== "main") return "";
  }
  const [head, tracking] = git("rev-parse", "HEAD", "refs/remotes/origin/main").stdout.trim().split("\n");
  if (!head || !valid.git.test(head) || head === latest) return "";
  const origin = git("config", "--get", "remote.origin.url").stdout.trim();
  if (!/^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)TimMikeladze\/sgx(?:\.git)?\/?$/i.test(origin)) return "";
  // A push can advance HEAD past a cached tip. Don't prompt for a downgrade or
  // recommend a pull on a divergent branch.
  const behind = git("merge-base", "--is-ancestor", head, latest).code;
  if (behind !== 0) {
    // The new commit may not have been fetched. Only assume a fast-forward from
    // a checkout that still matches (or is behind) the last known origin/main.
    if (behind !== 128 || !tracking || !valid.git.test(tracking)) return "";
    if (head !== tracking && git("merge-base", "--is-ancestor", head, tracking).code !== 0) return "";
  }
  return `SGX update available on main (${head.slice(0, 7)} → ${latest.slice(0, 7)}). Run git pull --ff-only in the SGX checkout.`;
}

export function availableUpdate(kind = source, dir = install): string {
  const latest = cache(db => db.query<{ latest: string }, [string]>("SELECT latest FROM updates WHERE key=?").get(kind)?.latest, true);
  if (!latest || !valid[kind].test(latest)) return "";
  try {
    if (kind === "git") return gitNotice(dir, latest);
    // The dashboard may have been open while the package was replaced.
    const current = compiled ? pkg.version : JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).version;
    if (typeof current !== "string" || !valid.npm.test(current) || Bun.semver.order(latest, current) <= 0) return "";
    return `SGX update available (${current} → ${latest}). ${compiled ? "Update the SGX binary." : "Update sgx.sh with your package manager (npm install -g sgx.sh@latest for global npm installs)."}`;
  } catch {
    return "";
  }
}

/** First hook in a window starts a detached check. A later prompt can show its result. */
export function startUpdateCheck() {
  if (process.env.NODE_ENV === "test" || process.env.CI) return;
  const due = cache(db => {
    const checked = db.query<{ checked: number }, [string]>("SELECT checked FROM updates WHERE key=?").get(source)?.checked;
    return !checked || Date.now() - checked >= interval || checked > Date.now() + clockSkew;
  });
  if (!due) return;
  try {
    const args = compiled ? ["--check-updates"] : [entry, "--check-updates"];
    spawn(process.execPath, args, { detached: true, stdio: "ignore" }).on("error", () => {}).unref();
  } catch {}
}

export function updateReminder(host?: string, now = Date.now(), kind = source, dir = install): string {
  const message = availableUpdate(kind, dir);
  if (!message) return "";
  const key = `reminder:${kind}:${host ?? hookHost()}`;
  return cache(db => claim(db, key, now)) ? message : "";
}
