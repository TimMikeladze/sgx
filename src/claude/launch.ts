import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { SGX_DIR } from "../db/graph.ts";

/**
 * An sgx call that never ran: the shell could not launch it (docs/guard.md, "When an sgx call never
 * runs"). sgx's own telemetry cannot see these — no sgx process started — so the post-shell hook
 * logs them here, and `sgx improve` also finds them in transcripts written before the hook existed.
 */
export const LAUNCH_LOG = "launch.jsonl";

/**
 * A line in which the shell itself says it could not launch something (`zsh:1: no such file or
 * directory: …`, `zsh: command not found: …`, `bash: line 1: …: No such file or directory`); Claude
 * Code's shell prints `(eval):1:`. Anchored on the shell's prefix, so output that merely quotes such
 * an error does not count.
 */
const LAUNCH_FAILED = /^(?:\/[\w/.-]*\/)?(?:zsh|bash|sh|dash|\(eval\))(?::\s*line)?(?::\s*\d+)?:.*(?:no such file or directory|command not found|permission denied)/i;

/** The shell's error line when `command` meant to run sgx and `output` shows it never launched. */
export function launchFailure(command: string, output: string): string | null {
  if (!/\bsgx\b|cli\.ts/.test(command)) return null;
  const line = output.split("\n").find((l) => LAUNCH_FAILED.test(l) && /sgx|cli\.ts|bun/.test(l));
  return line ? line.trim().slice(0, 200) : null;
}

export interface LaunchEntry {
  ts: number;
  session: string;
  command: string;
  error: string;
}

export function logLaunch(root: string, entry: LaunchEntry): void {
  try {
    mkdirSync(join(root, SGX_DIR), { recursive: true });
    appendFileSync(join(root, SGX_DIR, LAUNCH_LOG), `${JSON.stringify({ ...entry, command: entry.command.slice(0, 300) })}\n`);
  } catch {
    // The agent still gets the advice; the log is for `sgx improve`.
  }
}

export function readLaunchLog(root: string, since?: number): LaunchEntry[] {
  const file = join(root, SGX_DIR, LAUNCH_LOG);
  if (!existsSync(file)) return [];
  const out: LaunchEntry[] = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    try {
      const e = JSON.parse(line) as LaunchEntry;
      if (typeof e.ts === "number" && (since === undefined || e.ts >= since)) out.push(e);
    } catch {
      // A torn line is skipped.
    }
  }
  return out;
}
