/**
 * `bun scripts/memory-ab.ts`: the memory benchmark from docs/v2/design.md ("How we'll know"). Each
 * task's right answer depends on something written in a note and nowhere in the code. Both arms get
 * the same repository, `.sgx/notes/` included; the plain arm has no sgx wiring, the v2 arm is wired by
 * `sgx v2 init --claude` (hooks plus the MCP server). Checks are deterministic: they read the code
 * the agent left behind and its final message, no judge model.
 *
 *   bun scripts/memory-ab.ts                      every task, both arms, --repeat 3
 *   bun scripts/memory-ab.ts --only separator     one task
 *   bun scripts/memory-ab.ts --repeat 1 --arms v2
 */
import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync, appendFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fixtureWithHistory } from "../test/helpers/repo.ts";
import { openGraph } from "../src/db/graph.ts";
import { indexRepo } from "../src/index/indexer.ts";
import { slugify, writeNote, type NewNote } from "../src/v2/notes.ts";

/** plain: no sgx. v2: `sgx v2 init --claude`. claudemd: every note pasted into CLAUDE.md, what teams do today. */
type Arm = "plain" | "v2" | "claudemd";
const HERE = join(import.meta.dir, "..");
const argv = process.argv.slice(2);
const flag = (name: string, fallback: string): string => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1]! : fallback;
};
const MODEL = flag("model", "sonnet");
const REPEAT = Number(flag("repeat", "3"));
const CONCURRENCY = Number(flag("concurrency", "4"));
const ARMS = flag("arms", "plain,v2").split(",") as Arm[];
const ONLY = flag("only", "").split(",").filter(Boolean);
const WORK = join(tmpdir(), "sgx-memory-ab");
const day = new Date().toISOString().slice(0, 10);
const OUT = flag("out", join(HERE, "docs", "v2", "benchmarks", `${day}-memory.jsonl`));
const TOOLS = "Bash,Read,Edit,Write,Grep,Glob,ToolSearch";

interface Task {
  id: string;
  /** What the note says: the knowledge the right answer needs. */
  note: NewNote;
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
      const hasId = /user\.id|\bid\b/.test(token);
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

/** The agent's environment: nothing that says it runs inside another Claude Code session or sgx. */
const cleanEnv = (): Record<string, string> => Object.fromEntries(Object.entries(process.env).filter(([k, v]) => v !== undefined && !/^(CLAUDECODE|CLAUDE_CODE_|SGX_)/.test(k))) as Record<string, string>;

async function base(task: Task): Promise<string> {
  const repo = await fixtureWithHistory();
  const graph = openGraph(repo.root);
  await indexRepo(graph);
  writeNote(repo.root, graph, task.note);
  graph.close();
  await repo.commit("notes", "2026-01-08T10:00:00Z");
  return repo.root;
}

interface Row {
  task: string;
  arm: Arm;
  n: number;
  model: string;
  pass: boolean;
  detail: string;
  costUsd: number;
  turns: number;
  /** Input tokens across the run, cache reads included: what the context cost. */
  inputTokens: number;
  ms: number;
  sgxCalls: Record<string, number>;
  hookChars: number;
  noteSeen: boolean;
  answer: string;
}

async function run(task: Task, arm: Arm, n: number, from: string): Promise<Row> {
  const dir = join(WORK, `${task.id}-${arm}-${n}`);
  rmSync(dir, { recursive: true, force: true });
  cpSync(from, dir, { recursive: true });
  if (arm === "claudemd") {
    // The repository's own notes plus the task's, as a knowledge section in CLAUDE.md: always loaded.
    const notes = [...readdirSync(join(HERE, ".sgx", "notes")).map((f) => readFileSync(join(HERE, ".sgx", "notes", f), "utf8")), readFileSync(join(dir, ".sgx", "notes", `${slugify(task.note.title)}.md`), "utf8")];
    const body = notes.map((t) => {
      const title = /^title: (.*)$/m.exec(t)?.[1]?.replace(/^"|"$/g, "") ?? "";
      const kind = /^kind: (.*)$/m.exec(t)?.[1] ?? "";
      return `- ${kind}: ${title}. ${t.slice(t.indexOf("\n---", 4) + 4).trim().replace(/\s+/g, " ")}`;
    });
    writeFileSync(join(dir, "CLAUDE.md"), `# Project knowledge\n\n${body.join("\n")}\n`);
  }
  if (arm === "v2") {
    const init = Bun.spawnSync(["bun", join(HERE, "src/cli.ts"), "v2", "init", "--claude"], { cwd: dir, env: cleanEnv(), stdout: "pipe", stderr: "pipe" });
    if (init.exitCode !== 0) throw new Error(`init failed: ${init.stderr.toString()}`);
  }
  const args = [
    "claude", "-p", "--model", MODEL, "--output-format", "stream-json", "--verbose", "--include-hook-events",
    "--setting-sources", "project", "--strict-mcp-config",
    ...(arm === "v2" ? ["--mcp-config", join(dir, ".mcp.json")] : []),
    "--tools", TOOLS, "--permission-mode", "bypassPermissions", "--max-budget-usd", "1.5", "--max-turns", "30", "--no-session-persistence", task.prompt,
  ];
  const t0 = performance.now();
  const p = Bun.spawn(args, { cwd: dir, env: cleanEnv(), stdout: "pipe", stderr: "pipe", stdin: "ignore" });
  const timer = setTimeout(() => p.kill(), 15 * 60_000);
  const raw = await new Response(p.stdout).text();
  await p.exited;
  clearTimeout(timer);
  let result: Record<string, any> | null = null;
  const sgxCalls: Record<string, number> = {};
  let hookChars = 0;
  let noteSeen = false;
  for (const line of raw.split("\n")) {
    let ev: Record<string, any>;
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }
    if (ev.type === "assistant") for (const c of ev.message?.content ?? []) if (c.type === "tool_use" && String(c.name).startsWith("mcp__sgx")) sgxCalls[c.name] = (sgxCalls[c.name] ?? 0) + 1;
    if (ev.type === "system" && /hook/.test(String(ev.subtype ?? ""))) {
      const out = JSON.stringify(ev);
      if (/additionalContext/.test(out)) hookChars += out.length;
      if (out.includes(task.note.title.slice(0, 30).replaceAll("'", "\\'")) || out.includes(task.note.title.slice(0, 30))) noteSeen = true;
    }
    if (ev.type === "user") for (const c of ev.message?.content ?? []) if (c.type === "tool_result" && JSON.stringify(c.content ?? "").includes(task.note.title.slice(0, 30))) noteSeen = true;
    if (ev.type === "result") result = ev;
  }
  const answer = String(result?.result ?? "");
  const { pass, detail } = task.check(dir, answer);
  return { task: task.id, arm, n, model: MODEL, pass, detail, costUsd: result?.total_cost_usd ?? 0, turns: result?.num_turns ?? 0, inputTokens: (result?.usage?.input_tokens ?? 0) + (result?.usage?.cache_read_input_tokens ?? 0) + (result?.usage?.cache_creation_input_tokens ?? 0), ms: Math.round(performance.now() - t0), sgxCalls, hookChars, noteSeen, answer: answer.slice(0, 1500) };
}

mkdirSync(WORK, { recursive: true });
mkdirSync(join(HERE, "docs", "v2", "benchmarks"), { recursive: true });
const tasks = ONLY.length ? TASKS.filter((t) => ONLY.includes(t.id)) : TASKS;
const jobs: (() => Promise<Row>)[] = [];
for (const task of tasks) {
  const from = await base(task);
  for (const arm of ARMS) for (let n = 0; n < REPEAT; n++) jobs.push(() => run(task, arm, n, from));
}
const rows: Row[] = [];
let next = 0;
await Promise.all(
  Array.from({ length: Math.min(CONCURRENCY, jobs.length) }, async () => {
    while (next < jobs.length) {
      const job = jobs[next++]!;
      const row = await job();
      rows.push(row);
      appendFileSync(OUT, `${JSON.stringify(row)}\n`);
      console.log(`${row.task} ${row.arm} #${row.n}: ${row.pass ? "PASS" : "fail"}  ${row.detail}  (${row.turns} turns, ${row.inputTokens} input tok, $${row.costUsd.toFixed(3)}, note seen: ${row.noteSeen}, sgx calls: ${JSON.stringify(row.sgxCalls)})`);
    }
  }),
);
for (const task of tasks)
  for (const arm of ARMS) {
    const r = rows.filter((x) => x.task === task.id && x.arm === arm);
    const pass = r.filter((x) => x.pass).length;
    const cost = r.reduce((s, x) => s + x.costUsd, 0) / Math.max(1, r.length);
    const turns = r.reduce((s, x) => s + x.turns, 0) / Math.max(1, r.length);
    const input = r.reduce((s, x) => s + x.inputTokens, 0) / Math.max(1, r.length);
    console.log(`${task.id.padEnd(10)} ${arm.padEnd(8)} ${pass}/${r.length} pass, ${turns.toFixed(1)} turns, ${Math.round(input)} input tok, $${cost.toFixed(3)} per run`);
  }
if (!existsSync(OUT)) writeFileSync(OUT, "");
