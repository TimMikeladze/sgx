/**
 * The relay with two real clones (docs/v2/README.md, "Teammates' agents"): both join a relay on
 * 127.0.0.1:4831, a headless Claude Code session edits src/auth/login.ts in clone B, and clone A's
 * `relay status` and PreToolUse hook should then name B's agent. Spends about $0.03; the session's
 * transcript under ~/.claude/projects is removed at the end.
 *
 *   bun scripts/relay-two-clones.ts
 */
import { mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fixtureWithHistory } from "../test/helpers/repo.ts";
const SGX = ["bun", join(import.meta.dir, "../src/cli.ts")];
const env = Object.fromEntries(Object.entries(process.env).filter(([k, v]) => v !== undefined && !/^(CLAUDECODE|CLAUDE_CODE_|SGX_)/.test(k))) as Record<string, string>;
const run = (cwd: string, args: string[], input?: string) => {
  const p = Bun.spawnSync([...SGX, ...args], { cwd, env, stdout: "pipe", stderr: "pipe", ...(input ? { stdin: Buffer.from(input) } : {}) });
  return (p.stdout.toString() + p.stderr.toString()).trim();
};
const relay = Bun.spawn([...SGX, "relay", "serve", "--host", "127.0.0.1", "--port", "4831"], { cwd: tmpdir(), env, stdout: "pipe", stderr: "pipe" });
await Bun.sleep(1500);
const a = await fixtureWithHistory();
const parent = mkdtempSync(join(tmpdir(), "sgx-clone-"));
const b = join(parent, "clone-b");
Bun.spawnSync(["git", "clone", "-q", a.root, b]);
Bun.spawnSync(["git", "config", "user.name", "Sam"], { cwd: b });
Bun.spawnSync(["git", "config", "user.name", "Tim"], { cwd: a.root });
console.log("A join:", run(a.root, ["relay", "join", "http://127.0.0.1:4831"]));
console.log("B join:", run(b, ["relay", "join", "http://127.0.0.1:4831"]));
console.log("B init:", run(b, ["init", "--claude"]).split("\n").length, "files wired");
// A real agent session in clone B that edits login.ts; its transcript is kept so sgx can read it.
const prompt = "In src/auth/login.ts, add a one-line comment above the login function saying sessions are stored once per login. Change nothing else.";
const t0 = Date.now();
const c = Bun.spawnSync(["claude", "-p", "--model", "sonnet", "--setting-sources", "project", "--strict-mcp-config", "--mcp-config", join(b, ".mcp.json"), "--tools", "Read,Edit", "--permission-mode", "bypassPermissions", "--max-budget-usd", "0.4", "--max-turns", "8", "--output-format", "json", prompt], { cwd: b, env, stdout: "pipe", stderr: "pipe" });
const out = JSON.parse(c.stdout.toString() || "{}");
console.log("B session:", out.session_id, "cost", out.total_cost_usd, "in", Math.round((Date.now() - t0) / 1000), "s");
console.log("B diff:", Bun.spawnSync(["git", "diff", "--stat"], { cwd: b }).stdout.toString().trim());
console.log("B status:", run(b, ["relay", "status"]));
console.log("A status:", run(a.root, ["relay", "status"]));
const hook = run(a.root, ["hook"], JSON.stringify({ hook_event_name: "PreToolUse", session_id: "a-agent-1", tool_name: "Edit", tool_input: { file_path: join(a.root, "src/auth/login.ts") } }));
console.log("A hook on login.ts:", hook ? JSON.parse(hook).hookSpecificOutput?.additionalContext : "(nothing)");
relay.kill();
// The session left a transcript under ~/.claude/projects, keyed by clone B's real path.
const slug = realpathSync(b).replace(/[^a-zA-Z0-9]/g, "-");
for (const d of readdirSync(join(homedir(), ".claude", "projects"))) if (d === slug) rmSync(join(homedir(), ".claude", "projects", d), { recursive: true, force: true });
await a.cleanup();
rmSync(parent, { recursive: true, force: true });
