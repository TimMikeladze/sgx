/**
 * A stand-in for the fx CLI with a scripted model (docs/fx-testing.md): free, deterministic, and
 * faithful where sgx depends on fx — how commands run, and the session log fx writes.
 *
 * `FAKE_FX_SCRIPT` names a JSON file `{ "steps": [{ "shell": "<command>" }], "final": "<answer>" }`.
 * `FAKE_FX_SHELL` overrides the shell (default: `/bin/zsh -i -c`, as fx runs it; `bash -i -c` where
 * there is no zsh).
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const argv = process.argv.slice(2);
const json = argv.includes("--json");
const out = (v: unknown) => process.stdout.write(`${typeof v === "string" ? v : JSON.stringify(v)}\n`);

if (argv[0] === "--version") {
  out("fx 0.0.10 (fake)");
  process.exit(0);
}
if (argv[0] === "status") {
  out({ kind: "status", model: "fake/scripted", auth: "fake", permission_mode: "auto" });
  process.exit(0);
}
if (argv[0] === "models") {
  out({ kind: "models", ids: ["fake/scripted"] });
  process.exit(0);
}
if (argv[0] !== "ask") {
  console.error(`fake fx: unsupported command ${argv[0] ?? "(none)"}`);
  process.exit(2);
}

const script = JSON.parse(readFileSync(process.env.FAKE_FX_SCRIPT ?? "", "utf8")) as { steps?: { shell: string }[]; final?: string };
const shell = process.env.FAKE_FX_SHELL?.split(" ") ?? (existsSync("/bin/zsh") ? ["/bin/zsh", "-i", "-c"] : ["bash", "-i", "-c"]);
const cwd = process.cwd();
const id = `fake${Date.now().toString(36)}`;
const events: unknown[] = [];
let seq = 0;
const event = (e: unknown) => events.push({ schema_version: 2, seq: ++seq, timestamp_ms: Date.now(), event: e });
event({ user: { text: "(scripted)", images: [], work_id: null } });

const toolCalls: unknown[] = [];
for (const [i, step] of (script.steps ?? []).entries()) {
  const callId = `call_${i}`;
  const r = Bun.spawnSync([...shell, step.shell], { cwd, env: process.env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  const output = r.stdout.toString() + r.stderr.toString();
  toolCalls.push({ name: "shell", command: step.shell, exit_code: r.exitCode });
  event({ tool_call: { call_id: callId, tool_name: "shell", arguments_json: JSON.stringify({ action: "run", command: step.shell }) } });
  const preview = JSON.stringify({ state: "completed", backend: "captured", exit_code: r.exitCode, output_delta: output });
  event({ tool_result: { call_id: callId, tool_name: "shell", status: r.exitCode === 0 ? "success" : "failure", output_bytes: preview.length, preview } });
}
const final = script.final ?? "done";
event({ assistant: { text: final } });
event({ turn_completed: { files: [] } });

if (!argv.includes("--no-save")) {
  const dir = join(homedir(), ".fx", "sessions", id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "session.json"), JSON.stringify({ schema_version: 4, id, origin_workspace_root: cwd, workspace_root: cwd }));
  writeFileSync(join(dir, "events.jsonl"), `${events.map((e) => JSON.stringify(e)).join("\n")}\n`);
}
if (json) out({ exit_code: 0, model: "fake/scripted", session_id: id, tool_calls: toolCalls, usage: { input_tokens: 0, output_tokens: 0 }, output: final, final_output: final });
else out(final);
