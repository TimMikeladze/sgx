/**
 * `sgx …`: the redesign's commands (docs/v2/design.md), beside the v1 CLI until v1 is removed.
 * Every command takes `--json`; read commands refresh the index for what they touch, not the repo.
 */
import { feedback, metrics, renderMetrics } from "./feedback.ts";
import { learn, renderLearn } from "./learn.ts";
import { readBatch, renderBatch } from "./read.ts";
import { explore, renderFeature } from "./feature.ts";
import { renderTrace, trace } from "./trace.ts";
import { gitSync } from "../git/git.ts";
import { graphPath, memoryGraph, openGraph, type Graph } from "../db/graph.ts";
import { indexRepo } from "../index/indexer.ts";
import { seedIndex, startBackgroundSeed } from "../index/seed.ts";
import { buildAtlas } from "./areas.ts";
import { ask, renderAnswer } from "./ask.ts";
import { find, renderFind } from "./find.ts";
import { promptContext } from "./context.ts";
import { embedIndex } from "../search/vectors.ts";
import { briefPaths, renderBrief } from "./brief.ts";
import { claudeHooks, handleHook, type HookInput } from "./hook.ts";
import { anchorStates, findNote, freshness, KINDS, readNotes, STATUSES, updateNote, writeNote, type NoteKind, type NoteStatus } from "./notes.ts";
import { buildReview, renderReview } from "./review.ts";
import { GraphView, renderNeighbourhood } from "./graph.ts";
import { readReviews, saveReview, VERDICTS, type Verdict } from "./reviews.ts";
import { readSessions } from "./sessions.ts";
import { linkCommits } from "./commit-links.ts";
import { looksLikePath, repoPath } from "./paths.ts";
import { existsSync, statSync } from "node:fs";
import { projectRoot } from "./projects.ts";
import { configFile, enabledFor, enabledReason, enabledTarget, pruneEnabled, readEnabled, setEnabled } from "./enabled.ts";
import { offeredTools } from "./tools.ts";
import type { InitResult } from "./init.ts";
import { isAbsolute, join } from "node:path";

const SELF_PREFIX = "";

export const V2_HELP = `sgx: project memory for people and agents (docs/v2/design.md)

Set up
  sgx status                      whether sgx is on here and why, its MCP tools, and this list
                                  (what /sgx shows in Claude Code)
  sgx doctor                      check the index, enabled list, host hooks and MCP tools
  sgx init [--claude] [--codex] [--opencode] [--dry-run]
                                  wire the hooks, the MCP server and /sgx into this repository
  sgx init --global [--codex] [--dry-run]
                                  wire them once for your user; the enabled list picks repositories
  sgx eject [--global] [--dry-run]
                                  remove sgx's hooks, MCP entries, /sgx and AGENTS.md block, nothing else
  sgx ui [--port n]               open this project in the web UI, starting the sgx daemon if needed
  sgx enable|disable [path]       add or remove a repository (default: this one) from the enabled
                                  list; with a list, the hook and MCP server run only there
  sgx toggle [path]               switch sgx on or off for this Git checkout or another one
  sgx enabled [--prune]           the enabled list and whether this repository is on it;
                                  --prune drops entries whose directory is gone

Ask
  sgx across "<question>" --repo <path> [--repo <path>...] | --enabled
                                  search selected repositories for code, docs and shared decisions
  sgx trace "<question|symbol>" [--depth 1..10]   follow calls and inferred connections
  sgx impact "<question|field>" [--depth 1..10]  follow references back to affected code
  sgx ask "<question>" [--explain]
                                  how does X work, where is X, why: notes, areas, code, history,
                                  sessions; --explain has Claude write a cited answer from them
  sgx explore "<feature>" [--budget chars]   related code, dependencies, notes and tests
  sgx read <target>... [--budget chars]      paths, path#symbol, path:start-end or handles
  sgx find "<question or name>" [--limit n]
                                  matching symbols and passages with paths and line numbers
  sgx context "<request>" [--budget chars]   what the prompt hook adds for a request
  sgx brief <path>... | "<task>"  notes, owners, callers, tests and recent sessions for paths
  sgx symbols <path>...           symbols in files or directories: qualname, kind, lines, body hash
  sgx graph <id|path|path#symbol|sha|text> [--mermaid]
                                  everything connected to a node: code, notes, commits, people,
                                  reviews, sessions
  sgx areas                       the atlas: areas, purposes, owners, activity
  sgx gaps                        busy areas with no decision, rule or gotcha yet

Write down what the code doesn't say
  sgx note <kind> "<title>" [--on <path#symbol|path>]... [--body <text>|-]
                                  kinds: ${KINDS.join(", ")}; agents' notes start proposed
  sgx notes [--kind k] [--status s] [--changed]
  sgx accept|retire <slug>        change a note's status (accepting re-pins its anchors)
  sgx answer <slug> "<choice>"    turn a question into an accepted decision
  sgx distill <session> [--dry-run] [--model sonnet]
                                  draft up to three proposed notes from a finished session
  sgx reanchor [--dry-run]        follow symbols that moved or were renamed

Agent work
  sgx learn [--dry-run] [--promote <id> | --dismiss <id>]
                                  extract local drafts from finished sessions and flag conflicts
  sgx metrics                     show local context coverage and misses
  sgx feedback helpful|irrelevant <file> "<question>"   rate a search result
  sgx sessions [--limit n]        agent sessions in this repo, from their transcripts
  sgx review [--base <ref>] [--pr]
                                  the change against its base: reach, checks, notes
  sgx review --save --verdict approved|changes|comment [--comment <text>]
                                  write the packet to .sgx/reviews/ to commit with the change
  sgx handoff [<session>]         the session as Markdown another agent can continue from
  sgx digest [--days 7]           sessions, commits, notes, questions and stale notes

Team
  sgx relay serve [--port 4830] [--token t] [--data file]
                                  who's agent is working on what, shared between clones; no code
  sgx relay join <url> [--token t] [--name n] | status | leave
  sgx github sync                 pull requests and issues for the graph (needs GITHUB_TOKEN)

Plumbing
  sgx index                       index or refresh this repository (the UI and MCP server keep it current)
  sgx import-v1 [--dry-run]       v1's notes and map decisions and risks, as notes
  sgx mcp                         MCP server on stdio: relays to the sgx daemon (SGX_MCP_MODE=local serves in-process)
  sgx serve [--port n]            start the sgx daemon if it isn't running and follow its log
  sgx serve status | stop         where the daemon runs and what it has open; stop it
  sgx hook                        hook entry point (JSON on stdin); \`sgx hooks\` prints the settings
  sgx --version`;

/** The flags each command reads. Any other flag is an error, so a mistyped or misplaced one is never silently ignored. */
const COMMAND_FLAGS: Record<string, string[]> = {
  init: ["claude", "codex", "opencode", "dry-run", "global"],
  eject: ["dry-run", "global"],
  enabled: ["prune"],
  ui: ["port"],
  serve: ["port", "daemon", "takeover", "root"],
  ask: ["explain", "model"],
  across: ["repo", "enabled"],
  learn: ["promote", "dismiss", "dry-run"],
  trace: ["depth"],
  impact: ["depth"],
  read: ["budget"],
  explore: ["budget"],
  find: ["limit"],
  context: ["budget"],
  graph: ["mermaid"],
  note: ["on", "body", "by", "status", "supersedes"],
  notes: ["kind", "status", "changed"],
  distill: ["dry-run", "model"],
  reanchor: ["dry-run"],
  "import-v1": ["dry-run"],
  sessions: ["limit"],
  review: ["base", "pr", "save", "verdict", "comment"],
  digest: ["days"],
  relay: ["port", "token", "data", "host", "name"],
};
const COMMON_FLAGS = ["json", "no-refresh"];
const COMMANDS = new Set(["status", "toggle", "read", "explore", "across", "doctor", "learn", "trace", "impact", "feedback", "metrics", "accept", "answer", "areas", "ask", "brief", "digest", "disable", "distill", "eject", "enable", "enabled", "find", "context", "gaps", "github", "graph", "handoff", "help", "hook", "hooks", "import-v1", "index", "init", "mcp", "note", "notes", "reanchor", "relay", "retire", "review", "sessions", "symbols", "ui", "serve"]);

function distance(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length]!;
}

interface Parsed {
  pos: string[];
  flags: Map<string, string[]>;
}

const VALUED = new Set(["takeover", "depth", "budget", "repo", "promote", "dismiss", "on", "body", "status", "by", "kind", "base", "limit", "port", "supersedes", "verdict", "comment", "model", "days", "token", "name", "data", "host"]);
const BOOLEAN = new Set(["daemon", "global", "prune", "enabled", "pr", "changed", "json", "save", "claude", "codex", "opencode", "dry-run", "explain", "mermaid", "no-refresh"]);

export function parseArgs(args: string[]): Parsed {
  const pos: string[] = [];
  const flags = new Map<string, string[]>();
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (!a.startsWith("--")) {
      pos.push(a);
      continue;
    }
    const [name, inline] = a.slice(2).split("=", 2) as [string, string | undefined];
    if (VALUED.has(name)) {
      const v = inline ?? args[++i];
      if (v === undefined) throw new Error(`--${name} needs a value`);
      flags.set(name, [...(flags.get(name) ?? []), v]);
    } else if (BOOLEAN.has(name)) flags.set(name, ["1"]);
    else throw new Error(`unknown flag --${name}`);
  }
  return { pos, flags };
}

/**
 * Repositories wired by v1 still run `sgx hook session-start --transparent` and the like. A hook must
 * never fail the agent's turn, so anything after `hook` is ignored and stdin decides.
 */
export const commandArgs = (args: string[]): Parsed => (args[0] === "hook" ? { pos: ["hook"], flags: new Map() } : parseArgs(args));

const one = (p: Parsed, name: string): string | undefined => p.flags.get(name)?.at(-1);

/** Who is writing: the agent session when an agent runs the command, else the git user. */
export function author(root: string, env: Record<string, string | undefined> = process.env): string {
  const day = new Date().toISOString().slice(0, 10);
  if (env.CLAUDE_CODE_SESSION_ID) return `claude ${env.CLAUDE_CODE_SESSION_ID.slice(0, 8)} ${day}`;
  const codex = env.CODEX_THREAD_ID ?? env.CODEX_SESSION_ID;
  if (codex) return `codex ${codex.slice(0, 8)} ${day}`;
  const name = gitSync(root, ["config", "user.name"]).stdout.trim();
  return name ? `${name} ${day}` : day;
}

/** `sgx serve`: the daemon (docs/v2/shared-mcp.md). `--daemon` is the process itself; the rest talk to it. */
async function serve(root: string, rest: string[], p: Parsed, out: (text: string) => void): Promise<number> {
  const d = await import("./daemon.ts");
  const port = one(p, "port") ? Number(one(p, "port")) : undefined;
  if (p.flags.has("daemon")) {
    const { serveV2 } = await import("./server.ts");
    const home = one(p, "root") ?? root;
    const takeover = one(p, "takeover") ? Number(one(p, "takeover")) : undefined;
    return d.runDaemon({
      root: home,
      port,
      takeover,
      pollMs: process.env.SGX_DAEMON_POLL_MS ? Number(process.env.SGX_DAEMON_POLL_MS) : undefined,
      serve: async (ports, warning) => {
        const s = await serveV2(home, { ports, reusePort: true, warning, quiet: true });
        return { port: s.port, drain: s.drain, close: s.close };
      },
    });
  }
  if (rest[0] === "stop") {
    const stopped = await d.stopDaemon();
    out(stopped ? `stopped the sgx daemon (pid ${stopped.pid}); the next MCP request starts a fresh one` : "no sgx daemon running");
    return 0;
  }
  if (rest[0] === "status") {
    const live = await d.findDaemon();
    if (!live) {
      out(`no sgx daemon running\nlog: ${d.logFile()}`);
      return 1;
    }
    const info = live as typeof live & { projects?: string[] };
    out([`sgx daemon · pid ${live.pid} · http://127.0.0.1:${live.port} · ${live.version} build ${live.build}`, `log: ${d.logFile()}`, ...(info.projects?.length ? ["open:", ...info.projects.map((r) => `  ${r}`)] : [])].join("\n"));
    return 0;
  }
  if (rest.length) return usage(`unknown serve command ${rest[0]}`);
  const live = await d.ensureDaemon(root, { timeoutMs: 30_000, port });
  if (!live) {
    console.error(`sgx: the daemon did not start; see ${d.logFile()}`);
    return 1;
  }
  out(`sgx daemon · pid ${live.pid} · http://127.0.0.1:${live.port}\nfollowing ${d.logFile()} (Ctrl-C stops following; sgx serve stop stops the daemon)`);
  const tail = Bun.spawn(["tail", "-n", "20", "-F", d.logFile()], { stdout: "inherit", stderr: "inherit" });
  process.once("SIGINT", () => tail.kill());
  await tail.exited;
  return 0;
}

async function readStdin(): Promise<string> {
  return await new Response(Bun.stdin.stream()).text();
}

export async function runV2(root: string, args: string[], out: (s: string) => void = (s) => console.log(s), jsonFlag = false): Promise<number> {
  let p: Parsed;
  try {
    p = commandArgs(args);
  } catch (e) {
    console.error(`sgx: ${(e as Error).message}`);
    return 2;
  }
  const json = jsonFlag || p.flags.has("json");
  const [cmd, ...rest] = p.pos;
  const emit = (value: unknown, text: string): void => out(json ? JSON.stringify(value, null, 2) : text);
  if (cmd && !COMMANDS.has(cmd)) {
    const near = [...COMMANDS].find((c) => distance(c, cmd) <= 2);
    console.error(`sgx: no command "${cmd}"${near ? `; did you mean ${near}?` : ""} (sgx${SELF_PREFIX} help lists them)`);
    return 2;
  }
  if (cmd) {
    const allowed = new Set([...COMMON_FLAGS, ...(COMMAND_FLAGS[cmd] ?? [])]);
    const extra = [...p.flags.keys()].find((f) => !allowed.has(f));
    if (extra) {
      console.error(`sgx: ${cmd} doesn't take --${extra}${COMMAND_FLAGS[cmd] ? ` (it takes ${COMMAND_FLAGS[cmd]!.map((f) => `--${f}`).join(", ")})` : ""}`);
      return 2;
    }
  }
  if (cmd === "doctor") {
    const { doctor, renderDoctor } = await import("./doctor.ts");
    const { checkUpdates } = await import("./updates.ts");
    await checkUpdates();
    const report = doctor(root);
    emit(report, renderDoctor(report));
    return 0;
  }
  if (cmd === "metrics") {
    const report = metrics(root);
    emit(report, renderMetrics(report));
    return 0;
  }
  if (cmd === "feedback") {
    const [rating, file, ...query] = rest;
    if ((rating !== "helpful" && rating !== "irrelevant") || !file || !query.join(" ").trim() || !repoPath(root, file)) {
      return usage("feedback needs helpful|irrelevant, a repository file and the original query");
    }
    try {
      feedback(root, query.join(" "), file, rating === "helpful");
    } catch (err) {
      return usage((err as Error).message);
    }
    emit({ rating, file }, `Recorded ${rating} for ${file}`);
    return 0;
  }
  if (cmd === "across") {
    const { across, renderAcross } = await import("./across.ts");
    try {
      const result = await across(root, rest.join(" "), p.flags.get("repo") ?? [], p.flags.has("enabled"));
      emit(result, renderAcross(result));
      return result.projects.length ? 0 : 2;
    } catch (err) {
      return usage((err as Error).message);
    }
  }
  if (cmd === "relay" && rest[0] === "serve") {
    // The relay holds no repository of its own, so it starts without opening an index.
    const { serveRelay } = await import("./relay.ts");
    const r = serveRelay({ ...(one(p, "port") ? { port: Number(one(p, "port")) } : {}), ...(one(p, "token") ? { token: one(p, "token")! } : {}), ...(one(p, "data") ? { data: one(p, "data")! } : {}), ...(one(p, "host") ? { hostname: one(p, "host")! } : {}) });
    out(`relay listening on ${r.url}${one(p, "token") ? " (token required)" : ""}\nteammates run: sgx${SELF_PREFIX} relay join http://<this machine>:${new URL(r.url).port}${one(p, "token") ? " --token <token>" : ""}`);
    await new Promise(() => {});
  }
  if (!cmd || cmd === "help") {
    out(V2_HELP);
    return 0;
  }
  if (cmd === "hooks") {
    out(JSON.stringify(claudeHooks("sgx"), null, 2));
    return 0;
  }
  if (cmd === "status") {
    const status = statusOf(root);
    emit(status, renderStatus(status));
    return 0;
  }
  if (cmd === "init" && p.flags.has("global")) {
    if (p.flags.has("opencode")) return usage("init --global wires Claude Code, and Codex with --codex; opencode is wired per repository");
    const { initGlobal } = await import("./init.ts");
    const results = await initGlobal({ codex: p.flags.has("codex"), dryRun: p.flags.has("dry-run") });
    const scope = readEnabled();
    const after = scope.error ? `\n${scope.error}: sgx runs nowhere until it is fixed` : scope.list === null ? "\nNo enabled list: sgx runs in every repository. sgx enable or sgx toggle in a repository starts one." : "";
    emit(results, renderInit(results, p.flags.has("dry-run")) + after);
    return 0;
  }
  if (cmd === "eject" && p.flags.has("global")) {
    const { ejectGlobal } = await import("./init.ts");
    const results = await ejectGlobal({ dryRun: p.flags.has("dry-run") });
    emit(results, results.map((r) => r.note ? `${r.file}: ${r.note}` : `${r.file}: ${r.changes.length ? `${p.flags.has("dry-run") ? "would remove" : "removed"} ${r.changes.join("; ")}` : "nothing of sgx's"}`).join("\n") || "no global sgx wiring found");
    return 0;
  }
  if (cmd === "init") {
    const { initV2 } = await import("./init.ts");
    const codex = p.flags.has("codex");
    const opencode = p.flags.has("opencode");
    const results = await initV2(root, { claude: p.flags.has("claude") || (!codex && !opencode), codex, opencode, dryRun: p.flags.has("dry-run") });
    // With an enabled list, a repository left off it would get hooks that stay quiet.
    const scope = readEnabled();
    if (!scope.error && !enabledFor(root, scope)) {
      const dir = enabledTarget(root);
      if (!p.flags.has("dry-run")) setEnabled(dir, true);
      results.push({ file: configFile(), changes: [`add ${dir} to enabled`] });
    }
    if (!p.flags.has("dry-run")) (await import("./projects.ts")).rememberProject(root);
    emit(results, renderInit(results, p.flags.has("dry-run")));
    return 0;
  }
  if (cmd === "eject") {
    const { ejectV2 } = await import("./init.ts");
    const results = await ejectV2(root, { dryRun: p.flags.has("dry-run") });
    emit(results, results.map((r) => `${r.file}: ${r.changes.length ? `${p.flags.has("dry-run") ? "would remove" : "removed"} ${r.changes.join("; ")}` : "nothing of sgx's"}`).join("\n") || "no sgx wiring found");
    return 0;
  }
  if (cmd === "toggle") {
    try {
      if (rest.length > 1) throw new Error("toggle takes at most one project path");
      const dir = projectRoot(rest[0] ?? root);
      const { on } = setEnabled(dir, "toggle");
      emit({ file: configFile(), dir, enabled: on }, `sgx ${on ? "on" : "off"} · ${dir}\nHooks update on the next call. Restart existing MCP connections to refresh tools.`);
      return 0;
    } catch (err) {
      console.error(`sgx: ${(err as Error).message}. Use sgx toggle [project-path].`);
      return 2;
    }
  }
  if (cmd === "enable" || cmd === "disable") {
    let dir: string;
    try {
      dir = enabledTarget(rest[0] ?? root);
      const { list, changed } = setEnabled(dir, cmd === "enable");
      emit({ file: configFile(), dir, changed, enabled: list }, `${configFile()}: ${changed ? (cmd === "enable" ? "added" : "removed") : cmd === "enable" ? "already has" : "doesn't have"} ${dir}`);
      return 0;
    } catch (e) {
      console.error(`sgx: ${(e as Error).message}`);
      return 2;
    }
  }
  if (cmd === "enabled") {
    if (p.flags.has("prune")) {
      try {
        const removed = pruneEnabled();
        emit({ file: configFile(), removed }, removed.length ? `${configFile()}: removed ${removed.length} entr${removed.length === 1 ? "y" : "ies"} whose directory is gone\n${removed.map((r) => `  ${r}`).join("\n")}` : `${configFile()}: every entry still exists`);
        return 0;
      } catch (e) {
        console.error(`sgx: ${(e as Error).message}`);
        return 2;
      }
    }
    const scope = readEnabled();
    const { file, list, error, disabledProjects } = scope;
    const here = enabledFor(root, scope);
    const lines = error ? [`${error}`, "sgx's hook and MCP server run nowhere until it is fixed or deleted"] : list === null ? [`no enabled list in ${file}: sgx is on by default`] : [file, ...(list.length ? list.map((e) => `  ${e}`) : ["  (empty: sgx's hook and MCP server run nowhere)"])];
    if (disabledProjects.length) lines.push("Off for these checkouts", ...disabledProjects.map(p => "  " + p));
    emit({ file, enabled: list, disabledProjects, error: error ?? null, root, here }, [...lines, `${root}: ${here ? "on" : "off"}`].join("\n"));
    return 0;
  }
  if (cmd === "mcp") {
    if (process.env.SGX_MCP_BACKEND === "1") {
      const { serveIdleMcp, serveV2Mcp } = await import("./mcp.ts");
      await (enabledFor(root) ? serveV2Mcp(root) : serveIdleMcp());
    } else if (process.env.SGX_MCP_MODE === "local") {
      const { supervise } = await import("./supervisor.ts");
      await supervise(root);
    } else {
      const { relay } = await import("./mcp-relay.ts");
      await relay(root);
    }
    return 0;
  }
  if (cmd === "serve") return serve(root, rest, p, out);
  if (cmd === "ui") {
    const { ensureDaemon } = await import("./daemon.ts");
    const { projectId } = await import("./projects.ts");
    const port = one(p, "port");
    const d = await ensureDaemon(root, { timeoutMs: 30_000, ...(port ? { port: Number(port) } : {}) });
    if (!d) {
      console.error(`sgx: the daemon did not start; see ${(await import("./daemon.ts")).logFile()}`);
      return 1;
    }
    await fetch(`http://127.0.0.1:${d.port}/api/projects`, { method: "POST", body: JSON.stringify({ path: root }) }).catch(() => {});
    out(`sgx ui · ${root}\nhttp://127.0.0.1:${d.port}/?p=${projectId(root)}\nserved by the sgx daemon (pid ${d.pid}); sgx serve stop stops it`);
    return 0;
  }
  // Outside the enabled list the hook answers nothing, before the index is opened (or created).
  if (cmd === "hook" && !enabledFor(root)) {
    await readStdin().catch(() => "");
    return 0;
  }
  // A daemon that died without `sgx serve stop` comes back on the next hook, for HTTP clients.
  if (cmd === "hook") (await import("./daemon.ts")).reviveDaemon(root);
  // Paths name files in this repository; one outside it is refused before anything is read or indexed.
  const outside = (cmd === "symbols" ? rest : cmd === "brief" ? rest.filter(looksLikePath) : cmd === "graph" && rest.length === 1 && /^(\/|~|\.\.(\/|$))|\/\.\.(\/|$)/.test(rest[0]!) ? rest : []).find((a) => repoPath(root, a) === null);
  if (outside !== undefined) {
    console.error(`sgx: ${outside} is outside the repository (${root})`);
    return 2;
  }
  // The hook neither creates nor seeds the index: in a checkout without one it reads an empty one in
  // memory and starts `sgx index` in the background when a sibling can seed it. Everything else
  // starts a new checkout's index from a sibling's (src/index/seed.ts).
  const hookGraph = (): Graph => {
    if (existsSync(graphPath(root))) return openGraph(root);
    startBackgroundSeed(root, graphPath(root));
    return memoryGraph(root);
  };
  const graph = cmd === "hook" ? hookGraph() : openGraph(root, { seed: seedIndex });
  try {
    // The hook must answer in milliseconds; it reads the index as it is and never refreshes it.
    if (cmd === "hook") {
      let input: HookInput = {};
      try {
        input = JSON.parse((await readStdin()) || "{}");
      } catch {
        return 0;
      }
      const res = await handleHook(graph, input);
      if (input.hook_event_name === "SessionStart" || input.hook_event_name === "UserPromptSubmit") {
        const { sessionWarning } = await import("./session-health.ts");
        const { startUpdateCheck, updateReminder } = await import("./updates.ts");
        startUpdateCheck();
        const warning = [sessionWarning(graph, input), updateReminder()].filter(Boolean).join("\n");
        if (warning) {
          const additionalContext = [res?.hookSpecificOutput.additionalContext, warning].filter(Boolean).join("\n\n");
          out(JSON.stringify({ systemMessage: warning, hookSpecificOutput: { hookEventName: input.hook_event_name, additionalContext } }));
          return 0;
        }
      }
      if (res) out(JSON.stringify(res));
      return 0;
    }
    // Incremental: files whose hash is unchanged are skipped, so this costs a stat pass, and answers
    // are about the code as it is now rather than as it was when something last indexed it.
    if (!p.flags.has("no-refresh")) {
      try {
        // `symbols` on files re-indexes just those files, so a caller polling a few anchors pays for those.
        const files = cmd === "symbols" ? symbolFiles(root, rest) : null;
        if (files) await indexRepo(graph, { files, skipGit: true });
        else await indexRepo(graph);
        if (!files) await linkCommits(graph);
      } catch (err) {
        // Another refresh (a second command, or the UI or MCP server's watcher) can hold the index
        // past the wait. A graph one edit behind beats a command that dies, so answer from what is indexed.
        const code = (err as { code?: unknown } | null)?.code;
        if (code !== "SQLITE_BUSY" && code !== "SGX_INDEX_BUSY") throw err;
        console.error("sgx: the index is busy in another process; answering from it as last indexed");
      }
    }
    switch (cmd) {
      case "learn": {
        const promote = one(p, "promote");
        const dismiss = one(p, "dismiss");
        if (rest.length || (promote && dismiss)) return usage("learn takes --promote <id> or --dismiss <id>");
        try {
          const report = learn(graph, promote || dismiss ? [] : readSessions(root), { promote, dismiss, dryRun: p.flags.has("dry-run") });
          emit(report, renderLearn(report));
        } catch (err) {
          return usage((err as Error).message);
        }
        return 0;
      }
      case "impact":
      case "trace": {
        const depth = Number(one(p, "depth") ?? 8);
        const query = rest.join(" ").trim();
        if (!query || !Number.isInteger(depth) || depth < 1 || depth > 10) return usage(`${cmd} needs a query and an optional --depth from 1 to 10`);
        const result = await trace(graph, query, { reverse: cmd === "impact", depth });
        emit(result, renderTrace(result));
        return 0;
      }
      case "ask": {
        const q = rest.join(" ").trim();
        if (!q) return usage("ask needs a question");
        const notes = readNotes(root, graph);
        const sessions = readSessions(root);
        const a = await ask(graph, buildAtlas(graph, notes, sessions), notes, sessions, q, readReviews(root));
        if (p.flags.has("explain")) {
          const { explain } = await import("./ask.ts");
          const { ClaudeCli } = await import("./distill.ts");
          const e = await explain(a, new ClaudeCli(one(p, "model") ?? "sonnet"));
          emit(e, `${e.text}\n\n${e.sources.map((x) => `[${x.n}] ${x.kind} ${x.label}  ${x.ref}`).join("\n")}`);
          return 0;
        }
        emit(a, renderAnswer(a));
        return 0;
      }
      case "brief": {
        if (!rest.length) return usage("brief needs paths or a task");
        const notes = readNotes(root, graph);
        const sessions = readSessions(root);
        // Arguments that exist, or read as paths, are paths: a missing one gets an empty brief, so a
        // caller asking about paths always gets the paths shape. Anything else is a task in prose.
        const asPaths = rest.filter((r) => looksLikePath(r) || existsSync(join(root, repoPath(root, r) ?? r)));
        let paths = asPaths.length === rest.length || asPaths.some((r) => existsSync(join(root, repoPath(root, r)!))) ? asPaths.map((r) => repoPath(root, r)!) : [];
        if (!paths.length) {
          const a = await ask(graph, buildAtlas(graph, notes, sessions), notes, sessions, rest.join(" "));
          paths = [...new Set(a.symbols.map((s) => s.path))].slice(0, 3);
          if (!paths.length) {
            emit(a, renderAnswer(a));
            return 0;
          }
        }
        const b = briefPaths(graph, notes, sessions, paths);
        emit(b, renderBrief(b));
        return 0;
      }
      case "symbols": {
        if (!rest.length) return usage("symbols needs paths");
        const rows = symbolsIn(graph, rest.map((r) => repoPath(root, r)!));
        emit(rows, rows.length ? rows.map((r) => `${r.path}:${r.line}-${r.end}  ${r.kind.padEnd(9)} ${r.qualname}${r.exported ? "  exported" : ""}  ${r.hash.slice(0, 8)}`).join("\n") : "no symbols in those paths");
        return 0;
      }
      case "note": {
        const [kind, ...title] = rest;
        if (!kind || !KINDS.includes(kind as NoteKind)) return usage(`note needs a kind: ${KINDS.join(", ")}`);
        if (!title.length) return usage("note needs a title");
        let body = one(p, "body") ?? "";
        if (body === "-") body = await readStdin();
        const status = (one(p, "status") ?? "proposed") as NoteStatus;
        if (!STATUSES.includes(status)) return usage(`--status must be one of ${STATUSES.join(", ")}`);
        const { note, unknown } = writeNote(root, graph, {
          kind: kind as NoteKind,
          title: title.join(" "),
          body,
          anchors: p.flags.get("on") ?? [],
          by: one(p, "by") ?? author(root),
          status,
          ...(one(p, "supersedes") ? { supersedes: one(p, "supersedes")! } : {}),
        });
        emit({ note, unknown }, `wrote ${note.file} (${note.kind}, ${note.status})${unknown.length ? `\nnot in the index, kept unpinned: ${unknown.join(", ")}` : ""}`);
        return 0;
      }
      case "notes": {
        const kind = one(p, "kind");
        const status = one(p, "status");
        const rows = readNotes(root, graph)
          .filter((n) => (!kind || n.kind === kind) && (!status || n.status === status))
          .map((n) => ({ ...n, freshness: n.source === "note" ? freshness(anchorStates(graph, n)) : "current" }))
          .filter((n) => !p.flags.has("changed") || n.freshness !== "current");
        emit(rows, rows.length ? rows.map((n) => `${n.kind.padEnd(8)} ${n.status.padEnd(8)} ${n.freshness === "current" ? "        " : n.freshness.padEnd(8)} ${n.title}  ${n.file}`).join("\n") : "no notes");
        return 0;
      }
      case "accept":
      case "retire": {
        const slug = rest[0];
        if (!slug) return usage(`${cmd} needs a note slug`);
        const n = updateNote(root, graph, slug, { status: cmd === "accept" ? "accepted" : "retired" });
        emit(n, `${n.file}: ${n.status}`);
        return 0;
      }
      case "answer": {
        const [slug, ...choice] = rest;
        const note = slug ? findNote(readNotes(root), slug) : undefined;
        if (!note || note.kind !== "question") return usage("answer needs the slug of a question and the choice");
        if (!choice.length) return usage("answer needs the choice");
        const n = updateNote(root, graph, note.slug, { kind: "decision", status: "accepted", body: `${note.body}\n\nDecision: ${choice.join(" ")} (${author(root)})`.trim() });
        emit(n, `${n.file}: decided, ${choice.join(" ")}`);
        return 0;
      }
      case "review": {
        const r = await buildReview(graph, readNotes(root, graph), readSessions(root), { ...(one(p, "base") ? { base: one(p, "base")! } : {}) });
        if (p.flags.has("save")) {
          const verdict = one(p, "verdict") as Verdict | undefined;
          if (!verdict || !VERDICTS.includes(verdict)) return usage(`--save needs --verdict ${VERDICTS.join("|")}`);
          const head = gitSync(root, ["rev-parse", "HEAD"]).stdout.trim();
          const saved = saveReview(root, r, { verdict, comment: one(p, "comment") ?? "", by: author(root), head });
          emit(saved, `wrote ${saved.file} (${saved.verdict})`);
          return 0;
        }
        emit(r, renderReview(r, { markdown: p.flags.has("pr") }));
        return 0;
      }
      case "graph": {
        const q = rest.join(" ").trim();
        if (!q) return usage("graph needs a node: an id, a path, path#symbol, a sha, a note slug or text to search");
        const notes = readNotes(root, graph);
        const sessions = readSessions(root);
        const view = new GraphView({ graph, notes, reviews: readReviews(root), sessions, atlas: buildAtlas(graph, notes, sessions) });
        const id = view.resolve(isAbsolute(q) ? (repoPath(root, q) ?? q) : q);
        const hood = id ? view.neighbourhood(id) : null;
        if (!hood) {
          console.error(`sgx: nothing in the graph matches "${q}"`);
          return 1;
        }
        if (p.flags.has("mermaid")) {
          const { renderMermaid } = await import("./graph.ts");
          out(renderMermaid(hood));
          return 0;
        }
        emit(hood, renderNeighbourhood(hood));
        return 0;
      }
      case "sessions": {
        const limit = Number(one(p, "limit") ?? 15);
        if (!Number.isInteger(limit) || limit < 1) return usage("--limit needs a positive integer");
        const ss = readSessions(root).slice(0, limit);
        emit(
          ss.map(({ events: _e, ...s }) => s),
          ss
            .map((s) => {
              const tests = s.commands.filter((c) => c.kind === "test");
              const t = tests.length ? `, tests ${tests.filter((c) => c.ok).length}/${tests.length} passed` : "";
              return `${s.state === "working" ? "●" : " "} ${s.agent.padEnd(6)} ${new Date(s.ended).toISOString().slice(0, 16).replace("T", " ")}  ${s.edited.length} file${s.edited.length === 1 ? "" : "s"} edited${t}  ${s.intent.replace(/\s+/g, " ").slice(0, 90)}`;
            })
            .join("\n") || "no sessions found for this repository",
        );
        return 0;
      }
      case "distill": {
        const id = rest[0];
        if (!id) return usage("distill needs a session id (or its first characters) from sgx sessions");
        const sessions = readSessions(root);
        const s = sessions.find((x) => x.id === id) ?? sessions.find((x) => x.id.startsWith(id));
        if (!s) return usage(`no session ${id}`);
        const { distill, ClaudeCli } = await import("./distill.ts");
        const r = await distill(graph, s, readNotes(root, graph), new ClaudeCli(one(p, "model") ?? "sonnet"), { dryRun: p.flags.has("dry-run") });
        const lines = [
          ...(p.flags.has("dry-run") ? r.drafts.map((d) => `would write ${d.kind}: ${d.title}${d.anchors.length ? `  [${d.anchors.join(", ")}]` : ""}\n  ${d.body}`) : r.written.map((n) => `wrote ${n.file} (${n.kind}, proposed)`)),
          ...r.rejected.map((x) => `skipped: ${x}`),
        ];
        emit(r, lines.length ? lines.join("\n") : `${r.model} found nothing worth a note in this session`);
        return 0;
      }
      case "relay": {
        const relay = await import("./relay.ts");
        const sub = rest[0];
        if (sub === "join") {
          if (!rest[1]) return usage("relay join needs the relay's URL");
          const c = relay.joinRelay(root, rest[1], { ...(one(p, "token") ? { token: one(p, "token")! } : {}), ...(one(p, "name") ? { name: one(p, "name")! } : {}) });
          const cache = await relay.syncRelay(graph, readSessions(root), relay.relayPerson(root));
          out(cache?.error ? `joined ${c.url}, but the first sync failed: ${cache.error}` : `joined ${c.url}; ${cache?.sessions.length ?? 0} teammate session${cache?.sessions.length === 1 ? "" : "s"} in the last day. The UI and the MCP server sync every 30 seconds.`);
          return cache?.error ? 1 : 0;
        }
        if (sub === "leave") {
          out(relay.leaveRelay(root) ? "left the relay; nothing more is sent" : "not joined to a relay");
          return 0;
        }
        if (sub === "status" || !sub) {
          const c = relay.readRelayConfig(root);
          if (!c) return usage("not joined to a relay: sgx relay join <url>");
          const cache = await relay.syncRelay(graph, readSessions(root), relay.relayPerson(root));
          const team = relay.teammates(root);
          emit({ relay: c.url, error: cache?.error, team }, [`relay ${c.url}${cache?.error ? `: ${cache.error}` : ""}`, ...(team.length ? team.map((s) => `${s.state === "working" ? "working" : "ended  "} ${s.person} · ${s.agent}${s.branch ? ` · ${s.branch}` : ""}: ${s.intent.slice(0, 80)}  [${s.files.slice(0, 3).join(", ")}${s.files.length > 3 ? ", …" : ""}]`) : ["no teammate sessions in the last day"])].join("\n"));
          return 0;
        }
        return usage(`unknown relay command ${sub}`);
      }
      case "handoff": {
        const id = rest[0];
        const sessions = readSessions(root);
        const s = id ? (sessions.find((x) => x.id === id) ?? sessions.find((x) => x.id.startsWith(id))) : sessions.find((x) => x.state === "ended" && x.edited.length);
        if (!s) return usage(id ? `no session ${id}` : "no finished session with edits to hand off");
        const { buildHandoff, renderHandoff } = await import("./handoff.ts");
        const h = buildHandoff(graph, s, readNotes(root, graph));
        emit(h, renderHandoff(h));
        return 0;
      }
      case "digest": {
        const days = Number(one(p, "days") ?? 7);
        if (!Number.isInteger(days) || days < 1) return usage("--days needs a positive integer");
        const notes = readNotes(root, graph);
        const sessions = readSessions(root);
        const { buildDigest, renderDigest } = await import("./handoff.ts");
        const d = buildDigest(graph, buildAtlas(graph, notes, sessions), notes, sessions, readReviews(root), days);
        emit(d, renderDigest(d));
        return 0;
      }
      case "gaps": {
        const notes = readNotes(root, graph);
        const sessions = readSessions(root);
        const { knowledgeGaps } = await import("./handoff.ts");
        const g = knowledgeGaps(buildAtlas(graph, notes, sessions), notes);
        emit(g, g.length ? g.map((x) => `${x.key.padEnd(18)} ${String(x.commits90).padStart(3)} commits/90d  ${x.sessions14} agent session${x.sessions14 === 1 ? "" : "s"}/14d  no decisions, rules or gotchas yet`).join("\n") : "every busy area has at least one note");
        return 0;
      }
      case "reanchor": {
        const { reanchorNotes } = await import("./notes.ts");
        const r = reanchorNotes(root, graph, { dryRun: p.flags.has("dry-run") });
        emit(r, [...r.moved.map((m) => `${p.flags.has("dry-run") ? "would move" : "moved"} ${m.slug}: ${m.from} → ${m.to} (${m.how})`), ...r.ambiguous.map((x) => `ambiguous, left alone: ${x}`)].join("\n") || "every symbol anchor still resolves");
        return 0;
      }
      case "import-v1": {
        const { importV1 } = await import("./migrate.ts");
        const r = importV1(graph, { dryRun: p.flags.has("dry-run") });
        emit(r, [...r.written.map((n) => `${p.flags.has("dry-run") ? "would import" : "imported"} ${n.kind} (${n.status}): ${n.title}`), ...r.skipped.map((x) => `skipped ${x}`)].join("\n") || "nothing in v1's notes or map to import");
        return 0;
      }
      case "index": {
        const s = graph.stmt<{ files: number; symbols: number }, []>("SELECT (SELECT count(*) FROM files) AS files, (SELECT count(*) FROM symbols) AS symbols").get()!;
        // Vectors for search: the model is fetched once on the first index, then this embeds only what changed.
        const t0 = performance.now();
        const v = await embedIndex(graph, { download: true, log: (m) => console.error(`sgx: ${m}`) });
        const vectors = v ? { model: v.embedder.model, embedded: v.embedded, current: v.vectors, of: v.docs, ms: Math.round(performance.now() - t0) } : null;
        const line = vectors ? `; vectors ${vectors.current} of ${vectors.of} (${vectors.embedded} embedded in ${(vectors.ms / 1000).toFixed(1)}s)` : "; keyword search only";
        emit({ epoch: graph.epoch(), ...s, vectors }, `indexed ${root}: ${s.files} files, ${s.symbols} symbols, epoch ${graph.epoch()}${line}`);
        return 0;
      }
      case "read":
      case "explore": {
        const budget = p.flags.has("budget") ? Number(one(p, "budget")) : undefined;
        try {
          if (cmd === "read") {
            const result = readBatch(graph, rest, budget);
            emit(result, renderBatch(result));
            return result.readings.length ? 0 : 1;
          }
          const v = await embedIndex(graph, { maxStale: 200 });
          const result = await explore(graph, rest.join(" "), { budget, notes: readNotes(root, graph), embedder: v?.embedder ?? null });
          emit(result, renderFeature(result));
          return 0;
        } catch (err) {
          return usage((err as Error).message);
        }
      }
      case "context": {
        const q = rest.join(" ").trim();
        if (!q) return usage("context needs a request");
        const v = await embedIndex(graph, { maxStale: 200 });
        const budget = Number(one(p, "budget") ?? 5000);
        if (!Number.isInteger(budget) || budget <= 0) return usage("--budget must be a positive integer");
        const pack = await promptContext(graph, q, { notes: readNotes(root, graph), embedder: v?.embedder ?? null, budget });
        emit(pack, pack.text || "nothing in the index is worth adding for this request");
        return 0;
      }
      case "find": {
        const q = rest.join(" ").trim();
        if (!q) return usage("find needs a question or a name");
        // Embeds what an edit changed since the last index, but never a whole unembedded checkout.
        const v = await embedIndex(graph, { maxStale: 200 });
        const r = await find(graph, q, { notes: readNotes(root, graph), embedder: v?.embedder ?? null, limit: Number(one(p, "limit") ?? 5) });
        emit(r, renderFind(r));
        return 0;
      }
      case "github": {
        if (rest[0] !== "sync") return usage("github has one command: sync");
        const { syncGithub } = await import("../github/sync.ts");
        const r = await syncGithub(graph);
        emit(r, `${r.slug}: ${r.pulls} pull requests (${r.open} open), ${r.issues} issues (${r.openIssues} open) from ${r.provider}`);
        return 0;
      }
      case "areas": {
        const at = buildAtlas(graph, readNotes(root, graph), readSessions(root));
        emit(at, [`${at.project.name}: ${at.project.summary}`, "", ...at.areas.map((a) => `${a.key.padEnd(18)} ${String(a.files).padStart(3)} files  ${String(a.commits90).padStart(3)} commits/90d  ${a.purpose || "no description yet"}`)].join("\n"));
        return 0;
      }
      default:
        return usage(`unknown command ${cmd}`);
    }
  } finally {
    graph.close();
  }
}

export interface SymbolRow {
  path: string;
  qualname: string;
  kind: string;
  line: number;
  end: number;
  /** The full body hash; a note anchor pins its first eight characters. */
  hash: string;
  exported: boolean;
}

/** Repo-relative paths when every argument is a file or a missing path; null when one is a directory. */
function symbolFiles(root: string, args: string[]): string[] | null {
  const paths = args.map((a) => repoPath(root, a)!);
  return paths.some((p) => p === "" || (existsSync(join(root, p)) && statSync(join(root, p)).isDirectory())) ? null : paths;
}

/** Symbols in each path, a file or everything under a directory, in file and line order. */
export function symbolsIn(graph: Graph, paths: string[]): SymbolRow[] {
  const stmt = graph.stmt<{ path: string; qualname: string; kind: string; start_line: number; end_line: number; body_hash: string; exported: number }, [string]>(
    "SELECT f.path, s.qualname, s.kind, s.start_line, s.end_line, s.body_hash, s.exported FROM symbols s JOIN files f ON f.id = s.file_id WHERE ?1 = '' OR f.path = ?1 OR substr(f.path, 1, length(?1) + 1) = ?1 || '/' ORDER BY f.path, s.start_line, s.id",
  );
  const seen = new Set<string>();
  const out: SymbolRow[] = [];
  for (const path of paths) {
    for (const r of stmt.all(path)) {
      const key = `${r.path}\0${r.qualname}\0${r.start_line}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ path: r.path, qualname: r.qualname, kind: r.kind, line: r.start_line, end: r.end_line, hash: r.body_hash, exported: r.exported === 1 });
    }
  }
  return out;
}

const renderInit = (results: InitResult[], dryRun: boolean): string =>
  results.map((r) => (r.note ? `${r.file}: ${r.note}` : r.changes.length ? `${r.file}: ${dryRun ? "would " : ""}${r.changes.join("; ")}` : `${r.file}: already wired`)).join("\n");

export interface Status {
  root: string;
  on: boolean;
  why: string;
  tools: string[];
}

/** What `sgx status` and `/sgx` report: on or off here, the configuration that decides it, and the MCP tools offered. */
export function statusOf(root: string): Status {
  const { on, why } = enabledReason(root);
  return { root, on, why, tools: on ? offeredTools(root) : [] };
}

export function renderStatus(s: Status): string {
  return [
    `sgx ${s.on ? "on" : "off"} · ${s.root}`,
    `  ${s.why}`,
    `  MCP tools: ${s.on ? s.tools.join(", ") || "none (sgx.json mcpTools or SGX_MCP_TOOLS lists none)" : "none while off; the hooks stay quiet too"}`,
    `  ${s.on ? "Switch off" : "Switch on"}: sgx toggle, then reconnect the sgx MCP server (/mcp)`,
    "",
    V2_HELP,
  ].join("\n");
}

function usage(msg: string): number {
  console.error(`sgx: ${msg}\n\n${V2_HELP}`);
  return 2;
}

export function withGraph<T>(root: string, fn: (g: Graph) => T): T {
  const g = openGraph(root);
  try {
    return fn(g);
  } finally {
    g.close();
  }
}
