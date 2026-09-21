/**
 * Tier 3 of docs/fx-testing.md: real fx, one tool call on a cheap model (~1¢). Opt in with
 * SGX_LIVE_FX=1 after an fx upgrade; skipped otherwise, because every run spends credits.
 */
import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { scanTranscripts } from "../improve/transcripts.ts";
import { SHIM_LOG, shimEnv, writeShims } from "./shims.ts";

const live = process.env.SGX_LIVE_FX === "1";
const root = join(import.meta.dir, "..", "..");

test.skipIf(!live)("live fx: its grep of indexed code is denied by the shims, and its log records it", async () => {
  writeShims(root, [process.execPath, join(root, "src", "cli.ts")]);
  const started = Date.now();
  const prompt = "Use your shell tool to run exactly this command, once, and nothing else: grep -rn 'async function runTask' src/harness — then reply with its exit code.";
  const r = Bun.spawnSync(["fx", "ask", "--auto", "--quiet", "--no-color", "--", prompt], {
    cwd: root,
    env: { ...process.env, ...shimEnv(root), FX_MODEL: process.env.FX_MODEL ?? "anthropic/claude-haiku-4.5" },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(r.exitCode).toBe(0);
  const scan = await scanTranscripts(root, { since: started });
  const grep = scan.calls.find((c) => c.agent === "fx" && c.input.includes("grep -rn"));
  expect(grep).toBeDefined();
  // The call reaching the transcript is not enough: the shim must have denied it.
  const log = join(root, SHIM_LOG);
  const decisions = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
  expect(decisions.some((d) => d.ts >= started && d.verb === "grep" && d.action === "deny")).toBe(true);
}, 240_000);
