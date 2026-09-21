/**
 * `sgx improve`: read how sgx was used and how the agent worked around it, rank what is worth
 * changing, and produce the guidance that changes it (docs/improve.md).
 *
 * Everything here is deterministic. A finding is a count with a threshold, and its action names a
 * command or a file — nothing is inferred from the content of prompts or code, which `improve` never
 * reads.
 */
import { readLaunchLog } from "../claude/launch.ts";
import { relative, resolve } from "node:path";
import { decide, openIndex, segments } from "../claude/guard.ts";
import type { Graph } from "../db/graph.ts";
import { estimateTokens, fmtInt, fmtTokens } from "../render/tokens.ts";
import { coverage } from "../semantic/store.ts";
import { usageSummary, type UsageSummary } from "../telemetry/usage.ts";
import { budget, EDIT_WAYS, otherRepos, type Budget } from "./budget.ts";
import { siblingOf } from "../workspace/sibling.ts";
import { shimTally, type ShimTally } from "../claude/shims.ts";
import { classify, HABIT, NOUN, sgxToolOf, STOP, type Displacement } from "./classify.ts";
import { scanTranscripts, type AgentCall } from "./transcripts.ts";

/** A tool that returns more than this share of all tokens is worth tuning before anything else. */
export const COSTLY_SHARE = 0.4;
/** p95 above this and an agent is right to prefer its own grep. */
export const SLOW_MS = 1_500;
/** Below this many sgx calls, against real agent activity, the wiring is the suspect. */
export const UNUSED_CALLS = 3;

/** Clean calls of a tool after its last failure that make the failure history, not a finding. */
export const FIXED_AFTER = 10;
/** Agent calls in a session before "the agent was busy" is a fair thing to say. */
export const BUSY_CALLS = 20;
/** Tokens of shell reads in one other repository before `sgx repo add` is worth suggesting. */
export const OTHER_REPO_TOKENS = 5_000;
/** The agents' shell tools, as their transcripts name them. */
const SHELL_TOOLS = new Set(["Bash", "shell", "local_shell"]);
/** Budget rows printed per agent; `--json` has them all. */
const BUDGET_ROWS = 8;

/**
 * Commands no agent asks as a question: hooks and the guard run on every tool call with the same
 * arguments by design, and build, loop, enrich and hunt are long jobs (a hunt's time is the test
 * rounds it runs to bisect; its ranking alone is under a second). Repeats and latency among
 * them say nothing about what an agent waits for, so the repeat, costly and slow findings skip them.
 */
export const PLUMBING = new Set(["hook", "guard", "shims", "init", "build", "loop", "enrich", "hunt", "index", "repo", "trace"]);

export type Severity = "high" | "medium" | "low";
export type FindingKind = "displaced" | "unguarded" | "launch" | "reach" | "unused" | "failing" | "recovered" | "repeat" | "costly" | "slow" | "stale";

export interface ImproveFinding {
  kind: FindingKind;
  severity: Severity;
  /** One line, with the measured number in it. */
  summary: string;
  /** What to do about it, as a command or an edit. */
  action: string;
  /** Up to three real calls behind the count. */
  evidence: string[];
  count: number;
  /** Tokens the habit cost, where that is measurable. */
  tokens?: number;
  /** The line this finding contributes to `.sgx/instructions.md`, when it is worth telling an agent. */
  guidance?: string;
}

export interface ImproveReport {
  root: string;
  window: { since: number | null; until: number };
  findings: ImproveFinding[];
  totals: {
    sgxCalls: number;
    sgxTokens: number;
    agentCalls: number;
    agentSessions: number;
    displacedCalls: number;
    displacedTokens: number;
    /** Calls the guard refused: attempts that cost the agent its advice, not the answer. */
    guardedCalls: number;
    /** What the same questions cost through sgx, from its own median per tool. */
    sgxWouldCost: number;
  };
  /** Agents whose transcripts were found at all. */
  agents: string[];
  /** Where every token went, per agent (docs/token-budget.md P9). */
  budget: Budget;
  /** What the PATH shims decided, per agent: fx and harness workers leave no transcript to replay (P8). */
  shims: ShimTally[];
}

export interface ImproveOptions {
  since?: number;
  /** Telemetry only: no transcripts are read. */
  noTranscripts?: boolean;
  home?: string;
}

/** Every path sgx has indexed, for deciding whether a read could have been a `show`. */
function indexedPaths(graph: Graph): Set<string> {
  const rows = graph.stmt<{ path: string }, []>("SELECT path FROM files").all();
  return new Set(rows.map((r) => r.path));
}

/** Median tokens sgx returned per call for a tool, so displacement can be priced against it. */
function medianTokens(summary: UsageSummary, tools: string[]): number {
  const stats = summary.tools.filter((t) => tools.includes(t.tool));
  if (stats.length === 0) return 0;
  const per = stats.map((t) => t.outTokens / Math.max(1, t.calls));
  return Math.round(per.reduce((a, b) => a + b, 0) / per.length);
}

const shorten = (text: string, max = 88): string => {
  const one = text.replaceAll(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
};

/**
 * The report. `graph` supplies both the telemetry and the file index; transcripts are read from the
 * agents' own directories unless `noTranscripts` says not to.
 */
export async function improve(graph: Graph, root: string, opts: ImproveOptions = {}): Promise<ImproveReport> {
  const summary = usageSummary(graph, opts.since === undefined ? {} : { since: opts.since });
  const findings: ImproveFinding[] = [];
  const files = indexedPaths(graph);
  const abs = resolve(root);
  const indexed = (path: string): boolean => {
    const rel = path.startsWith("/") ? relative(abs, path) : path.replace(/^\.\//, "");
    if (!rel || rel.startsWith("..")) return false;
    if (files.has(rel)) return true;
    // A directory counts when anything under it is indexed: `ls src/telemetry` is an `outline`.
    const prefix = `${rel.replace(/\/$/, "")}/`;
    for (const f of files) if (f.startsWith(prefix)) return true;
    return false;
  };

  const scan = opts.noTranscripts
    ? { calls: [] as AgentCall[], sessions: 0, files: [], agents: [] as string[] }
    : await scanTranscripts(abs, { ...(opts.home === undefined ? {} : { home: opts.home }), ...(opts.since === undefined ? {} : { since: opts.since }) });

  // 1. Displacement: what the agent did that sgx exists to answer.
  const byKind = new Map<Displacement["kind"], { calls: AgentCall[]; covers: string[]; chars: number }>();
  let sgxCallsInTranscript = 0;
  let guardedCalls = 0;
  for (const call of scan.calls) {
    if (call.denied) guardedCalls++;
    if (sgxToolOf(call.tool)) {
      sgxCallsInTranscript++;
      continue;
    }
    const d = classify(call, abs, indexed);
    if (!d) continue;
    const bucket = byKind.get(d.kind) ?? { calls: [], covers: d.covers, chars: 0 };
    bucket.calls.push(call);
    bucket.chars += call.resultChars;
    byKind.set(d.kind, bucket);
  }

  let displacedCalls = 0;
  let displacedTokens = 0;
  let wouldCost = 0;
  for (const [kind, bucket] of [...byKind.entries()].sort((a, b) => b[1].calls.length - a[1].calls.length)) {
    const tokens = estimateTokens("x".repeat(bucket.chars));
    const each = medianTokens(summary, bucket.covers);
    const alternative = each * bucket.calls.length;
    displacedCalls += bucket.calls.length;
    displacedTokens += tokens;
    wouldCost += alternative;
    // Only a measured comparison is worth printing: sgx's own median for the covering tool, over
    // the same window. Where sgx has not been called enough to have one, the cost stands alone.
    const perCall = each > 0 ? ` · \`${bucket.covers[0]}\` cost ~${fmtTokens(each)} tok a call here` : "";
    findings.push({
      kind: "displaced",
      severity: bucket.calls.length >= 20 ? "high" : bucket.calls.length >= 5 ? "medium" : "low",
      summary: `the agent ${HABIT[kind]} ${fmtInt(bucket.calls.length)}× here, costing ~${fmtTokens(tokens)} tok (~${fmtTokens(Math.round(tokens / Math.max(1, bucket.calls.length)))} a call)${perCall}`,
      action: `route it to \`${bucket.covers.join("` / `")}\``,
      evidence: bucket.calls.slice(0, 3).map((c) => shorten(c.input)),
      count: bucket.calls.length,
      tokens,
      guidance: `${STOP[kind]}: ${fmtInt(bucket.calls.length)} ${NOUN[kind]} here cost ~${fmtTokens(tokens)} tok. \`${bucket.covers.join("` / `")}\` ${bucket.covers.length === 1 ? "answers" : "answer"} the same question.`,
    });
  }

  // 1b. Leaks: displaced shell calls today's guard would still let through (docs/guard.md). The
  // structured tools need no replay — `Grep` on code is always denied, and so is an unranged `Read`
  // of a long file.
  const guardIndex = openIndex(abs);
  // Without a graph the guard cannot tell code from docs; the budget then counts every read as docs.
  let spent: Budget = budget(scan.calls, abs, () => false, indexed);
  if (guardIndex) {
    // Code as the guard sees it: an indexed file, or a directory holding one, in a programming language.
    const isCode = (path: string): boolean => {
      const rel = (path.startsWith("/") ? relative(abs, path) : path).replace(/^\.\//, "").replace(/\/$/, "");
      return rel !== "" && !rel.startsWith("..") && (guardIndex.file(rel) !== null || guardIndex.dir(rel));
    };
    try {
      spent = budget(scan.calls, abs, isCode, indexed);
      const leaks = [...byKind.values()]
        .flatMap((b) => b.calls)
        // Docs and config are displaced too (`show` serves a Markdown section), but the guard leaves
        // them to the shell on purpose, so only code counts as a hole in it.
        .filter((c) => SHELL_TOOLS.has(c.tool) && classify(c, abs, isCode) && decide({ kind: "shell", command: c.input }, abs, guardIndex).action === "allow")
        // The line passed; find the segment that is itself a read or search of code.
        .filter((c) =>
          segments(c.input).some((words) => {
            if (words.piped || !words.slice(1).some(isCode)) return false;
            const one = words.map((w) => (/[\s'"|;&<>]/.test(w) ? `'${w.replaceAll("'", "")}'` : w)).join(" ");
            return classify({ ...c, input: one }, abs, isCode) !== null;
          }),
        )
        .sort((a, b) => b.ts - a.ts);
      if (leaks.length > 0) {
        const tokens = estimateTokens("x".repeat(leaks.reduce((n, c) => n + c.resultChars, 0)));
        findings.push({
          kind: "unguarded",
          severity: leaks.length >= 20 ? "high" : leaks.length >= 5 ? "medium" : "low",
          summary: `${fmtInt(leaks.length)} displaced shell call${leaks.length === 1 ? "" : "s"} would still get past the guard today, costing ~${fmtTokens(tokens)} tok`,
          action: "close the hole in `decide` (src/claude/guard.ts), or install the hook where the agent ran (`sgx init --claude`)",
          evidence: leaks.slice(0, 3).map((c) => shorten(c.input)),
          count: leaks.length,
          tokens,
        });
      }
    } finally {
      guardIndex.close();
    }
  }

  // 1b'. Launches: sgx calls the shell never ran (src/claude/launch.ts). No sgx process started, so
  // telemetry cannot see them: they come from transcripts and the post-shell hook's log, one per
  // session and error. What the agent did next in that session is the cost — displaced reads after it.
  {
    const seen = new Map<string, { session: string; ts: number; command: string; error: string }>();
    for (const c of scan.calls) if (c.launchFailed) seen.set(`${c.session}\0${c.input}`, { session: c.session, ts: c.ts, command: c.input, error: c.launchFailed });
    for (const e of readLaunchLog(abs, opts.since)) {
      const key = `${e.session}\0${e.command}`;
      if (!seen.has(key)) seen.set(key, e);
    }
    const failures = [...seen.values()].sort((a, b) => b.ts - a.ts);
    if (failures.length > 0) {
      const first = new Map<string, number>();
      for (const f of failures) first.set(f.session, Math.min(first.get(f.session) ?? Infinity, f.ts));
      const after = scan.calls.filter((c) => !sgxToolOf(c.tool) && first.has(c.session) && c.ts >= first.get(c.session)! && !c.launchFailed && classify(c, abs, indexed) !== null);
      const tokens = estimateTokens("x".repeat(after.reduce((n, c) => n + c.resultChars, 0)));
      const sessions = first.size;
      findings.push({
        kind: "launch",
        severity: after.length >= 5 || failures.length >= 3 ? "high" : "medium",
        summary: `${fmtInt(failures.length)} sgx call${failures.length === 1 ? "" : "s"} never ran (${fmtInt(sessions)} session${sessions === 1 ? "" : "s"}); the agent then made ${fmtInt(after.length)} displaced read${after.length === 1 ? "" : "s"}${after.length ? `, ~${fmtTokens(tokens)} tok` : ""}`,
        action: "put this sgx on PATH as `sgx` (agents are then told the one-word form), and re-run `sgx init --global` so the post-shell hook tells the agent to retry",
        evidence: failures.slice(0, 3).map((f) => `${shorten(f.command, 60)} → ${shorten(f.error, 60)}`),
        count: failures.length,
        ...(after.length ? { tokens } : {}),
        guidance: "Run sgx inline as one command (`sgx search <text>`), never through a shell variable; if a call fails to launch, retry it before using grep.",
      });
    }
  }

  // 1c. Reach: another repository read through the shell, which `sgx repo add` would put behind
  // the guard and the tools (docs/token-budget.md P7). Registered and indexed ones are covered.
  if (scan.calls.length) {
    const isCode = (p: string) => {
      const rel = (p.startsWith("/") ? relative(abs, p) : p).replace(/^\.\//, "").replace(/\/$/, "");
      return rel !== "" && !rel.startsWith("..") && indexed(rel);
    };
    const [top] = otherRepos(scan.calls, abs, isCode, indexed).filter((o) => o.tokens >= OTHER_REPO_TOKENS && !siblingOf(abs, o.root));
    if (top) {
      const rel = relative(abs, top.root);
      const shown = rel.startsWith("..") ? rel : top.root;
      findings.push({
        kind: "reach",
        severity: top.tokens >= OTHER_REPO_TOKENS * 4 ? "high" : "medium",
        summary: `${fmtInt(top.calls)} shell read${top.calls === 1 ? "" : "s"} of ${shown} cost ~${fmtTokens(top.tokens)} tok: it is outside this repository, so no tool or guard covers it`,
        action: `\`sgx repo add ${shown}\` and \`sgx index --root ${shown}\`: search, show, outline and the guard then answer for it from its own graph`,
        evidence: top.examples.map((e) => shorten(e)),
        count: top.calls,
        tokens: top.tokens,
      });
    }
  }

  // 2. Wired but unused: the agent was busy and sgx was barely touched.
  if (!opts.noTranscripts && scan.calls.length >= BUSY_CALLS && summary.totals.calls + sgxCallsInTranscript < UNUSED_CALLS) {
    findings.push({
      kind: "unused",
      severity: "high",
      summary: `${fmtInt(scan.calls.length)} agent tool calls in this repository, and ${fmtInt(summary.totals.calls + sgxCallsInTranscript)} of them reached sgx`,
      action: "check the MCP server is wired: `sgx init --claude` (or `--codex`), then restart the agent",
      evidence: scan.calls.slice(0, 3).map((c) => `${c.tool} ${shorten(c.input, 60)}`),
      count: scan.calls.length,
    });
  }

  // 3. Errors that keep coming back are an instruction problem, not an agent problem.
  // A reason is what makes this actionable; rows recorded before outcomes existed have none.
  // An error that FIXED_AFTER clean calls of its tool have followed is fixed: it stays in `sgx usage`,
  // but a learned line telling every future session the tool "keeps failing" would now be false.
  for (const e of summary.errors.filter((x) => x.count >= 2 && x.error && (x.okSince ?? 0) < FIXED_AFTER).slice(0, 3)) {
    findings.push({
      kind: "failing",
      severity: e.count >= 5 ? "high" : "medium",
      summary: `\`${e.tool}\` failed the same way ${fmtInt(e.count)}×: ${shorten(e.error, 70)}`,
      action: `make \`${e.tool}\`'s description say what it needs, so the agent stops calling it that way`,
      evidence: [e.error],
      count: e.count,
      guidance: `\`${e.tool}\` keeps failing with: ${shorten(e.error, 100)}`,
    });
  }

  // 3b. Repairs that keep firing. These are not failures — the agent got an answer — but a repair
  // running often names a tool whose first answer is wrong, and it names it without telling any
  // future session to stop calling the tool, which is what a `failing` line would do.
  for (const r of summary.recovered.filter((x) => x.count >= 3).slice(0, 2)) {
    findings.push({
      kind: "recovered",
      severity: "low",
      summary: `\`${r.tool}\` was repaired ${fmtInt(r.count)}× by auto mode after: ${shorten(r.error, 70)}`,
      action: `the agent got an answer, but \`${r.tool}\` should produce it first time`,
      evidence: [r.error],
      count: r.count,
    });
  }

  // 4. The same question twice in one session.
  for (const a of summary.args.filter((x) => x.count >= 3 && !PLUMBING.has(x.tool)).slice(0, 2)) {
    findings.push({
      kind: "repeat",
      severity: "low",
      summary: `\`${a.tool}\` was asked the same thing ${fmtInt(a.count)}×, returning ~${fmtTokens(a.outTokens)} tok`,
      action: "the ledger should be deduplicating this; if it is not, the arguments differ in a way that defeats it",
      evidence: [shorten(a.args)],
      count: a.count,
      tokens: a.outTokens,
    });
  }

  // 5. One tool eating the context budget.
  for (const t of summary.tools.filter((x) => !PLUMBING.has(x.tool) && x.tokenShare >= COSTLY_SHARE && x.outTokens > 1000)) {
    findings.push({
      kind: "costly",
      severity: "medium",
      summary: `\`${t.tool}\` returned ${Math.round(100 * t.tokenShare)}% of every token sgx gave the agent (~${fmtTokens(t.outTokens)} tok over ${fmtInt(t.calls)} calls)`,
      action: `tune its defaults, or give it a smaller budget when the agent calls it`,
      evidence: summary.args.filter((a) => a.tool === t.tool).slice(0, 2).map((a) => shorten(a.args)),
      count: t.calls,
      tokens: t.outTokens,
    });
  }

  // 6. Slow enough that grep is the rational choice.
  for (const t of summary.tools.filter((x) => !PLUMBING.has(x.tool) && x.p95 >= SLOW_MS && x.calls >= 3)) {
    findings.push({
      kind: "slow",
      severity: "medium",
      summary: `\`${t.tool}\` p95 is ${Math.round(t.p95)}ms over ${fmtInt(t.calls)} calls`,
      action: "fix the latency before the routing: an agent that waits will grep instead",
      evidence: [],
      count: t.calls,
    });
  }

  // 7. `where` answers nothing without the semantic layer.
  const c = coverage(graph);
  const whereStat = summary.tools.find((t) => t.tool === "where");
  if (whereStat && c.judged === 0 && c.eligible > 0) {
    findings.push({
      kind: "stale",
      severity: "high",
      summary: `\`where\` was called ${fmtInt(whereStat.calls)}× with no semantic layer built (${fmtInt(c.eligible)} symbols eligible)`,
      action: "`sgx enrich`",
      evidence: summary.args.filter((a) => a.tool === "where").slice(0, 2).map((a) => shorten(a.args)),
      count: whereStat.calls,
      guidance: "The semantic layer is not built here, so `where` cannot answer: use `find` until `sgx enrich` has run.",
    });
  } else if (c.judged > 0 && c.stale > c.judged / 4) {
    findings.push({
      kind: "stale",
      severity: "low",
      summary: `${fmtInt(c.stale)} of ${fmtInt(c.judged + c.stale)} judged symbols are stale`,
      action: "`sgx enrich`",
      evidence: [],
      count: c.stale,
    });
  }

  const rank: Record<Severity, number> = { high: 0, medium: 1, low: 2 };
  findings.sort((a, b) => rank[a.severity] - rank[b.severity] || (b.tokens ?? 0) - (a.tokens ?? 0) || b.count - a.count);

  return {
    root: abs,
    window: { since: opts.since ?? null, until: Date.now() },
    findings,
    totals: {
      sgxCalls: summary.totals.calls,
      sgxTokens: summary.totals.outTokens,
      agentCalls: scan.calls.length,
      agentSessions: scan.sessions,
      displacedCalls,
      displacedTokens,
      guardedCalls,
      sgxWouldCost: wouldCost,
    },
    agents: scan.agents,
    budget: spent,
    shims: shimTally(abs, opts.since),
  };
}

const MARK: Record<Severity, string> = { high: "!", medium: "·", low: " " };

/** Where the tokens went: the largest rows per agent, and `show` priced against the read it replaces. */
function renderBudget(b: Budget): string[] {
  if (b.rows.length === 0) return [];
  const out = ["", "budget · tokens the agent read back, or wrote (✎), by where they went"];
  const agents = [...new Set(b.rows.map((r) => r.agent))];
  for (const agent of agents) {
    const rows = b.rows.filter((r) => r.agent === agent).slice(0, BUDGET_ROWS);
    const width = Math.max(...rows.map((r) => r.category.length));
    for (const r of rows) {
      out.push(`  ${agents.length > 1 ? `${agent.padEnd(7)} ` : ""}${r.category.padEnd(width)}  ${fmtInt(r.calls).padStart(5)} calls  ${`~${fmtTokens(r.tokens)}`.padStart(6)} tok${r.written ? " ✎" : "  "}  p50 ${fmtTokens(r.p50)}`);
    }
  }
  if (b.showPerHandle !== null && b.shellReadP50 !== null) {
    out.push(`  \`show\` ~${fmtTokens(b.showPerHandle)} tok a handle · a shell read of code ~${fmtTokens(b.shellReadP50)} tok a call`);
  }
  // P3's measure: what one edit costs to write, by how it was written (docs/token-budget.md).
  const ways = EDIT_WAYS.filter((w) => b.editP50[w] !== undefined);
  if (ways.length) out.push(`  edit output p50 ✎ ${ways.map((w) => `${w} ~${fmtTokens(b.editP50[w]!)}`).join(" · ")} tok`);
  return out;
}

/** The report as the CLI prints it. */
export function renderImprove(r: ImproveReport): string {
  const t = r.totals;
  const head = [
    `sgx improve · ${fmtInt(t.sgxCalls)} sgx call${t.sgxCalls === 1 ? "" : "s"} · ${fmtInt(t.agentCalls)} agent tool call${t.agentCalls === 1 ? "" : "s"} across ${fmtInt(t.agentSessions)} session${t.agentSessions === 1 ? "" : "s"}`,
  ];
  if (t.displacedCalls > 0) {
    head.push(`${fmtInt(t.displacedCalls)} of them were questions sgx answers, costing ~${fmtTokens(t.displacedTokens)} tok of the agent's context`);
  }
  if (t.guardedCalls > 0) head.push(`${fmtInt(t.guardedCalls)} more were stopped by the guard, which sent the agent to sgx instead`);
  head.push(...renderBudget(r.budget));
  if (r.shims.length) head.push(`  shims · ${r.shims.map((s) => `${s.agent} ${fmtInt(s.deny)} denied, ${fmtInt(s.allow)} allowed`).join(" · ")}`);
  if (r.findings.length === 0) {
    head.push("", "nothing to improve in this window — sgx is being used for what it is for");
    return head.join("\n");
  }
  const body: string[] = [];
  for (const f of r.findings) {
    body.push("", `${MARK[f.severity]} ${f.kind}: ${f.summary}`, `  → ${f.action}`);
    for (const e of f.evidence.filter(Boolean)) body.push(`    ${e}`);
  }
  const guided = r.findings.filter((f) => f.guidance).length;
  if (guided > 0) body.push("", `\`sgx improve --apply\` writes ${guided} of these into .sgx/instructions.md, which every new agent session reads.`);
  return [...head, ...body].join("\n");
}
