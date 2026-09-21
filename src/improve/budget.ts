/**
 * Where an agent's tokens went, by kind of work and by agent (docs/token-budget.md P9).
 *
 * `displaced` counts the calls sgx could have answered; this counts everything, so a change can be
 * judged by what it did to the whole bill: reads through the shell, sgx's own answers, test output,
 * and the edits the agent had to *write* — output tokens, which cost several times what input does.
 */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { segments } from "../claude/guard.ts";
import { classify, sgxToolOf } from "./classify.ts";
import type { AgentCall } from "./transcripts.ts";

export type Category =
  | "sgx"
  | "sgx edit"
  | "shell read: code"
  | "shell read: docs & config"
  | "shell read: other repos"
  | "shell edit"
  | "edit tool"
  | "write tool"
  | "read tool"
  | "search tool"
  | "tests"
  | "shell other"
  | "other";

export interface BudgetRow {
  agent: string;
  category: Category;
  calls: number;
  /** Tokens the agent read back, or for an edit category, tokens it wrote. */
  tokens: number;
  /** Median tokens per call. */
  p50: number;
  written: boolean;
}

export interface Budget {
  rows: BudgetRow[];
  /**
   * Median output tokens of one edit, by how it was written, across agents: what P3's `edit` is
   * judged by (docs/token-budget.md). Only the ways that were used appear.
   */
  editP50: Partial<Record<EditWay, number>>;
  /** Median tokens per handle sgx `show` returned, beside the median shell read of code it replaces. */
  showPerHandle: number | null;
  shellReadP50: number | null;
}

/** The ways an agent writes a change, compared in the budget's "edit output p50" line. */
export const EDIT_WAYS = ["sgx edit", "shell edit", "edit tool", "write tool"] as const;
export type EditWay = (typeof EDIT_WAYS)[number];

const SHELL = new Set(["Bash", "shell", "local_shell"]);
const EDIT_TOOLS = new Set(["Edit", "MultiEdit", "NotebookEdit", "apply_patch"]);
const SHELL_EDIT = /python3?\s+-\s*<<|\bsed\s+-i\b|\bcat\s+>{1,2}|\btee\s|\bapply_patch\b|\bperl\s+-p?i\b/;
const TESTS = /\b(?:bun|npm|pnpm|yarn|npx|node)\b[^\n|;&]*\btest\b|\b(?:vitest|jest|pytest|go test|cargo test)\b/;
const OUTSIDE_READ = /\b(?:grep|rg|cat|sed\s+-n|head|tail|ls|find)\b[^\n|;&]*(?:\s|=|')(?:\.\.\/|~\/|\/Users\/|\/home\/)/;
const READ_VERB = /^(?:grep|egrep|rg|ag|ack|cat|head|tail|sed|ls|find|fd|tree|nl|bat)$/;

const tok = (chars: number): number => Math.ceil(chars / 4);

function median(xs: number[]): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)]!;
}

/** One call's category. `isCode` and `indexed` are the guard's and the index's view of a path. */
export function categorize(call: AgentCall, root: string, isCode: (p: string) => boolean, indexed: (p: string) => boolean): Category {
  const tool = sgxToolOf(call.tool);
  if (tool === "edit") return "sgx edit";
  if (tool) return "sgx";
  if (EDIT_TOOLS.has(call.tool)) return "edit tool";
  // A whole file written: mostly new files, which no tool makes cheaper.
  if (call.tool === "Write") return "write tool";
  if (call.tool === "Read" || call.tool === "NotebookRead") return "read tool";
  if (call.tool === "Grep" || call.tool === "Glob") return "search tool";
  if (!SHELL.has(call.tool)) return "other";
  const cmd = call.input;
  const first = segments(cmd)[0]?.find((w) => !/^[A-Za-z_]\w*=/.test(w))?.split("/").pop() ?? "";
  const sgxLine = /(?:^|\/)(?:sgx|dist\/sgx|src\/cli\.ts)\s+(\w+)/.exec(cmd.split("\n")[0]!);
  if (first === "sgx" || sgxLine) return sgxLine?.[1] === "edit" ? "sgx edit" : "sgx";
  if (SHELL_EDIT.test(cmd)) return "shell edit";
  const d = classify(call, root, indexed);
  if (d) {
    // A read names its file; a search may name only docs (`grep x README.md`), which is not code.
    const words = segments(cmd).flat();
    const docsOnly = !words.some(isCode) && words.some((w) => indexed(w));
    return classify(call, root, isCode) && !docsOnly ? "shell read: code" : "shell read: docs & config";
  }
  if (TESTS.test(cmd)) return "tests";
  if (OUTSIDE_READ.test(cmd) || (/^cd\s+(?:\.\.|~|\/)/.test(cmd) && segments(cmd).some((w) => READ_VERB.test(w[0] ?? "")))) return "shell read: other repos";
  return "shell other";
}

export function budget(calls: AgentCall[], root: string, isCode: (p: string) => boolean, indexed: (p: string) => boolean): Budget {
  const groups = new Map<string, { agent: string; category: Category; costs: number[]; written: boolean }>();
  const perHandle: number[] = [];
  const shellReads: number[] = [];
  for (const c of calls) {
    const category = categorize(c, root, isCode, indexed);
    const written = (EDIT_WAYS as readonly string[]).includes(category);
    const cost = tok(written ? (c.inputChars ?? c.input.length) : c.resultChars);
    const key = `${c.agent}\0${category}`;
    const g = groups.get(key) ?? { agent: c.agent, category, costs: [], written };
    g.costs.push(cost);
    groups.set(key, g);
    if (category === "shell read: code") shellReads.push(tok(c.resultChars));
    if (sgxToolOf(c.tool) === "show") {
      let handles = 1;
      try {
        handles = Math.max(1, (JSON.parse(c.input).handles ?? []).length);
      } catch {}
      perHandle.push(tok(c.resultChars) / handles);
    }
  }
  const rows = [...groups.values()]
    .map((g) => ({ agent: g.agent, category: g.category, calls: g.costs.length, tokens: g.costs.reduce((a, b) => a + b, 0), p50: median(g.costs), written: g.written }))
    .sort((a, b) => a.agent.localeCompare(b.agent) || b.tokens - a.tokens);
  const editP50: Partial<Record<EditWay, number>> = {};
  for (const way of EDIT_WAYS) {
    const costs = [...groups.values()].filter((g) => g.category === way).flatMap((g) => g.costs);
    if (costs.length) editP50[way] = median(costs);
  }
  return {
    rows,
    editP50,
    showPerHandle: perHandle.length ? Math.round(median(perHandle)) : null,
    shellReadP50: shellReads.length ? median(shellReads) : null,
  };
}

/** A repository outside this one that the agent read through the shell. */
export interface OtherRepo {
  root: string;
  calls: number;
  tokens: number;
  examples: string[];
}

/**
 * The repositories behind the "shell read: other repos" row, most tokens first: each outside path a
 * read names, walked up to its nearest `.git`. What `sgx repo add` would bring into reach (P7).
 */
export function otherRepos(calls: AgentCall[], root: string, isCode: (p: string) => boolean, indexed: (p: string) => boolean, home = homedir()): OtherRepo[] {
  const byRoot = new Map<string, OtherRepo>();
  const repoOf = (abs: string): string | null => {
    for (let dir = abs; dir !== dirname(dir); dir = dirname(dir)) if (existsSync(join(dir, ".git"))) return dir;
    return null;
  };
  for (const c of calls) {
    if (categorize(c, root, isCode, indexed) !== "shell read: other repos") continue;
    const roots = new Set<string>();
    let base = root;
    for (const words of segments(c.input)) {
      if (words[0] === "cd" && words[1]) base = resolve(base, words[1].replace(/^~(?=\/|$)/, home));
      for (const w of words.slice(1)) {
        if (!/^(?:\.\.\/|~\/|\/)/.test(w)) continue;
        const abs = resolve(base, w.replace(/^~(?=\/)/, home).replace(/[*?[{].*$/, ""));
        const repo = repoOf(abs);
        if (repo && repo !== root && !abs.startsWith(`${root}/`)) roots.add(repo);
      }
      if (words[0] !== "cd" && base !== root && !base.startsWith(`${root}/`)) {
        const repo = repoOf(base);
        if (repo) roots.add(repo);
      }
    }
    for (const r of roots) {
      const o = byRoot.get(r) ?? { root: r, calls: 0, tokens: 0, examples: [] };
      o.calls++;
      o.tokens += tok(c.resultChars);
      if (o.examples.length < 3) o.examples.push(c.input.split("\n")[0]!);
      byRoot.set(r, o);
    }
  }
  return [...byRoot.values()].sort((a, b) => b.tokens - a.tokens);
}
