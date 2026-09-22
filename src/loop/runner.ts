/**
 * Running a probe: the repository's own test command, on one file — or on one case in it, which is
 * what lets the bisect separate candidates that share a file.
 *
 * A probe is an ordinary command in the user's repository, started only by an explicit `sgx hunt`.
 * `--dry-run` plans the probes without running any, and an unknown project simply has no runner —
 * the hunt then reports its prior and escalates rather than inventing a command.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Probe } from "./bisect.ts";
import type { ProbeRun, ProbeRunner } from "./hunt.ts";
import { unshimmed } from "../claude/shims.ts";

export const DEFAULT_TIMEOUT_MS = 120_000;
/** Where the probe's file goes in a command template, and where one case's name goes. */
export const FILE_TOKEN = "{file}";
export const TEST_TOKEN = "{test}";

/** How this repository runs one test file, and one case inside it. */
export interface ProbeCommands {
  file: string;
  /** Absent when the runner cannot select a single case: the hunt then stays file-level. */
  case?: string;
}

/** The test commands for this repository. */
export function detectProbeCommand(root: string): ProbeCommands | null {
  const has = (name: string) => existsSync(join(root, name));
  if (has("bunfig.toml") || has("bun.lock") || has("bun.lockb")) {
    return { file: `bun test ${FILE_TOKEN}`, case: `bun test ${FILE_TOKEN} -t ${TEST_TOKEN}` };
  }
  if (has("package.json")) {
    try {
      const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { scripts?: Record<string, string> };
      if (pkg.scripts?.test) {
        // A `test` script that is bun's own runner is run as bun runs it: a repository without a
        // lockfile yet is still a bun repository, and `npm` is not on every machine sgx runs on.
        if (/^bun\s+test\b/.test(pkg.scripts.test)) return { file: `bun test ${FILE_TOKEN}`, case: `bun test ${FILE_TOKEN} -t ${TEST_TOKEN}` };
        const run = has("pnpm-lock.yaml") ? `pnpm test ${FILE_TOKEN}` : has("yarn.lock") ? `yarn test ${FILE_TOKEN}` : `npm test -- ${FILE_TOKEN}`;
        // Jest, Vitest and bun all select a case with -t; a project whose `test` script is
        // something else will simply see that filter ignored, and the probe stays honest because
        // its outcome is still the file's.
        return { file: run, case: `${run} -t ${TEST_TOKEN}` };
      }
    } catch {
      // An unreadable package.json is not a test command.
    }
  }
  if (has("pytest.ini") || has("pyproject.toml") || has("tox.ini")) {
    return { file: `pytest ${FILE_TOKEN}`, case: `pytest ${FILE_TOKEN} -k ${TEST_TOKEN}` };
  }
  if (has("go.mod")) return { file: `go test ${FILE_TOKEN}`, case: `go test -run ${TEST_TOKEN} ${FILE_TOKEN}` };
  return null;
}

/** Split a command template on whitespace and substitute the probe's file and case. */
export function commandFor(template: string, file: string, test?: string): string[] {
  const parts = template.trim().split(/\s+/).filter(Boolean);
  const args = parts.includes(FILE_TOKEN) ? parts.map((p) => (p === FILE_TOKEN ? file : p)) : [...parts, file];
  return args.map((p) => (p === TEST_TOKEN ? (test ?? "") : p)).filter((p) => p !== "");
}

const lastLine = (text: string): string => {
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
  const line = lines.at(-1) ?? "";
  return line.length > 200 ? `${line.slice(0, 200)}…` : line;
};

/**
 * Run one probe in `root`. A non-zero exit means the symptom reproduced. A case probe uses the
 * case template; without one, every probe runs its whole file.
 */
export function makeRunner(root: string, commands: ProbeCommands, timeoutMs = DEFAULT_TIMEOUT_MS): ProbeRunner {
  return async (probe: Probe): Promise<ProbeRun> => {
    const template = probe.test && commands.case ? commands.case : commands.file;
    const args = commandFor(template, probe.file, probe.test);
    const started = performance.now();
    const child = Bun.spawn(args, { cwd: root, stdout: "pipe", stderr: "pipe", env: { ...unshimmed(), CI: "1" } });
    const timer = setTimeout(() => child.kill(), timeoutMs);
    const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
    const exitCode = await child.exited;
    clearTimeout(timer);
    return {
      probe: probe.id,
      kind: probe.kind,
      command: args.join(" "),
      source: "run",
      failed: exitCode !== 0,
      exitCode,
      ms: performance.now() - started,
      covers: probe.covers,
      detail: lastLine(err) || lastLine(out),
    };
  };
}
