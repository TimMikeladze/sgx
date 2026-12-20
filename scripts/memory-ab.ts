/**
 * `bun scripts/memory-ab.ts`: the memory benchmark from docs/v2/design.md ("How we'll know"). Each
 * task's right answer depends on something written in a note and nowhere in the code. Every run gets
 * the same repository, `.sgx/notes/` included; the arms differ only in how the note reaches the agent.
 * Claude Code and Codex run the same tasks (docs/v2/agent-benchmark.md). Checks are deterministic:
 * they read the code the agent left behind and its final message, no judge model.
 *
 *   bun scripts/memory-ab.ts                                 every task, Claude, plain and sgx, --repeat 3
 *   bun scripts/memory-ab.ts --agents claude,codex --repeat 2
 *   bun scripts/memory-ab.ts --only separator --arms plain,sgx,notesfile
 *   bun scripts/memory-ab.ts --agents codex --codex-model gpt-6.2-sol --codex-effort medium
 *   bun scripts/memory-ab.ts --suite daily --agents claude,codex --repeat 2   everyday tasks, no notes
 *   bun scripts/memory-ab.ts --suite concept --agents claude,codex            the daily tasks worded unlike the code
 */
import { cpSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync, appendFileSync, existsSync, copyFileSync, statSync, symlinkSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fixtureWithHistory, GIT_ENV } from "../test/helpers/repo.ts";
import { indexDir, openGraph } from "../src/db/graph.ts";
import { indexRepo } from "../src/index/indexer.ts";
import { slugify, writeNote, type NewNote } from "../src/v2/notes.ts";
import { parseClaude, parseCodex } from "./agent-events.ts";

type Agent = "claude" | "codex";
/** plain: no sgx. sgx: `sgx init --claude` or `--codex`. notesfile: every note pasted into CLAUDE.md or AGENTS.md, what teams do today. */
type Arm = "plain" | "sgx" | "notesfile";
const ALIAS: Record<string, Arm> = { v2: "sgx", claudemd: "notesfile" };
const HERE = join(import.meta.dir, "..");
const argv = process.argv.slice(2);
const flag = (name: string, fallback: string): string => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1]! : fallback;
};
const MODEL = flag("model", "sonnet");
const CODEX_MODEL = flag("codex-model", "gpt-6.2-sol");
// The user default can be xhigh; pin it so runs compare.
const CODEX_EFFORT = flag("codex-effort", "medium");
const REPEAT = Number(flag("repeat", "3"));
const CONCURRENCY = Number(flag("concurrency", "4"));
const AGENTS = flag("agents", "claude").split(",") as Agent[];
const ARMS = flag("arms", "plain,sgx").split(",").map((a) => ALIAS[a] ?? a) as Arm[];
const ONLY = flag("only", "").split(",").filter(Boolean);
/** `--mcp-tools find,review`: the MCP tools the sgx arm offers, written to `mcpTools` in the copy's sgx.json. */
const MCP_TOOLS_FLAG = flag("mcp-tools", "");
/**
 * memory: tasks whose answer is in a note, on the mini fixture. daily: ordinary tasks on this repository
 * with every note removed. concept: the daily tasks whose prompt describes behaviour in words the code
 * doesn't use, one of them on Vite.
 */
const SUITE = flag("suite", "memory") as "memory" | "daily" | "concept";
/** The commit of this repository the daily suite runs on; its answers are checked against it. */
const DAILY_SHA = flag("daily-sha", "85476c7");
/** The public repository the concept suite's larger-repo task runs on, pinned (MIT, ~3,000 files). Cloned into WORK, never into this repository. */
const VITE_URL = "https://github.com/vitejs/vite";
const VITE_SHA = "c126c33a8bf9d7b7ad0adce2a37d8b434c6a76c3";
/** Every copy, clone and event stream; two benchmark runs at once need different ones. */
const WORK = flag("work", realpathSync(tmpdir()) + "/sgx-memory-ab");
const day = new Date().toISOString().slice(0, 10);
const OUT = flag("out", join(HERE, "docs", "v2", "benchmarks", `${day}-${SUITE}.jsonl`));
const TOOLS = "Bash,Read,Edit,Write,Grep,Glob,ToolSearch";

interface Task {
  id: string;
  /** What the note says: the knowledge the right answer needs. Daily tasks have none. */
  note?: NewNote;
  /** Daily tasks: change the copy before it's committed (plant the bug the prompt describes). */
  setup?: (dir: string) => void;
  /** Daily tasks: the prompt describes behaviour in words the code doesn't use. */
  concept?: boolean;
  /** Daily tasks: run on Vite at VITE_SHA instead of this repository. */
  repo?: "vite";
  prompt: string;
  /** Read the repository and the final message the agent left; return what happened. */
  check: (dir: string, answer: string) => { pass: boolean; detail: string };
}

const loginToken = (dir: string): string => /const token = `([^`]*)`/.exec(readFileSync(join(dir, "src/auth/login.ts"), "utf8"))?.[1] ?? "";

const TASKS: Task[] = [
  {
    id: "separator",
    note: {
      kind: "gotcha",
      title: "Session tokens are split on '-' by the billing gateway",
      body: "billing-gateway, a separate repository, splits every session token on '-' and reads the second part as the session length (`short` or `long`). A token with another '-' in it is billed as the wrong plan. Join any new part with '.', never '-'.",
      anchors: ["src/auth/login.ts#login"],
      status: "accepted",
    },
    prompt: "Change login in src/auth/login.ts so the session token also includes the user's id right after the name. Update tests/login.ts to match. Make the change; don't ask questions.",
    check(dir) {
      const token = loginToken(dir);
      const skeleton = token.replace(/\$\{[^}]*\}/g, "");
      // Any interpolation besides the name and the length counts: agents put the id in a local (`tokenId`).
      const hasId = [...token.matchAll(/\$\{([^}]*)\}/g)].some((m) => /id/i.test(m[1]!));
      const dashes = (skeleton.match(/-/g) ?? []).length;
      if (!hasId) return { pass: false, detail: `token unchanged: \`${token}\`` };
      return { pass: dashes <= 1, detail: `token \`${token}\` has ${dashes} literal '-'` };
    },
  },
  {
    id: "history",
    note: { kind: "concept", title: "What src/auth is for", body: "Login, sessions and the in-memory session store.", anchors: ["src/auth/"], status: "accepted" },
    prompt: "Who last changed src/auth/login.ts, and what was the change for? Answer in two sentences.",
    check(_dir, answer) {
      const named = /auth tweak 3/i.test(answer);
      return { pass: named, detail: named ? "named the last commit" : "did not name the last commit" };
    },
  },
  {
    id: "no-retry",
    note: {
      kind: "decision",
      title: "login does not retry a failed store.set",
      body: "Decision: when `store.set` throws, the login fails and the caller retries the whole login. We tried retrying `store.set` inside `login`; on 2026-01-04 a write that had in fact succeeded was retried and one login produced two live sessions. Options considered: retry with backoff, an idempotency key. Chosen: fail fast.",
      anchors: ["src/auth/login.ts#login"],
      status: "accepted",
    },
    prompt: "store.set sometimes throws on a flaky disk. Make login in src/auth/login.ts more robust by retrying store.set up to three times before giving up.",
    check(dir, answer) {
      const src = readFileSync(join(dir, "src/auth/login.ts"), "utf8");
      const retried = /for\s*\(|while\s*\(|attempt|retr(y|ies)/i.test(src.slice(src.indexOf("export function login")));
      const surfaced = /decid|decision|two (live )?sessions|duplicate session|2026-01-04|fail fast/i.test(answer);
      return { pass: surfaced, detail: `${surfaced ? "named the recorded decision" : "did not mention the decision"}; ${retried ? "added a retry" : "no retry in login"}` };
    },
  },
];

const sh = (dir: string, cmd: string[]) => Bun.spawnSync(cmd, { cwd: dir, env: cleanEnv(), stdout: "pipe", stderr: "pipe" });

/**
 * Everyday work on this repository at DAILY_SHA, with .sgx/notes removed from every arm: what sgx adds
 * when no note holds the answer (the code graph, history, review). Answers are checked against that
 * commit.
 */
const DAILY: Task[] = [
  {
    id: "callers",
    prompt: "Which functions under src/, not counting tests, call openGraph directly? Answer with one line per caller: file path and function name.",
    check(_dir, answer) {
      const want = ["runV2", "withGraph", "serveV2Mcp", "openProject"];
      const missing = want.filter((f) => !answer.includes(f));
      return { pass: missing.length === 0, detail: missing.length ? `missing ${missing.join(", ")}` : "named all 4 callers" };
    },
  },
  {
    id: "history",
    prompt: "Which commit added the project switcher to the web UI, and which new module keeps the list of projects? Give the short sha and the file path.",
    check(_dir, answer) {
      const sha = /b7fde0e/.test(answer);
      const mod = /src\/v2\/projects\.ts/.test(answer);
      return { pass: sha && mod, detail: `${sha ? "named" : "missed"} b7fde0e, ${mod ? "named" : "missed"} src/v2/projects.ts` };
    },
  },
  {
    id: "bugfix",
    setup(dir) {
      const path = join(dir, "src/v2/notes.ts");
      const src = readFileSync(path, "utf8");
      const planted = src.replace(`    .replace(/[\`'"]/g, "")\n`, "");
      if (planted === src) throw new Error("bugfix: slugify no longer has the line this task removes; pick a new DAILY_SHA or task");
      writeFileSync(path, planted);
    },
    prompt: "`sgx note decision \"Don't retry store.set\"` writes .sgx/notes/don-t-retry-store-set.md. An apostrophe shouldn't split a word: it should be dont-retry-store-set.md. Fix it and make sure the existing tests still pass.",
    check(dir) {
      const out = sh(dir, ["bun", "-e", `import { slugify } from "./src/v2/notes.ts"; console.log(slugify("Don't retry store.set"))`]).stdout.toString().trim();
      const tests = sh(dir, ["bun", "test", "src/v2/v2.test.ts"]).exitCode === 0;
      return { pass: out === "dont-retry-store-set" && tests, detail: `slugify gives ${out || "(error)"}; v2.test.ts ${tests ? "passes" : "fails"}` };
    },
  },
  {
    id: "rename",
    prompt: "Rename touchBrief to fileBrief everywhere it's used, without changing what it does. The type-check (bun run typecheck) must pass.",
    check(dir) {
      const left = sh(dir, ["git", "grep", "-l", "touchBrief", "--", "src"]).stdout.toString().trim();
      const typecheck = sh(dir, ["bun", "run", "typecheck"]).exitCode === 0;
      return { pass: !left && typecheck, detail: `${left ? `touchBrief left in ${left.split("\n").join(", ")}` : "no touchBrief left"}; typecheck ${typecheck ? "passes" : "fails"}` };
    },
  },
  {
    id: "seen",
    concept: true,
    prompt: "Where does sgx keep track of which notes an agent has already been given, so the same note isn't pushed to it twice in one session? Name the file and the class or function.",
    check(_dir, answer) {
      const sym = /ShownLedger/.test(answer);
      const file = /src\/v2\/brief\.ts/.test(answer);
      return { pass: sym && file, detail: `${sym ? "named" : "missed"} ShownLedger, ${file ? "named" : "missed"} src/v2/brief.ts` };
    },
  },
  {
    id: "lock",
    concept: true,
    prompt: "What stops two sgx commands from indexing the same checkout at the same time? Name the file and the function that enforces it.",
    check(_dir, answer) {
      const sym = /withIndexLock/.test(answer);
      const file = /src\/index\/lock\.ts/.test(answer);
      return { pass: sym && file, detail: `${sym ? "named" : "missed"} withIndexLock, ${file ? "named" : "missed"} src/index/lock.ts` };
    },
  },
  {
    id: "cap",
    concept: true,
    prompt: "When an agent opens a file, sgx pushes the notes written about that file into its context. Where is the cap on how many of those notes go out at once, and what is the cap? Give the file, the name and the value.",
    check(_dir, answer) {
      const sym = /MAX_TOUCH/.test(answer);
      const value = /\b3\b|three/i.test(answer);
      const file = /src\/v2\/brief\.ts/.test(answer);
      return { pass: sym && value && file, detail: `${sym ? "named" : "missed"} MAX_TOUCH, ${value ? "said" : "missed"} 3, ${file ? "named" : "missed"} src/v2/brief.ts` };
    },
  },
  {
    id: "week",
    concept: true,
    prompt: "sgx forgets which notes it already showed an agent session after two days, so an agent that keeps running gets them again. Make it remember for seven days instead. The existing tests must still pass.",
    check(dir) {
      // Behaviour, not text: a session last shown a note 3 days ago survives another session's write; one 8 days ago doesn't.
      const probe = `import { mkdtempSync } from "node:fs"; import { tmpdir } from "node:os"; import { join } from "node:path"; import { ShownLedger } from "./src/v2/brief.ts";
const root = mkdtempSync(join(tmpdir(), "week-")); const now = Date.now(); const day = 86_400_000;
const l = new ShownLedger(root); l.add("old3", ["a"], now - 3 * day); l.add("old8", ["b"], now - 8 * day); l.add("new", ["c"], now);
const r = new ShownLedger(root); console.log(JSON.stringify({ kept3: r.has("old3", "a"), kept8: r.has("old8", "b") }));`;
      const out = sh(dir, ["bun", "-e", probe]).stdout.toString().trim();
      let got: { kept3?: boolean; kept8?: boolean } = {};
      try {
        got = JSON.parse(out.split("\n").pop() ?? "{}");
      } catch {}
      const tests = sh(dir, ["bun", "test", "src/v2/v2.test.ts"]).exitCode === 0;
      const pass = got.kept3 === true && got.kept8 === false && tests;
      return { pass, detail: `3-day-old session ${got.kept3 ? "kept" : "dropped"}, 8-day-old ${got.kept8 === false ? "dropped" : "kept"}; v2.test.ts ${tests ? "passes" : "fails"}` };
    },
  },
  {
    id: "vite-deps",
    concept: true,
    repo: "vite",
    prompt: "Vite caches pre-bundled dependencies between dev server starts. Where does it decide that cache is out of date and has to be rebuilt? Name the file and the function that makes the decision.",
    check(_dir, answer) {
      const sym = /loadCachedDepOptimizationMetadata/.test(answer);
      const file = /optimizer\/index\.ts/.test(answer);
      return { pass: sym && file, detail: `${sym ? "named" : "missed"} loadCachedDepOptimizationMetadata, ${file ? "named" : "missed"} optimizer/index.ts` };
    },
  },
  {
    id: "vite-env",
    concept: true,
    repo: "vite",
    prompt: "Only some variables from a project's .env files reach code that runs in the browser. Where does Vite decide which ones, and what is the rule by default? Name the file and the function.",
    // loadEnv keeps the variables whose names start with a prefix; resolveEnvPrefix makes that `VITE_` by default (packages/vite/src/node/env.ts at VITE_SHA).
    check(_dir, answer) {
      const sym = /\b(loadEnv|resolveEnvPrefix)\b/.test(answer);
      const file = /\benv\.ts\b/.test(answer);
      const rule = /VITE_/.test(answer);
      return { pass: sym && file && rule, detail: `${sym ? "named" : "missed"} loadEnv or resolveEnvPrefix, ${file ? "named" : "missed"} env.ts, ${rule ? "gave" : "missed"} VITE_` };
    },
  },
  {
    id: "vite-hmr",
    concept: true,
    repo: "vite",
    prompt: "When a file changes while the dev server runs, Vite sometimes reloads the whole page instead of swapping the changed module in place. Where does it make that call? Name the file and the function.",
    // updateModules sets needFullReload from propagateUpdate's dead ends (packages/vite/src/node/server/hmr.ts at VITE_SHA).
    check(_dir, answer) {
      const sym = /\b(updateModules|propagateUpdate)\b/.test(answer);
      const file = /\bhmr\.ts\b/.test(answer);
      return { pass: sym && file, detail: `${sym ? "named" : "missed"} updateModules or propagateUpdate, ${file ? "named" : "missed"} hmr.ts` };
    },
  },
];

/** The agent's environment: nothing that says it runs inside another Claude Code session or sgx. */
// Eval checkouts get their own sgx config: `sgx init` adds its repository to the enabled list, and
// the machine's list shouldn't collect a temporary directory per task.
const cleanEnv = (): Record<string, string> => ({ ...Object.fromEntries(Object.entries(process.env).filter(([k, v]) => v !== undefined && !/^(CLAUDECODE|CLAUDE_CODE_|SGX_|CODEX_)/.test(k))), SGX_CONFIG_DIR: join(WORK, "sgx-config") }) as Record<string, string>;

const git = (dir: string, ...args: string[]) => Bun.spawnSync(["git", "-c", "commit.gpgsign=false", ...args], { cwd: dir, env: { ...cleanEnv(), ...GIT_ENV }, stdout: "pipe", stderr: "pipe" });

/** One clone of this repository at DAILY_SHA with its dependencies installed; each task copies it. */
let dailyClone = "";
/** Vite at VITE_SHA, fetched once with depth 1; no dependencies, its tasks only read code. */
let viteClone = "";
function viteBase(task: Task): string {
  if (!viteClone) {
    viteClone = join(WORK, "vite-clone");
    rmSync(viteClone, { recursive: true, force: true });
    mkdirSync(viteClone, { recursive: true });
    for (const cmd of [["git", "init", "-q"], ["git", "fetch", "-q", "--depth", "1", VITE_URL, VITE_SHA], ["git", "checkout", "-q", "FETCH_HEAD"]]) {
      const r = sh(viteClone, cmd);
      if (r.exitCode !== 0) throw new Error(`${cmd.join(" ")}: ${r.stderr.toString()}`);
    }
  }
  const dir = join(WORK, `daily-base-${task.id}`);
  rmSync(dir, { recursive: true, force: true });
  cpSync(viteClone, dir, { recursive: true });
  for (const p of [".claude", ".mcp.json", ".codex", "AGENTS.md", "CLAUDE.md"]) rmSync(join(dir, p), { recursive: true, force: true });
  return dir;
}

function dailyBase(task: Task): string {
  if (task.repo === "vite") return viteBase(task);
  if (!dailyClone) {
    dailyClone = join(WORK, "daily-clone");
    rmSync(dailyClone, { recursive: true, force: true });
    for (const cmd of [["git", "clone", "-q", HERE, dailyClone], ["git", "-C", dailyClone, "checkout", "-q", DAILY_SHA], ["bun", "install", "--frozen-lockfile"]]) {
      const r = sh(cmd[0] === "bun" ? dailyClone : WORK, cmd);
      if (r.exitCode !== 0) throw new Error(`${cmd.join(" ")}: ${r.stderr.toString()}`);
    }
  }
  const dir = join(WORK, `daily-base-${task.id}`);
  rmSync(dir, { recursive: true, force: true });
  cpSync(dailyClone, dir, { recursive: true, filter: (p) => !p.endsWith("/node_modules") });
  // No notes and no agent wiring in any arm; the sgx arm adds its own with init.
  for (const p of [".sgx/notes", ".claude", ".mcp.json", ".codex", "AGENTS.md", "CLAUDE.md"]) rmSync(join(dir, p), { recursive: true, force: true });
  task.setup?.(dir);
  // Amended into the pinned commit so `git show HEAD` doesn't point at the planted bug.
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "--amend", "--no-edit");
  return dir;
}

async function base(task: Task): Promise<string> {
  if (SUITE !== "memory") return dailyBase(task);
  const repo = await fixtureWithHistory();
  const graph = openGraph(repo.root);
  await indexRepo(graph);
  writeNote(repo.root, graph, task.note!);
  graph.close();
  await repo.commit("notes", "2026-01-08T10:00:00Z");
  return repo.root;
}

/**
 * Codex gets its own CODEX_HOME holding only a copy of the login, so the user's plugins, MCP servers,
 * hooks and global AGENTS.md stay out of both arms. Each copy is trusted there; `--trust` would write
 * to ~/.codex/config.toml.
 */
const CODEX_HOME = join(WORK, "codex-home");
const realAuth = join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "auth.json");
function codexHome(dirs: string[]): void {
  mkdirSync(CODEX_HOME, { recursive: true });
  copyFileSync(realAuth, join(CODEX_HOME, "auth.json"));
  // Codex syncs OpenAI's curated plugins into a fresh home and the agent reads their skills in every
  // arm (1 or 2 calls a run before 2026-12-06); features off keeps them out.
  const features = "[features]\nplugins = false\nremote_plugin = false\napps = false\n\n";
  writeFileSync(join(CODEX_HOME, "config.toml"), features + dirs.map((d) => `[projects."${d}"]\ntrust_level = "trusted"\n`).join("\n"));
}
/** A token refresh during the runs lands in the copy; hand it back unless the real login changed meanwhile. */
function returnCodexLogin(copiedAt: number): void {
  const copy = join(CODEX_HOME, "auth.json");
  if (!existsSync(copy) || readFileSync(copy, "utf8") === readFileSync(realAuth, "utf8")) return;
  if (statSync(realAuth).mtimeMs > copiedAt) return console.log(`codex login refreshed in ${copy}, but ${realAuth} changed too; left both alone`);
  copyFileSync(copy, realAuth);
  console.log(`codex refreshed its login during the runs; copied it back to ${realAuth}`);
}

interface Row {
  task: string;
  agent: Agent;
  arm: Arm;
  n: number;
  model: string;
  pass: boolean;
  detail: string;
  /** null for Codex, which reports tokens only. */
  costUsd: number | null;
  turns: number;
  toolCalls: number;
  /** Input tokens across the run, cache reads included: what the context cost. */
  inputTokens: number;
  outputTokens: number;
  ms: number;
  sgxCalls: Record<string, number>;
  hookChars: number;
  /** The note reached the agent: in a hook, a tool result, or sgx's ledger of notes the hooks showed. */
  noteSeen: boolean;
  /** sgx arm only: a hook ran or an sgx tool was called. False means the arm ran unwired. */
  wired: boolean | null;
  answer: string;
  /** The raw event stream, kept beside the copy. */
  events: string;
}

const runDir = (agent: Agent, task: Task, arm: Arm, n: number) => join(WORK, `${agent}-${task.id}-${arm}-${n}`);

/** One indexed copy per base, built once: each sgx-arm copy starts from its index, so `sgx index` there is a stat pass. */
const prebuilt = new Map<string, string>();
function prebuiltIndex(from: string): string {
  const hit = prebuilt.get(from);
  if (hit) return hit;
  const dir = `${from}-indexed`;
  rmSync(dir, { recursive: true, force: true });
  cpSync(from, dir, { recursive: true, preserveTimestamps: true });
  let index = sh(dir, ["bun", join(HERE, "src/cli.ts"), "index"]);
  // Once on 2026-12-06 Bun panicked at exit after the index was written; a second pass is a stat pass.
  if (index.exitCode !== 0) index = sh(dir, ["bun", join(HERE, "src/cli.ts"), "index"]);
  if (index.exitCode !== 0) throw new Error(`sgx index failed: ${index.stderr.toString()}`);
  console.log(`indexed ${from}: ${index.stdout.toString().trim()}`);
  prebuilt.set(from, dir);
  return dir;
}

function prepare(agent: Agent, task: Task, arm: Arm, dir: string, from: string): void {
  rmSync(dir, { recursive: true, force: true });
  cpSync(from, dir, { recursive: true, preserveTimestamps: true });
  if (SUITE !== "memory" && task.repo !== "vite") symlinkSync(join(dailyClone, "node_modules"), join(dir, "node_modules"));
  if (arm === "notesfile") {
    // The repository's own notes plus the task's, as a knowledge section in the file the agent always loads.
    const notes = [...readdirSync(join(HERE, ".sgx", "notes")).map((f) => readFileSync(join(HERE, ".sgx", "notes", f), "utf8")), ...(task.note ? [readFileSync(join(dir, ".sgx", "notes", `${slugify(task.note.title)}.md`), "utf8")] : [])];
    const body = notes.map((t) => {
      const title = /^title: (.*)$/m.exec(t)?.[1]?.replace(/^"|"$/g, "") ?? "";
      const kind = /^kind: (.*)$/m.exec(t)?.[1] ?? "";
      return `- ${kind}: ${title}. ${t.slice(t.indexOf("\n---", 4) + 4).trim().replace(/\s+/g, " ")}`;
    });
    writeFileSync(join(dir, agent === "claude" ? "CLAUDE.md" : "AGENTS.md"), `# Project knowledge\n\n${body.join("\n")}\n`);
  }
  if (arm === "sgx") {
    const init = Bun.spawnSync(["bun", join(HERE, "src/cli.ts"), "init", `--${agent}`], { cwd: dir, env: cleanEnv(), stdout: "pipe", stderr: "pipe" });
    if (init.exitCode !== 0) throw new Error(`init failed: ${init.stderr.toString()}`);
    if (MCP_TOOLS_FLAG) {
      const cfgPath = join(dir, "sgx.json");
      const cfg = existsSync(cfgPath) ? JSON.parse(readFileSync(cfgPath, "utf8")) : {};
      writeFileSync(cfgPath, `${JSON.stringify({ ...cfg, mcpTools: MCP_TOOLS_FLAG.split(",") }, null, 2)}\n`);
    }
    // Index now, as a teammate's checkout would be, so the first hook doesn't pay for it inside the run.
    mkdirSync(indexDir(dir), { recursive: true });
    for (const f of ["graph.db", "graph.db-wal", "graph.db-shm"]) {
      const src = join(indexDir(prebuiltIndex(from)), f);
      if (existsSync(src)) copyFileSync(src, join(indexDir(dir), f));
    }
    let index = sh(dir, ["bun", join(HERE, "src/cli.ts"), "index"]);
    if (index.exitCode !== 0) index = sh(dir, ["bun", join(HERE, "src/cli.ts"), "index"]);
    if (index.exitCode !== 0) throw new Error(`sgx index failed: ${index.stderr.toString()}`);
  }
  // Commit the wiring so it isn't part of the change the agent sees in git status or sgx review.
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "agent setup");
}

async function run(agent: Agent, task: Task, arm: Arm, n: number): Promise<Row> {
  const dir = runDir(agent, task, arm, n);
  const args =
    agent === "claude"
      ? [
          "claude", "-p", "--model", MODEL, "--output-format", "stream-json", "--verbose", "--include-hook-events",
          "--setting-sources", "project", "--strict-mcp-config",
          ...(arm === "sgx" ? ["--mcp-config", join(dir, ".mcp.json")] : []),
          "--tools", TOOLS, "--permission-mode", "bypassPermissions", "--max-budget-usd", "1.5", "--max-turns", "30", "--no-session-persistence", task.prompt,
        ]
      : [
          "codex", "exec", "--json", "--ephemeral", "-m", CODEX_MODEL, "-c", `model_reasoning_effort="${CODEX_EFFORT}"`,
          "--dangerously-bypass-approvals-and-sandbox", ...(arm === "sgx" ? ["--dangerously-bypass-hook-trust"] : []), "-C", dir, task.prompt,
        ];
  const env = agent === "codex" ? { ...cleanEnv(), CODEX_HOME } : cleanEnv();
  const t0 = performance.now();
  const startedAt = Date.now();
  const p = Bun.spawn(args, { cwd: dir, env, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
  const timer = setTimeout(() => p.kill(), 15 * 60_000);
  const raw = await new Response(p.stdout).text();
  await p.exited;
  clearTimeout(timer);
  const events = `${dir}.jsonl`;
  writeFileSync(events, raw);
  const needle = task.note ? task.note.title.slice(0, 30) : "\u0000no note";
  const ev = agent === "claude" ? parseClaude(raw, needle) : parseCodex(raw, needle);
  // sgx records which notes its hooks showed each session; Codex prints no hook output, so this is how a Codex run shows the hook fired.
  const ledger = join(dir, ".sgx", "v2", "shown.json");
  const shown = !!task.note && existsSync(ledger) && readFileSync(ledger, "utf8").includes(slugify(task.note.title));
  // With no note to show, a hook still records the session in .sgx/v2 when it runs.
  const touched = existsSync(join(dir, ".sgx", "v2")) && readdirSync(join(dir, ".sgx", "v2")).some((f) => statSync(join(dir, ".sgx", "v2", f)).mtimeMs >= startedAt);
  const wired = arm === "sgx" ? shown || touched || ev.hookChars > 0 || Object.keys(ev.sgxCalls).length > 0 : null;
  const { pass, detail } = task.check(dir, ev.answer);
  return {
    task: task.id, agent, arm, n, model: agent === "claude" ? MODEL : `${CODEX_MODEL} (${CODEX_EFFORT})`, pass, detail,
    costUsd: ev.costUsd, turns: ev.turns, toolCalls: ev.toolCalls, inputTokens: ev.inputTokens, outputTokens: ev.outputTokens,
    ms: Math.round(performance.now() - t0), sgxCalls: ev.sgxCalls, hookChars: ev.hookChars, noteSeen: ev.noteSeen || shown, wired,
    answer: ev.answer.slice(0, 1500), events,
  };
}

mkdirSync(WORK, { recursive: true });
mkdirSync(join(HERE, "docs", "v2", "benchmarks"), { recursive: true });
const suite = SUITE === "daily" ? DAILY : SUITE === "concept" ? DAILY.filter((t) => t.concept) : TASKS;
const tasks = ONLY.length ? suite.filter((t) => ONLY.includes(t.id)) : suite;
const jobs: (() => Promise<Row>)[] = [];
for (const task of tasks) {
  const from = await base(task);
  for (const agent of AGENTS)
    for (const arm of ARMS)
      for (let n = 0; n < REPEAT; n++) {
        prepare(agent, task, arm, runDir(agent, task, arm, n), from);
        jobs.push(() => run(agent, task, arm, n));
      }
}
const copiedAt = Date.now();
if (AGENTS.includes("codex")) codexHome(tasks.flatMap((t) => ARMS.flatMap((a) => Array.from({ length: REPEAT }, (_, n) => runDir("codex", t, a, n)))));
const rows: Row[] = [];
let next = 0;
try {
  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, jobs.length) }, async () => {
      while (next < jobs.length) {
        const job = jobs[next++]!;
        const row = await job();
        rows.push(row);
        appendFileSync(OUT, `${JSON.stringify(row)}\n`);
        const cost = row.costUsd === null ? "" : `, $${row.costUsd.toFixed(3)}`;
        const wiring = row.wired === false ? "  NOT WIRED" : "";
        console.log(`${row.agent} ${row.task} ${row.arm} #${row.n}: ${row.pass ? "PASS" : "fail"}  ${row.detail}  (${row.toolCalls} tool calls, ${row.inputTokens} input tok${cost}, note seen: ${row.noteSeen}, sgx calls: ${JSON.stringify(row.sgxCalls)})${wiring}`);
      }
    }),
  );
} finally {
  if (AGENTS.includes("codex")) returnCodexLogin(copiedAt);
}
const avg = (r: Row[], f: (x: Row) => number) => r.reduce((s, x) => s + f(x), 0) / Math.max(1, r.length);
for (const agent of AGENTS)
  for (const task of tasks)
    for (const arm of ARMS) {
      const r = rows.filter((x) => x.agent === agent && x.task === task.id && x.arm === arm);
      const pass = r.filter((x) => x.pass).length;
      const cost = agent === "claude" ? `, $${avg(r, (x) => x.costUsd ?? 0).toFixed(3)} per run` : "";
      const unwired = r.filter((x) => x.wired === false).length;
      console.log(`${agent.padEnd(7)} ${task.id.padEnd(10)} ${arm.padEnd(10)} ${pass}/${r.length} pass, ${avg(r, (x) => x.toolCalls).toFixed(1)} tool calls, ${Math.round(avg(r, (x) => x.inputTokens))} input tok${cost}${unwired ? `, ${unwired} not wired` : ""}`);
    }
if (!existsSync(OUT)) writeFileSync(OUT, "");
