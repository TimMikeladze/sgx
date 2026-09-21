/**
 * fx behind the PATH shims, with the fake fx of docs/fx-testing.md: free, and faithful to how fx runs
 * a command (`zsh -i -c`, sourcing the user's startup files) and to the session log it writes.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openGraph } from "../db/graph.ts";
import { indexRepo } from "../index/indexer.ts";
import { scanTranscripts } from "../improve/transcripts.ts";
import { copyFixture, type TempRepo } from "../../test/helpers/repo.ts";
import { shimEnv, writeShims } from "./shims.ts";

const FAKE_FX = join(import.meta.dir, "..", "..", "test", "fake-fx", "fx.ts");
let repo: TempRepo;
let home: string;
beforeAll(async () => {
  repo = await copyFixture();
  const graph = openGraph(repo.root);
  await indexRepo(graph);
  graph.close();
  writeShims(repo.root, [process.execPath, join(import.meta.dir, "..", "cli.ts")]);
  // A user's startup files: one rebuilds PATH (the wrappers fall off), one runs a grep of its own.
  home = mkdtempSync(join(tmpdir(), "sgx-fxhome-"));
  const rc = 'export PATH=/usr/bin:/bin\ngrep -c localhost < /etc/hosts >/dev/null\n';
  for (const f of [".zshrc", ".bashrc"]) writeFileSync(join(home, f), rc);
});
afterAll(async () => {
  await repo.cleanup();
  rmSync(home, { recursive: true, force: true });
});

function fx(steps: string[], env: Record<string, string>) {
  const script = join(home, "script.json");
  // The runner's own shell settings must not leak in: the startup files under test are `home`'s.
  const { ZDOTDIR: _z, BASH_ENV: _b, SGX_AGENT: _a, ...base } = process.env;
  writeFileSync(script, JSON.stringify({ steps: steps.map((shell) => ({ shell })), final: "ok" }));
  const r = Bun.spawnSync([process.execPath, FAKE_FX, "ask", "--json", "--auto"], {
    cwd: repo.root,
    env: { ...base, HOME: home, FAKE_FX_SCRIPT: script, SGX_GUARD: "deny", ...env },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  return JSON.parse(r.stdout.toString()) as { exit_code: number; tool_calls: { command: string; exit_code: number }[] };
}

test("behind the shims, fx's grep of indexed code is denied even though its shell rebuilds PATH", async () => {
  const env = shimEnv(repo.root, { PATH: process.env.PATH, HOME: home });
  const reply = fx(["grep -rn login src"], env);
  expect(reply.tool_calls[0]!.exit_code).toBe(2);

  // The denial is in fx's own session log, which `sgx improve` reads.
  const scan = await scanTranscripts(repo.root, { home });
  const call = scan.calls.find((c) => c.agent === "fx" && c.input === "grep -rn login src");
  expect(call?.tool).toBe("Bash");
});

test("the user's startup files run unguarded, and a plain PATH prefix alone is not enough", () => {
  const env = shimEnv(repo.root, { PATH: process.env.PATH, HOME: home });
  // .zshrc's own grep ran and the command after it still works.
  expect(fx(["echo ready"], env).tool_calls[0]!.exit_code).toBe(0);
  // Without ZDOTDIR the startup file's PATH reset wins and the real grep runs: the bug this fixes.
  expect(fx(["grep -rn login src"], { PATH: env.PATH!, SGX_AGENT: "1" }).tool_calls[0]!.exit_code).toBe(0);
});
