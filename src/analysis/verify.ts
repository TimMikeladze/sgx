/**
 * `sgx verify-edit`: one verdict on the working tree's change (the agent-harness
 * plan §5.3, removed in 14587b2). In order: `check` on the diff, the repository's type-check,
 * then only the tests the graph says cover the changed symbols. The first failing step is the
 * answer, in one line that matters; the whole log goes to `.sgx/verify.log`. Never more than a
 * few hundred tokens, because the point is to replace the agent's own four-turn loop of
 * "run everything, read the tail, guess".
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Graph } from "../db/graph.ts";
import { SGX_DIR } from "../db/graph.ts";
import { commandFor, detectProbeCommand } from "./test-command.ts";
import { check, renderCheck } from "./check.ts";
import { changedSymbols, workingChanges, type SymLite } from "./diff.ts";
import { testsFor } from "./tests.ts";

export const VERIFY_LOG = join(SGX_DIR, "verify.log");
const TIMEOUT_MS = 10 * 60_000;

export interface VerifyStep {
  name: "check" | "types" | "tests";
  status: "ok" | "failed" | "skipped";
  /** The one line that matters: the first error, or why the step did not run. */
  detail: string;
  ms: number;
}

export interface VerifyResult {
  ok: boolean;
  changed: { files: number; symbols: number };
  steps: VerifyStep[];
  /** Type errors in files the change did not touch: callers the change broke. */
  brokenElsewhere: string[];
  log: string;
}

/** Run a command in the repository with the verify timeout; exit code and combined output. */
export async function run(root: string, args: string[]): Promise<{ code: number; out: string }> {
  const proc = Bun.spawn(args, { cwd: root, stdout: "pipe", stderr: "pipe", stdin: "ignore", env: { ...process.env, CI: "1" } });
  const timer = setTimeout(() => proc.kill(), TIMEOUT_MS);
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  clearTimeout(timer);
  return { code, out: `${out}\n${err}`.trim() };
}

/** The repository's own type-check: a `typecheck`/`type-check` script, else `tsc --noEmit` when there is a tsconfig. */
export function typecheckCommand(root: string): string[] | null {
  try {
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { scripts?: Record<string, string> };
    for (const name of ["typecheck", "type-check", "check:types", "types"]) {
      if (pkg.scripts?.[name]) return [existsSync(join(root, "bun.lock")) || existsSync(join(root, "bunfig.toml")) ? "bun" : existsSync(join(root, "pnpm-lock.yaml")) ? "pnpm" : "npm", "run", name];
    }
  } catch {
    // No package.json: fall through to tsconfig.
  }
  if (existsSync(join(root, "tsconfig.json"))) return [existsSync(join(root, "bun.lock")) ? "bunx" : "npx", "tsc", "--noEmit", "-p", "tsconfig.json"];
  return null;
}

/** `path(line,col): error TS…` → the paths, deduplicated, relative as printed. */
export const typeErrorFiles = (out: string): string[] => [...new Set([...out.matchAll(/^(\S+?)\(\d+,\d+\): error TS\d+/gm)].map((m) => m[1]!.replace(/^\.\//, "")))];

export async function verifyEdit(graph: Graph, opts: { typecheck?: boolean; tests?: boolean } = {}): Promise<VerifyResult> {
  const root = graph.root;
  const changes = await workingChanges(root);
  const symbols: SymLite[] = changedSymbols(graph, changes);
  const touched = new Set(changes.map((c) => c.path));
  const steps: VerifyStep[] = [];
  const log: string[] = [`sgx verify-edit · ${new Date().toISOString()} · ${changes.length} files, ${symbols.length} symbols`];
  let brokenElsewhere: string[] = [];

  // 1. Contract: rules, cycles, removed exports, stale docs — the cheapest and the most exact.
  let t0 = performance.now();
  const contract = await check(graph, { mode: "diff" });
  const errors = contract.findings.filter((f) => f.severity === "error");
  log.push("", "## check", renderCheck(contract));
  steps.push({ name: "check", status: errors.length ? "failed" : "ok", detail: errors.length ? `${errors.length} error${errors.length === 1 ? "" : "s"}: ${errors[0]!.rule} ${errors[0]!.path}:${errors[0]!.line} ${errors[0]!.message}` : `${contract.findings.length} finding${contract.findings.length === 1 ? "" : "s"}, no errors`, ms: performance.now() - t0 });

  // 2. Types: the whole project, because a caller two packages away is exactly what this is for.
  t0 = performance.now();
  const tc = opts.typecheck === false ? null : typecheckCommand(root);
  if (!tc) steps.push({ name: "types", status: "skipped", detail: opts.typecheck === false ? "skipped" : "no type-check found (no typecheck script, no tsconfig.json)", ms: 0 });
  else {
    const r = await run(root, tc);
    log.push("", `## types (${tc.join(" ")})`, r.out);
    const files = typeErrorFiles(r.out);
    brokenElsewhere = files.filter((f) => ![...touched].some((p) => p.endsWith(f) || f.endsWith(p)));
    const first = /^(\S+\(\d+,\d+\): error TS\d+: .*)$/m.exec(r.out)?.[1];
    steps.push({ name: "types", status: r.code === 0 ? "ok" : "failed", detail: r.code === 0 ? "clean" : `${(r.out.match(/error TS\d+/g) ?? []).length} errors${brokenElsewhere.length ? `, ${brokenElsewhere.length} in files the change did not touch` : ""}: ${first ?? tail(r.out)}`, ms: performance.now() - t0 });
  }

  // 3. Tests: only the ones that reach what changed, each on its own so the first failure names the file.
  t0 = performance.now();
  const probe = detectProbeCommand(root);
  const tests = testsFor(graph, symbols);
  if (opts.tests === false) steps.push({ name: "tests", status: "skipped", detail: "skipped", ms: 0 });
  else if (!probe) steps.push({ name: "tests", status: "skipped", detail: "no test command detected", ms: 0 });
  else if (tests.length === 0) steps.push({ name: "tests", status: "skipped", detail: symbols.length ? "no test reaches the changed symbols; run the suite yourself" : "nothing changed", ms: 0 });
  else {
    let failed: string | null = null;
    for (const file of tests) {
      const r = await run(root, commandFor(probe.file, file));
      log.push("", `## tests (${file})`, r.out);
      if (r.code !== 0) {
        failed = `${file}: ${tail(r.out)}`;
        break;
      }
    }
    steps.push({ name: "tests", status: failed ? "failed" : "ok", detail: failed ?? `${tests.length} covering test file${tests.length === 1 ? "" : "s"} pass`, ms: performance.now() - t0 });
  }

  const logPath = join(root, VERIFY_LOG);
  try {
    writeFileSync(logPath, `${log.join("\n")}\n`);
  } catch {
    // The verdict stands without the log.
  }
  return { ok: steps.every((s) => s.status !== "failed"), changed: { files: changes.length, symbols: symbols.length }, steps, brokenElsewhere, log: VERIFY_LOG };
}

/** The line that names the failure, when the runner prints one; else the last line. */
const tail = (text: string): string => {
  const lines = text.trim().split("\n").filter(Boolean);
  const named = lines.find((l) => /^\s*(\(fail\)|✗|×|FAIL\b|error:|Error:|AssertionError)/.test(l));
  return (named ?? lines[lines.length - 1] ?? "").trim().slice(0, 200);
};

/** The verdict as the agent reads it: one line per step, the failing one first, never more than ~600 tokens. */
export function renderVerify(r: VerifyResult): string {
  const mark = (s: VerifyStep) => (s.status === "ok" ? "ok  " : s.status === "failed" ? "FAIL" : "skip");
  const lines = [`${r.ok ? "verified" : "not verified"} · ${r.changed.files} file${r.changed.files === 1 ? "" : "s"}, ${r.changed.symbols} symbol${r.changed.symbols === 1 ? "" : "s"} changed`];
  const order = [...r.steps].sort((a, b) => Number(b.status === "failed") - Number(a.status === "failed"));
  for (const s of order) lines.push(`${mark(s)} ${s.name.padEnd(5)} ${s.detail}${s.ms ? ` (${Math.round(s.ms / 1000)} s)` : ""}`);
  if (r.brokenElsewhere.length) lines.push(`callers broken: ${r.brokenElsewhere.slice(0, 8).join(" ")}${r.brokenElsewhere.length > 8 ? " …" : ""}`);
  lines.push(`full log: ${r.log}`);
  return lines.join("\n").slice(0, 2400);
}
