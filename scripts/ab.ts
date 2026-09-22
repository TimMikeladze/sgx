/**
 * `bun run ab`: every task in scripts/ab-tasks.ts, with and without sgx, on the same model, then
 * a blind judge against each task's answer key (docs/ab.md).
 *
 *   bun run ab --harvest [--repo <path>] [--since 30] [--limit 20]   candidate tasks from recent commits, for a person to write up
 *   bun run ab                       all tasks, one run per arm
 *   bun run ab --only a,b            some tasks
 *   bun run ab --arms plain          one arm only (a baseline; `--arms sgx` reruns the treatment against saved plain rows)
 *   bun run ab --repeat 2            more runs per arm
 *   bun run ab --judge-only <jsonl>  re-judge saved rows, no agent runs
 *   bun run ab --seeds-check         confirm each seeded bug fails its test (free)
 *   bun run ab --fixed               per-session fixed cost of each arm (a one-word prompt)
 */
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { AbTask } from "./ab-tasks.ts";

type Arm = "sgx" | "plain";

/** This repository: where the sgx binary and the results live. */
const HERE = join(import.meta.dir, "..");
const argv = process.argv.slice(2);
const flag = (name: string, fallback: string): string => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1]! : fallback;
};
/** `--repo <path>`: the repository the tasks run in (default: this one); `--tasks <file>`: its tasks. */
const ROOT = resolve(flag("repo", HERE));
const SGX = join(HERE, "dist", "sgx");
/** `--sgx-mode transparent|auto`: the sgx arm is wired hooks-only (docs/transparent.md) instead of with the MCP server. */
const SGX_MODE = flag("sgx-mode", "classic");
const { TASKS } = (await import(resolve(flag("tasks", join(HERE, "scripts", "ab-tasks.ts"))))) as { TASKS: AbTask[] };
const has = (name: string) => argv.includes(`--${name}`);

const MODEL = flag("model", "sonnet");
const JUDGE = flag("judge-model", "sonnet");
const REPEAT = Number(flag("repeat", "1"));
const CONCURRENCY = Number(flag("concurrency", "4"));
const BUDGET = flag("budget", "1.5");
const MAX_TURNS = flag("max-turns", "40");
const WORK = flag("work", join(process.env.SGX_AB_WORK ?? tmpdir(), "sgx-ab"));
const TOOLS = "Bash,Read,Edit,Write,Grep,Glob,ToolSearch";
const day = new Date().toISOString().slice(0, 10);
const OUT = resolve(flag("out", join(HERE, "docs", "ab", `${day}.jsonl`)));
const only = flag("only", "").split(",").filter(Boolean);
/** `--arms plain` or `--arms sgx` runs one arm only: a baseline, or a rerun of the treatment against saved plain rows. */
const ARMS = (flag("arms", "plain,sgx").split(",").filter(Boolean) as Arm[]);
/** `--env K=V,K2=V2`: extra environment for the sgx arm's agent, e.g. an ablation of one piece. */
const ARM_ENV: Record<string, string> = Object.fromEntries(flag("env", "").split(",").filter(Boolean).map((kv) => [kv.slice(0, kv.indexOf("=")), kv.slice(kv.indexOf("=") + 1)]));
const tasks = only.length ? TASKS.filter((t) => only.includes(t.id)) : TASKS;

/** The agent's environment: nothing that says it is nested in another Claude Code or an sgx run. */
const cleanEnv = (): Record<string, string> => {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined || /^(CLAUDECODE|CLAUDE_CODE_|SGX_)/.test(k)) continue;
    env[k] = v;
  }
  return env;
};

function sh(cmd: string, cwd: string, timeout = 600_000): { code: number; out: string } {
  const p = Bun.spawnSync(["bash", "-c", cmd], { cwd, env: { ...cleanEnv(), GIT_AUTHOR_NAME: "ab", GIT_AUTHOR_EMAIL: "ab@localhost", GIT_COMMITTER_NAME: "ab", GIT_COMMITTER_EMAIL: "ab@localhost" }, stdout: "pipe", stderr: "pipe", timeout });
  return { code: p.exitCode ?? 1, out: `${p.stdout.toString()}${p.stderr.toString()}` };
}

function must(cmd: string, cwd: string): string {
  const r = sh(cmd, cwd);
  if (r.code !== 0) throw new Error(`${cmd} failed in ${cwd}:\n${r.out.slice(-2000)}`);
  return r.out;
}

const tail = (text: string, lines: number) => text.trim().split("\n").slice(-lines).join("\n");

/** Every node_modules directory in the repository, relative, root first; none inside another. */
function nodeModulesDirs(root: string): string[] {
  const out: string[] = [];
  const walk = (rel: string, depth: number) => {
    if (depth > 4) return;
    for (const name of readdirSync(join(root, rel), { withFileTypes: true })) {
      if (!name.isDirectory() || name.name.startsWith(".")) continue;
      const here = rel ? `${rel}/${name.name}` : name.name;
      if (name.name === "node_modules") out.push(here);
      else walk(here, depth + 1);
    }
  };
  walk("", 0);
  return out;
}

/** A fresh clone of HEAD, set up as the arm needs it, with the task's seed committed. */
function prepare(task: AbTask, arm: Arm, n: number): string {
  const dir = join(WORK, `${task.id}-${arm}-${n}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(WORK, { recursive: true });
  must(`git clone --quiet --shared ${JSON.stringify(ROOT)} ${JSON.stringify(dir)}`, WORK);
  // A pnpm workspace keeps a node_modules per package: link every one the repository has, not
  // just the root's, or vitest in a package cannot resolve anything.
  for (const nm of nodeModulesDirs(ROOT)) {
    const target = join(dir, nm);
    if (existsSync(dirname(target)) && !existsSync(target)) symlinkSync(join(ROOT, nm), target);
  }
  // `.gitignore` says `node_modules/`, which a symlink does not match: keep it out of the diff.
  appendFileSync(join(dir, ".git", "info", "exclude"), "\nnode_modules\n**/node_modules\n");
  // Earlier results quote the code the tasks ask about: an agent in either arm would find them.
  must("git rm -rq --ignore-unmatch docs/ab && git commit -qm 'chore: drop results' --allow-empty", dir);
  if (arm === "plain") must("git rm -rq --ignore-unmatch .mcp.json .claude && git commit -qm 'chore: local config' --allow-empty", dir);
  // A repository sgx is not wired into gets what `sgx init --claude` writes, committed, so both arms
  // start from a clean `git status`.
  if (arm === "sgx" && (SGX_MODE === "transparent" || SGX_MODE === "auto" || SGX_MODE === "push")) {
    must(`git rm -rq --ignore-unmatch .mcp.json .claude && ${JSON.stringify(SGX)} init --claude --${SGX_MODE} --root . >/dev/null && git add -A && git commit -qm 'chore: local config'`, dir);
  } else if (arm === "sgx" && !existsSync(join(dir, ".mcp.json"))) must(`${JSON.stringify(SGX)} init --claude --root . >/dev/null && git add -A && git commit -qm 'chore: local config'`, dir);
  if (task.seed) {
    const file = join(dir, task.seed.file);
    const text = readFileSync(file, "utf8");
    if (!text.includes(task.seed.from)) throw new Error(`${task.id}: seed text not found in ${task.seed.file}`);
    writeFileSync(file, text.replace(task.seed.from, task.seed.to));
    must("git commit -qam 'chore: tidy'", dir);
  }
  if (arm === "sgx") must(`${JSON.stringify(SGX)} index --root .`, dir);
  return dir;
}

function promptOf(task: AbTask, dir: string): string {
  if (!task.failing) return task.prompt;
  const r = sh(task.failing, dir);
  if (r.code === 0) throw new Error(`${task.id}: the seeded bug does not fail \`${task.failing}\``);
  return `${task.prompt}\n\n\`${task.failing}\` output:\n\n\`\`\`\n${tail(r.out, 60)}\n\`\`\``;
}

interface Row {
  task: string;
  kind: string;
  arm: Arm;
  n: number;
  model: string;
  /** The sgx arm's wiring: `classic` (MCP server, routing, map) or `transparent`. */
  mode?: string;
  ok: boolean;
  capped: boolean;
  costUsd: number;
  turns: number;
  ms: number;
  tokens: { input: number; cacheCreate: number; cacheRead: number; output: number };
  calls: Record<string, number>;
  /** Characters each tool returned to the agent, summed. */
  returned: Record<string, number>;
  /** Calls the guard refused, by tool: each one is a turn spent learning the rule. */
  denied?: Record<string, number>;
  /** Every call in order, `Tool: input` cut short, with `!` when the guard refused or answered it. */
  trace?: string[];
  answer: string;
  /** Characters the SessionStart hooks put into context (the repo map, for the sgx arm). */
  startChars: number;
  diff?: string;
  checkPassed?: boolean;
  checkOut?: string;
  /** Correctness after the fact: type errors the change left behind, and how many sit in files it never touched. */
  defects?: { typeErrors: number; untouchedFiles: number; files: string[] };
  judge?: { score: number; notes: string; points?: boolean[]; wrong?: number };
}

const textOf = (content: unknown): string =>
  typeof content === "string" ? content : Array.isArray(content) ? content.map((c) => (typeof c?.text === "string" ? c.text : "")).join("") : "";

async function runAgent(task: AbTask, arm: Arm, n: number): Promise<Row> {
  const dir = prepare(task, arm, n);
  const prompt = promptOf(task, dir);
  const args = ["claude", "-p", "--model", MODEL, "--output-format", "stream-json", "--verbose", "--setting-sources", "project", "--strict-mcp-config",
    ...(arm === "sgx" && existsSync(join(dir, ".mcp.json")) ? ["--mcp-config", join(dir, ".mcp.json")] : []),
    "--tools", TOOLS, "--permission-mode", "bypassPermissions", "--max-budget-usd", BUDGET, "--max-turns", MAX_TURNS, "--no-session-persistence", prompt];
  const started = performance.now();
  const p = Bun.spawn(args, { cwd: dir, env: { ...cleanEnv(), ...(arm === "sgx" ? ARM_ENV : {}) }, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
  const timer = setTimeout(() => p.kill(), 20 * 60_000);
  const raw = await new Response(p.stdout).text();
  await p.exited;
  clearTimeout(timer);
  const ms = Math.round(performance.now() - started);

  const calls: Record<string, number> = {};
  const returned: Record<string, number> = {};
  const denied: Record<string, number> = {};
  const trace: string[] = [];
  const traceIdx = new Map<string, number>();
  const nameOf = new Map<string, string>();
  let result: Record<string, any> | null = null;
  let startChars = 0;
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    let ev: Record<string, any>;
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }
    if (ev.type === "assistant") {
      for (const c of ev.message?.content ?? []) {
        if (c.type !== "tool_use") continue;
        nameOf.set(c.id, c.name);
        const shown = String(c.input?.command ?? c.input?.pattern ?? c.input?.file_path ?? c.input?.query ?? c.input?.handles ?? c.input?.paths ?? "").replace(/\s+/g, " ");
        trace.push(`${c.name.replace("mcp__sgx__", "sgx:")}: ${shown.slice(0, 100)}`);
        traceIdx.set(c.id, trace.length - 1);
        calls[c.name] = (calls[c.name] ?? 0) + 1;
      }
    } else if (ev.type === "user") {
      for (const c of ev.message?.content ?? []) {
        if (c.type !== "tool_result") continue;
        const name = nameOf.get(c.tool_use_id) ?? "?";
        returned[name] = (returned[name] ?? 0) + textOf(c.content).length;
        if (c.is_error && /sgx (indexes|guard)|This session has read|was answered by|is \d+ lines: read/.test(textOf(c.content))) {
          denied[name] = (denied[name] ?? 0) + 1;
          const at = traceIdx.get(c.tool_use_id);
          if (at !== undefined) trace[at] = `! ${trace[at]}`;
        }
      }
    } else if (ev.type === "system" && ev.subtype === "hook_response" && String(ev.hook_name ?? "").startsWith("SessionStart")) {
      startChars += String(ev.output ?? ev.stdout ?? "").length;
    } else if (ev.type === "result") result = ev;
  }
  const u = result?.usage ?? {};
  const row: Row = {
    task: task.id, kind: task.kind, arm, n, model: MODEL, ...(arm === "sgx" ? { mode: SGX_MODE } : {}),
    ok: result?.subtype === "success" && !result?.is_error,
    capped: /max_turns|budget/.test(String(result?.subtype ?? "")),
    costUsd: result?.total_cost_usd ?? 0,
    turns: result?.num_turns ?? 0,
    ms,
    tokens: { input: u.input_tokens ?? 0, cacheCreate: u.cache_creation_input_tokens ?? 0, cacheRead: u.cache_read_input_tokens ?? 0, output: u.output_tokens ?? 0 },
    calls, returned, denied, trace,
    answer: String(result?.result ?? ""),
    startChars,
  };
  if (task.check) {
    // Untracked files count as part of the change (a new module in a refactor).
    sh("git add -A", dir);
    row.diff = sh("git diff --cached HEAD -- . ':(exclude)node_modules'", dir).out;
    const c = sh(task.check, dir);
    row.checkPassed = c.code === 0;
    row.checkOut = tail(c.out, 15);
  }
  if (task.typecheck) {
    if (row.diff === undefined) {
      sh("git add -A", dir);
      row.diff = sh("git diff --cached HEAD -- . ':(exclude)node_modules'", dir).out;
    }
    const touched = new Set([...row.diff.matchAll(/^\+\+\+ b\/(.+)$/gm)].map((m) => m[1]!));
    const t = sh(task.typecheck, dir, 900_000);
    const errors = [...new Set([...t.out.matchAll(/^(\S+?)\(\d+,\d+\): error TS\d+/gm)].map((m) => m[1]!.replace(/^\.\//, "")))];
    const untouched = errors.filter((f) => ![...touched].some((p) => p.endsWith(f) || f.endsWith(p)));
    row.defects = { typeErrors: (t.out.match(/error TS\d+/g) ?? []).length, untouchedFiles: untouched.length, files: untouched.slice(0, 10) };
  }
  return row;
}

/** What the judge sees of an answer: no handles, tool names or epoch footers that name the arm. */
const blind = (text: string): string =>
  text.replace(/\s*\(?`@[a-z0-9]{5}`\)?/g, "").replace(/@[a-z0-9]{5}\b/g, "").replace(/mcp__sgx__(\w+)/g, "$1").replace(/· epoch \d+/g, "").replace(/\bsgx (show|outline|search|find|where|context|impact|edit)\b/g, "$1");

/**
 * The judge answers a checklist, not a grade: for each key point, is it present and right in each
 * answer, and how many wrong claims each makes. Yes/no per point is what repeats; a holistic 0-10 moved
 * by up to 4 points when the same answers were judged again (docs/token-budget.md, phase 7).
 * Score = 10 × points hit / points − one per wrong claim, floored at 0; a FAILED check caps it at 3.
 */
async function judge(task: AbTask, a: Row, b: Row): Promise<void> {
  const flip = Math.random() < 0.5;
  const [x, y] = flip ? [b, a] : [a, b];
  const part = (label: string, r: Row) =>
    [`## Answer ${label}`, blind(r.answer).slice(0, 6000),
      ...(r.diff !== undefined ? [`### Diff ${label}`, "```diff", r.diff.slice(0, 8000), "```", `### Check ${label}: ${r.checkPassed ? "PASSED" : "FAILED"}`] : []),
      ...(r.ok ? [] : [`(run ${label} ended without finishing: capped or errored)`])].join("\n");
  const prompt = [
    "You have no tools and cannot open files: judge only from the text below, never by looking anything up. You check two answers to the same coding task against a numbered answer key. For each key point and each answer, decide only: does the answer (or, for a change, its diff) state or do that point correctly? Then count wrong claims: statements about the code that are false, or (for a change) edits the task did not ask for. Do not reward length, style or confidence.",
    `# Task\n${task.prompt}`,
    `# Answer key\n${task.key.map((k, i) => `${i + 1}. ${k}`).join("\n")}`,
    part("A", x), part("B", y),
    `Reply with JSON only: {"A":{"points":[${task.key.map(() => "true|false").join(",")}],"wrong":n,"notes":"<one line>"},"B":{...same}}`,
  ].join("\n\n");
  const p = Bun.spawn(["claude", "-p", "--model", JUDGE, "--tools", "", "--setting-sources", "project", "--strict-mcp-config", "--no-session-persistence", "--output-format", "json", prompt], { cwd: WORK, env: cleanEnv(), stdout: "pipe", stderr: "pipe", stdin: "ignore" });
  const out = JSON.parse((await new Response(p.stdout).text()) || "{}");
  const json = String(out.result ?? "").match(/\{[\s\S]*\}/)?.[0];
  let verdict: Record<string, { points?: boolean[]; wrong?: number; notes?: string }> = {};
  try {
    verdict = json ? JSON.parse(json) : {};
  } catch {}
  const score = (r: Row, v: { points?: boolean[]; wrong?: number; notes?: string } | undefined): Row["judge"] => {
    if (!v?.points || v.points.length !== task.key.length) {
      console.error(`${task.id}: judge reply unparsed (${v?.points?.length ?? "no"} points for ${task.key.length} keys): ${String(out.result ?? "").slice(0, 300).replace(/\n/g, " ")}`);
      return { score: -1, notes: "unparsed" };
    }
    const hit = v.points.filter(Boolean).length;
    let s = Math.max(0, (10 * hit) / task.key.length - (v.wrong ?? 0));
    if (r.checkPassed === false) s = Math.min(s, 3);
    return { score: Math.round(s * 10) / 10, notes: v.notes ?? "", points: v.points, wrong: v.wrong ?? 0 };
  };
  x.judge = score(x, verdict.A);
  y.judge = score(y, verdict.B);
  judgeCost += out.total_cost_usd ?? 0;
}
let judgeCost = 0;

async function pool<T>(items: (() => Promise<T>)[], size: number): Promise<T[]> {
  const out: T[] = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await items[i]!();
    }
  }));
  return out;
}

const usd = (n: number) => `$${n.toFixed(3)}`;
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

function report(rows: Row[]): string {
  const lines = ["| Task | Kind | Plain: cost · turns · score | sgx: cost · turns · score | sgx vs plain cost |", "|---|---|---|---|---|"];
  for (const t of tasks) {
    const of = (arm: Arm) => rows.filter((r) => r.task === t.id && r.arm === arm);
    // Defects, when a task type-checks: `d2` is two type errors left behind, `!1` one of them in a file the change never touched.
    const defects = (r: Row) => (r.defects ? ` d${r.defects.typeErrors}${r.defects.untouchedFiles ? `!${r.defects.untouchedFiles}` : ""}` : "");
    const cell = (rs: Row[]) => rs.length === 0 ? "—" : `${usd(sum(rs.map((r) => r.costUsd)) / rs.length)} · ${(sum(rs.map((r) => r.turns)) / rs.length).toFixed(0)} · ${rs.map((r) => (r.judge ? r.judge.score : "?") + (r.checkPassed === false ? "✗" : "") + defects(r)).join("/")}`;
    const p = of("plain"), s = of("sgx");
    const pc = sum(p.map((r) => r.costUsd)), sc = sum(s.map((r) => r.costUsd));
    lines.push(`| ${t.id} | ${t.kind} | ${cell(p)} | ${cell(s)} | ${pc > 0 ? `${(((sc - pc) / pc) * 100).toFixed(0)}%` : "—"} |`);
  }
  const arm = (a: Arm) => rows.filter((r) => r.arm === a);
  const avg = (rs: Row[], f: (r: Row) => number) => (rs.length ? sum(rs.map(f)) / rs.length : 0);
  lines.push("", `Totals — plain ${usd(sum(arm("plain").map((r) => r.costUsd)))}, mean score ${avg(arm("plain"), (r) => r.judge?.score ?? 0).toFixed(1)}; sgx ${usd(sum(arm("sgx").map((r) => r.costUsd)))}, mean score ${avg(arm("sgx"), (r) => r.judge?.score ?? 0).toFixed(1)}; judge ${usd(judgeCost)}.`);
  // What each tool returned, per call, per arm: the `show` against `Read` question.
  const perCall = (a: Arm) => {
    const calls: Record<string, number> = {}, chars: Record<string, number> = {};
    for (const r of arm(a)) {
      for (const [k, v] of Object.entries(r.calls)) calls[k] = (calls[k] ?? 0) + v;
      for (const [k, v] of Object.entries(r.returned)) chars[k] = (chars[k] ?? 0) + v;
    }
    return Object.entries(calls).sort((x, y) => y[1] - x[1]).map(([k, c]) => `${k.replace("mcp__sgx__", "sgx:")} ${c}× ~${Math.round((chars[k] ?? 0) / c / 4)} tok`).join(", ");
  };
  lines.push("", `Tool calls (count × mean tokens returned) — plain: ${perCall("plain")}`, `sgx: ${perCall("sgx")}`);
  return lines.join("\n");
}

/**
 * What sgx adds to a session before any work: a one-word prompt, answered with and without the
 * SessionStart hook and with each MCP loading mode. Every row is exact (the API's own counts).
 */
async function fixed(): Promise<void> {
  const dir = prepare({ id: "fixed", kind: "explore", prompt: "", key: [] }, "sgx", 0);
  // Transparent mode has no MCP server: its hooks are the whole of it.
  const mcp = SGX_MODE !== "classic" ? null : JSON.parse(readFileSync(join(dir, ".mcp.json"), "utf8"));
  const configs: [string, unknown][] = [
    ["no MCP", { mcpServers: {} }],
    ...(mcp
      ? ([
          ["sgx, four tools up front", mcp],
          ["sgx, every tool up front", { mcpServers: { sgx: { ...mcp.mcpServers.sgx, alwaysLoad: true } } }],
        ] as [string, unknown][])
      : []),
  ];
  for (const hooks of ["", "project"]) {
    for (const [name, config] of configs) {
      const f = join(dir, `mcp-${name.replace(/\W+/g, "-")}.json`);
      writeFileSync(f, JSON.stringify(config));
      const p = Bun.spawnSync(["claude", "-p", "--model", MODEL, "--output-format", "stream-json", "--verbose", "--setting-sources", hooks, "--strict-mcp-config", "--mcp-config", f, "--tools", TOOLS, "--no-session-persistence", "Reply with the single word ok."], { cwd: dir, env: cleanEnv(), stdout: "pipe", stderr: "pipe", stdin: "ignore" });
      const events = p.stdout.toString().split("\n").filter(Boolean).map((l) => JSON.parse(l));
      const u = events.find((e) => e.type === "result")?.usage ?? {};
      // What the SessionStart hooks sent, so a row whose hook failed is visible as one.
      const start = events.filter((e) => e.subtype === "hook_response").map((e) => `${String(e.output ?? "").length} chars${e.stderr ? `, stderr: ${String(e.stderr).slice(0, 120)}` : ""}`).join("; ");
      console.log(`${hooks ? "hooks on " : "hooks off"} · ${name}: ${(u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0)} tok${start ? ` (SessionStart: ${start})` : ""}`);
    }
  }
}

/** Judge the same saved rows `times` times and report how far each score moves: the judge's own noise. */
async function rejudge(times: number, file: string): Promise<void> {
  const rows: Row[] = readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const scores = new Map<string, number[]>();
  for (let k = 0; k < times; k++) {
    const copy: Row[] = rows.map((r) => ({ ...r }));
    await pool(tasks.map((t) => () => {
      const a = copy.find((r) => r.task === t.id && r.arm === "plain");
      const b = copy.find((r) => r.task === t.id && r.arm === "sgx");
      return a && b ? judge(t, a, b) : Promise.resolve();
    }), CONCURRENCY);
    for (const r of copy) if (r.judge && r.judge.score >= 0) scores.set(`${r.task} ${r.arm}`, [...(scores.get(`${r.task} ${r.arm}`) ?? []), r.judge.score]);
  }
  const spreads = [...scores.values()].map((xs) => Math.max(...xs) - Math.min(...xs));
  for (const [k, xs] of scores) console.log(`${k}: ${xs.join(" / ")}`);
  console.log(`spread: max ${Math.max(...spreads).toFixed(1)}, mean ${(sum(spreads) / spreads.length).toFixed(2)} over ${spreads.length} answers × ${times} judgings · judge ${usd(judgeCost)}`);
}

async function main(): Promise<void> {
  if (!existsSync(SGX)) must("bun run build", HERE);
  if (has("fixed")) return fixed();
  if (has("harvest")) {
    const { openGraph } = await import("../src/db/graph.ts");
    const { ingestRecall } = await import("../src/recall/ingest.ts");
    const { harvest, renderHarvest } = await import("./ab-harvest.ts");
    const graph = openGraph(ROOT);
    await ingestRecall(graph);
    const days = Number(flag("since", "30"));
    console.log(renderHarvest(ROOT, harvest(graph, { limit: Number(flag("limit", "20")), since: Date.now() - days * 86_400_000 })));
    graph.close();
    return;
  }
  if (has("rejudge")) return rejudge(Number(flag("rejudge", "3")), flag("from", OUT));
  if (has("seeds-check")) {
    // A symptom-only task names no failing command for the agent; its check is what the seed must break.
    for (const t of tasks.filter((x) => x.seed)) {
      const dir = prepare(t, "plain", 0);
      const cmd = t.failing ?? t.check!;
      const r = sh(cmd, dir);
      console.log(`${t.id}: ${r.code === 0 ? "DOES NOT FAIL" : "fails"} (${cmd})`);
    }
    return;
  }
  // Rows are appended as each run finishes, and a rerun skips the ones already there: a failure
  // late in the run costs that run, not the runs before it.
  const load = (f: string): Row[] => (existsSync(f) ? readFileSync(f, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
  mkdirSync(join(OUT, ".."), { recursive: true });
  let rows: Row[] = has("judge-only") ? load(flag("judge-only", "")) : load(OUT).filter((r) => TASKS.some((t) => t.id === r.task));
  if (!has("judge-only")) {
    const done = (id: string, arm: Arm, n: number) => rows.some((r) => r.task === id && r.arm === arm && r.n === n);
    const jobs = tasks.flatMap((t) => Array.from({ length: REPEAT }, (_, n) => ARMS.filter((arm) => !done(t.id, arm, n)).map((arm) => async () => {
      try {
        const r = await runAgent(t, arm, n);
        appendFileSync(OUT, `${JSON.stringify(r)}\n`);
        console.error(`${t.id} ${arm}#${n}: ${usd(r.costUsd)} · ${r.turns} turns${r.checkPassed === undefined ? "" : r.checkPassed ? " · check ok" : " · check FAILED"}`);
        return r;
      } catch (err) {
        console.error(`${t.id} ${arm}#${n}: error: ${err instanceof Error ? err.message : err}`);
        return null;
      }
    }))).flat();
    rows = [...rows, ...(await pool(jobs, CONCURRENCY)).filter((r): r is Row => r !== null)];
  }
  await pool(tasks.flatMap((t) => Array.from({ length: REPEAT }, (_, n) => () => {
    const a = rows.find((r) => r.task === t.id && r.arm === "plain" && r.n === n);
    const b = rows.find((r) => r.task === t.id && r.arm === "sgx" && r.n === n);
    return a && b ? judge(t, a, b) : Promise.resolve();
  })), CONCURRENCY);
  // Rewritten whole once judged, so the saved rows carry their scores.
  writeFileSync(has("judge-only") ? flag("judge-only", "") : OUT, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  const md = report(rows);
  writeFileSync(OUT.replace(/\.jsonl$/, ".md"), `${md}\n`);
  console.log(md);
}

await main();
