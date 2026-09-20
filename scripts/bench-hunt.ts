#!/usr/bin/env bun
/**
 * What `sgx hunt` is actually worth: seed a real regression, hunt it, restore, repeat.
 *
 * Every case is a one-line mutation of this repository's own source that breaks a test which
 * covers it, so the culprit is known exactly. Three arms run over the same cases:
 *
 *   judged     the whole loop: a judged prior, case-level probes
 *   facts      no model at all: the graph's own ranking, same probes
 *   files      judged, but probes are whole test files — what the loop was before case probes
 *
 * The mutation is restored in a `finally`, and the run refuses to start if any target file already
 * differs from its committed content, so a crash can never leave a seeded bug behind.
 *
 *   bun run scripts/bench-hunt.ts [--arms judged,facts,files] [--rounds 3] [--case margin]
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openGraph } from "../src/db/graph.ts";
import { hunt, type HuntResult } from "../src/loop/hunt.ts";
import { labelLast, recordHunt } from "../src/loop/record.ts";
import { detectProbeCommand, makeRunner } from "../src/loop/runner.ts";

interface Case {
  name: string;
  file: string;
  /** Exact text to replace, and what to replace it with: a real one-line regression. */
  from: string;
  to: string;
  /** The symbol the mutation breaks, as `path#qualname`. */
  culprit: string;
  /** What a person would type, quoting the failing case the way a test runner prints it. */
  symptom: string;
}

const CASES: Case[] = [
  {
    name: "margin",
    file: "src/loop/bisect.ts",
    from: "  if (r.length === 1) return 1;",
    to: "  if (r.length === 1) return 0;",
    culprit: "src/loop/bisect.ts#margin",
    symptom: "bisect.test.ts fails: 'a lone candidate has the whole margin' — expected 1, received 0",
  },
  {
    name: "normalize",
    file: "src/loop/bisect.ts",
    from: "  if (total <= 0) return Object.fromEntries(keys.map((k) => [k, 1 / keys.length]));",
    to: "  if (total <= 0) return {};",
    culprit: "src/loop/bisect.ts#normalize",
    symptom: "bisect.test.ts fails: 'normalize falls back to uniform when every weight is zero' — got {} instead of {a: 0.5, b: 0.5}",
  },
  {
    name: "chooseProbe",
    file: "src/loop/bisect.ts",
    from: "    if (done.has(probe.id)) continue;",
    to: "    if (false && done.has(probe.id)) continue;",
    culprit: "src/loop/bisect.ts#chooseProbe",
    symptom: "bisect.test.ts fails: 'probes already run, and probes over candidates the belief ruled out, are skipped' — expected null, received a probe",
  },
  {
    name: "stackFrames",
    file: "src/loop/facts.ts",
    from: '  /File "([^"]+)", line (\\d+)/g,',
    to: "",
    culprit: "src/loop/facts.ts#stackFrames",
    symptom: "hunt.test.ts fails: 'a stack frame names the file and line, in either common shape' — the python frame came back empty",
  },
  {
    name: "testCases",
    file: "src/loop/probes.ts",
    from: "^\\s*(?:test|it|bench)",
    to: "^\\s*(?:test|bench)",
    culprit: "src/loop/probes.ts#testCases",
    symptom: "probes.test.ts fails: 'test cases are read out of the file, with the lines each one owns' — 'does the other thing' is missing",
  },
  {
    name: "sliceSource",
    file: "src/loop/facts.ts",
    from: "  const body = text.split(\"\\n\").slice(Math.max(0, startLine - 1), endLine).join(\"\\n\");",
    to: "  const body = text.split(\"\\n\").slice(startLine, endLine).join(\"\\n\");",
    culprit: "src/loop/facts.ts#sliceSource",
    symptom: "hunt.test.ts fails: \"a candidate's source is its own lines, clipped\" — expected 'b\\nc', received 'c'",
  },
];

type Arm = "judged" | "facts" | "files";

interface Row {
  case: string;
  arm: Arm;
  rank: number | null;
  p: number;
  decision: string;
  named: boolean;
  right: boolean;
  probes: number;
  requests: number;
  seconds: number;
}

const root = process.cwd();
const args = process.argv.slice(2);
const flag = (name: string, fallback: string): string => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? (args[i + 1] ?? fallback) : fallback;
};
const arms = flag("arms", "judged,facts,files").split(",") as Arm[];
const rounds = Number(flag("rounds", "3"));
const only = flag("case", "");
const cases = only ? CASES.filter((c) => c.name === only) : CASES;

/** Apply one mutation, run `fn`, and put the file back whatever happens. */
async function withRegression<T>(c: Case, fn: () => Promise<T>): Promise<T> {
  const path = join(root, c.file);
  const original = readFileSync(path, "utf8");
  if (!original.includes(c.from)) throw new Error(`${c.name}: '${c.from.slice(0, 40)}…' is not in ${c.file}`);
  const restore = () => writeFileSync(path, original);
  process.once("SIGINT", restore);
  writeFileSync(path, original.replace(c.from, c.to));
  try {
    return await fn();
  } finally {
    restore();
    process.off("SIGINT", restore);
  }
}

function measure(c: Case, arm: Arm, result: HuntResult, seconds: number, culpritHandle: string | null): Row {
  const rank = culpritHandle ? result.top.findIndex((t) => t.handle === culpritHandle) : -1;
  const named = result.decision.target === "accept";
  const leader = result.top[0]?.handle ?? null;
  return {
    case: c.name,
    arm,
    rank: rank >= 0 ? rank + 1 : null,
    p: rank >= 0 ? (result.top[rank]?.p ?? 0) : 0,
    decision: result.decision.target ?? result.decision.action,
    named,
    right: named && leader === culpritHandle,
    probes: result.probes.length,
    requests: result.requests,
    seconds,
  };
}

const rows: Row[] = [];
const commands = detectProbeCommand(root);
if (!commands) throw new Error("no test command detected in this repository");

for (const c of cases) {
  for (const arm of arms) {
    const started = performance.now();
    const row = await withRegression(c, async () => {
      const graph = openGraph(root);
      try {
        // No re-index: every mutation is one line inside an existing symbol, so the graph's
        // structure is unchanged, and a hunt reads candidate source from disk. It also keeps this
        // script out of a lock fight with a watcher or an MCP server on the same repository.
        const found = graph
          .stmt<{ handle: string }, [string, string]>(
            "SELECT s.handle FROM symbols s JOIN files f ON f.id = s.file_id WHERE f.path = ? AND s.qualname = ?",
          )
          .get(...(c.culprit.split("#") as [string, string]));
        const result = await hunt(graph, root, c.symptom, {
          rounds,
          ...(arm === "facts" ? { asker: null } : {}),
          ...(arm === "files" ? { cases: false } : {}),
          runner: makeRunner(root, commands, 90_000),
        });
        // A bench hunt is a real hunt with a known answer: recording and labelling it is how the
        // calibration set gets built in the first place.
        recordHunt(root, result);
        labelLast(root, found?.handle ?? null);
        return measure(c, arm, result, (performance.now() - started) / 1000, found?.handle ?? null);
      } finally {
        graph.close();
      }
    });
    rows.push(row);
    console.log(
      `${row.case.padEnd(12)} ${row.arm.padEnd(7)} rank ${String(row.rank ?? "—").padStart(2)}  ${`${Math.round(100 * row.p)}%`.padStart(4)}  ${row.decision.padEnd(8)} ${row.right ? "right" : row.named ? "WRONG" : "—    "}  ${row.probes} probes  ${row.requests} req  ${row.seconds.toFixed(1)}s`,
    );
  }
}

console.log("");
for (const arm of arms) {
  const mine = rows.filter((r) => r.arm === arm);
  if (mine.length === 0) continue;
  const top1 = mine.filter((r) => r.rank === 1).length;
  const top3 = mine.filter((r) => r.rank !== null && r.rank <= 3).length;
  const right = mine.filter((r) => r.right).length;
  const wrong = mine.filter((r) => r.named && !r.right).length;
  const seconds = mine.reduce((n, r) => n + r.seconds, 0) / mine.length;
  const requests = mine.reduce((n, r) => n + r.requests, 0) / mine.length;
  console.log(
    `${arm.padEnd(7)} top1 ${top1}/${mine.length}  top3 ${top3}/${mine.length}  named right ${right}  named wrong ${wrong}  ${requests.toFixed(1)} req  ${seconds.toFixed(1)}s per case`,
  );
}

writeFileSync(join(root, ".sgx", "bench-hunt.json"), `${JSON.stringify({ ts: Date.now(), rounds, rows }, null, 2)}\n`);
console.log("\nrows written to .sgx/bench-hunt.json");
