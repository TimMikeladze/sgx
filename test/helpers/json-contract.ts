/**
 * The fixture behind docs/json.md: the mini fixture with history, a note, a question, a Claude Code
 * session in a stand-in home directory and an uncommitted change. scripts/json-doc.ts writes each
 * command's output into the doc from it; test/json-contract.test.ts runs the same commands and fails
 * when a field the doc shows is missing.
 */
import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeSlug } from "../../src/v2/sessions.ts";
import { fixtureWithHistory } from "./repo.ts";

const CLI = join(import.meta.dir, "..", "..", "src", "cli.ts");

/** Each documented command, keyed by the name of its section in docs/json.md. */
export const CONTRACT: { name: string; args: string[] }[] = [
  { name: "index", args: ["index"] },
  { name: "ask", args: ["ask", "how does login store sessions"] },
  { name: "find", args: ["find", "where is the session saved after login", "--limit", "2"] },
  { name: "context", args: ["context", "Rename formatName to formatPerson everywhere it's used"] },
  { name: "brief", args: ["brief", "src/auth/login.ts"] },
  { name: "symbols", args: ["symbols", "src/auth/login.ts"] },
  { name: "graph", args: ["graph", "src/auth/login.ts#login"] },
  { name: "areas", args: ["areas"] },
  { name: "gaps", args: ["gaps"] },
  { name: "notes", args: ["notes"] },
  { name: "note", args: ["note", "gotcha", "store.clear drops every session", "--on", "src/auth/store.ts", "--body", "logout clears all sessions, not one."] },
  { name: "sessions", args: ["sessions"] },
  { name: "handoff", args: ["handoff", "c0ffee00"] },
  { name: "digest", args: ["digest", "--days", "3650"] },
  { name: "review", args: ["review", "--base", "HEAD"] },
  { name: "reanchor", args: ["reanchor", "--dry-run"] },
  { name: "init", args: ["init", "--claude", "--dry-run"] },
  { name: "read", args: ["read", "src/auth/login.ts#login", "src/util/format.ts:1-3"] },
  { name: "explore", args: ["explore", "login"] },
  { name: "doctor", args: ["doctor"] },
  { name: "learn", args: ["learn", "--dry-run"] },
  { name: "trace", args: ["trace", "login", "--depth", "2"] },
  { name: "impact", args: ["impact", "src/auth/login.ts#login", "--depth", "2"] },
  { name: "across", args: ["across", "login", "--repo", "."] },
  { name: "feedback", args: ["feedback", "helpful", "src/auth/login.ts", "where are sessions saved"] },
  { name: "metrics", args: ["metrics"] },
  { name: "status", args: ["status"] },
  { name: "enabled", args: ["enabled"] },
  { name: "toggle", args: ["toggle"] },
];

export interface ContractRepo {
  root: string;
  home: string;
  cleanup(): Promise<void>;
}

export async function contractRepo(): Promise<ContractRepo> {
  const repo = await fixtureWithHistory();
  // sgx resolves the repository through git, which reports /private/var on macOS for /var.
  const root = realpathSync(repo.root);
  const home = await mkdtemp(join(tmpdir(), "sgx-home-"));
  const run = (...args: string[]) => runJson(repo.root, home, args);
  await run("note", "decision", "Sessions are stored once per login", "--on", "src/auth/login.ts#login", "--body", "A retry once created two sessions for one login.", "--status", "accepted");
  await run("note", "question", "Should tokens expire?", "--on", "src/auth/login.ts#login");
  await repo.commit("notes", "2026-01-07T10:00:00Z");

  const projects = join(home, ".claude", "projects", claudeSlug(root));
  await mkdir(projects, { recursive: true });
  const now = Date.now();
  const at = (s: number) => new Date(now - 3_600_000 + s * 1000).toISOString();
  const line = (o: object) => JSON.stringify({ sessionId: "c0ffee00-0000-4000-8000-000000000000", cwd: root, gitBranch: "main", ...o });
  await Bun.write(
    join(projects, "c0ffee00-0000-4000-8000-000000000000.jsonl"),
    [
      line({ type: "user", timestamp: at(0), message: { role: "user", content: "make logout clear only the caller's session" } }),
      line({ type: "assistant", timestamp: at(10), message: { role: "assistant", content: [{ type: "tool_use", id: "r1", name: "Read", input: { file_path: join(root, "src/auth/store.ts") } }] } }),
      line({ type: "assistant", timestamp: at(20), message: { role: "assistant", content: [{ type: "tool_use", id: "e1", name: "Edit", input: { file_path: join(root, "src/auth/login.ts") } }] } }),
      line({ type: "assistant", timestamp: at(30), message: { role: "assistant", content: [{ type: "tool_use", id: "b1", name: "Bash", input: { command: "bun test tests" } }] } }),
      line({ type: "user", timestamp: at(40), message: { role: "user", content: [{ type: "tool_result", tool_use_id: "b1", content: " 4 pass\n 0 fail\nRan 4 tests across 2 files." }] } }),
      line({ type: "assistant", timestamp: at(50), message: { role: "assistant", content: [{ type: "text", text: "logout now takes the token and clears that session only." }] } }),
    ].join("\n"),
  );
  await repo.write("src/auth/login.ts", (await Bun.file(join(repo.root, "src/auth/login.ts")).text()).replace("store.clear();", "store.clear(token);"));
  return {
    root,
    home,
    cleanup: async () => {
      await repo.cleanup();
      await rm(home, { recursive: true, force: true });
    },
  };
}

/** Run `sgx <args> --json` in the repository with `home` as the home directory; the parsed output. */
export async function runJson(root: string, home: string, args: string[]): Promise<unknown> {
  const proc = Bun.spawn(["bun", CLI, ...args, "--json"], { cwd: root, env: { ...process.env, HOME: home, SGX_CONFIG_DIR: join(home, ".config", "sgx"), CLAUDE_CODE_SESSION_ID: "", CODEX_THREAD_ID: "", CODEX_SESSION_ID: "", SGX_VECTORS: "0" }, stdout: "pipe", stderr: "pipe" });
  const [code, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  if (code !== 0) throw new Error(`sgx ${args.join(" ")} exited ${code}: ${err}`);
  return JSON.parse(out);
}

/** Every field path in a JSON value, arrays as `[]`: `[].callers.count`. */
export function fieldPaths(value: unknown, prefix = ""): Set<string> {
  const out = new Set<string>();
  const walk = (v: unknown, p: string): void => {
    if (Array.isArray(v)) {
      out.add(`${p}[]`);
      for (const x of v) walk(x, `${p}[]`);
    } else if (v && typeof v === "object") {
      for (const [k, x] of Object.entries(v)) {
        // Maps keyed by node id (`nodes`, `labels`) have data for keys; they count as one field, `{}`.
        const key = /[:/@#]/.test(k) ? "{}" : k;
        const q = p ? `${p}.${key}` : key;
        out.add(q);
        walk(x, q);
      }
    }
  };
  walk(value, prefix);
  return out;
}
