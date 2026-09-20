import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GIT_ENV } from "../test/helpers/repo.ts";

export const project = join(import.meta.dir, "..");
export const binary = join(project, "dist", "sgx");
/** A per-run registry home, so end-to-end runs never touch the developer's own workspaces. */
export const sgxHome = mkdtempSync(join(tmpdir(), "sgx-e2e-home-"));
/** `SGX_OFFLINE` keeps the run off the network: no end-to-end step may depend on GitHub being up. */
export const env = { ...process.env, ...GIT_ENV, SGX_HOME: sgxHome, SGX_OFFLINE: "1" };
export function assert(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}
export async function ensureBinary(): Promise<void> {
  if (await Bun.file(binary).exists()) return;
  await command([process.execPath, "run", "build"], project, undefined, 120_000);
}
export async function command(args: string[], cwd: string, input?: string, timeout = 30_000): Promise<string> {
  const proc = Bun.spawn(args, { cwd, env, stdin: input === undefined ? "ignore" : new Blob([input]), stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => proc.kill("SIGKILL"), timeout);
  try {
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    assert(code === 0, `${args.join(" ")} exited ${code}\n${stderr}\n${stdout}`);
    return stdout.trim();
  } finally { clearTimeout(timer); }
}
/** Drain both pipes immediately; bound readiness and shutdown even on a broken child. */
export function service(args: string[], root: string) {
  const proc = Bun.spawn([binary, ...args, "--root", root], { cwd: root, env, stdout: "pipe", stderr: "pipe" });
  let output = "", errors = "";
  async function drain(stream: ReadableStream<Uint8Array>, append: (s: string) => void) {
    const decoder = new TextDecoder();
    for await (const chunk of stream) append(decoder.decode(chunk, { stream: true }));
  }
  const drained = Promise.all([drain(proc.stdout, s => output += s), drain(proc.stderr, s => errors += s)]);
  return {
    /**
     * `timeoutMs` is a ceiling on a hang, not a latency budget: a passing run satisfies the
     * predicate in milliseconds, so a generous deadline costs nothing and keeps a loaded shared
     * runner from failing the watcher step for being slow rather than wrong.
     */
    async until(predicate: (s: string) => boolean, timeoutMs = 60_000): Promise<string> {
      const deadline = performance.now() + timeoutMs;
      while (!predicate(output)) {
        assert(proc.exitCode === null && performance.now() < deadline, `service ${args[0]} failed or timed out\n${output}\n${errors}`);
        await Bun.sleep(20);
      }
      return output;
    },
    async close() {
      proc.kill();
      const timer = setTimeout(() => proc.kill("SIGKILL"), 2_000);
      try { await proc.exited; await drained; } finally { clearTimeout(timer); }
    },
  };
}
