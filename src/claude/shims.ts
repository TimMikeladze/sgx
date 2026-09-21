/**
 * PATH shims (docs/token-budget.md P8): the guard for agents that expose no hooks — fx, harness
 * workers, any agent that works through a shell. `sgx shims` writes `grep rg cat sed head tail find ls`
 * wrappers into `.sgx/bin`. With `.sgx/bin` first on PATH and `SGX_AGENT=1`, each wrapper asks the
 * guard about its own argv: allowed runs the real binary, denied prints the redirect and exits 2.
 * Without `SGX_AGENT=1` a wrapper is a plain pass-through, so a person's shell and scripts are
 * never affected even when the directory is on their PATH.
 */
import { appendFileSync, chmodSync, existsSync, fstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Command } from "../cli.ts";
import { SGX_DIR } from "../db/graph.ts";
import { detectAgent } from "../telemetry/agent.ts";
import { guard, guardMode, openIndex } from "./guard.ts";
import { selfCommand } from "./init.ts";
import { decideShell, graphCounter } from "./transparent.ts";

export const SHIM_VERBS = ["grep", "rg", "cat", "sed", "head", "tail", "find", "ls"] as const;
/** Where the wrappers live, under the repository. */
export const SHIM_DIR = join(SGX_DIR, "bin");
/** One JSON line per decision a wrapper asked for: what fx and harness workers did, measured. */
export const SHIM_LOG = join(SGX_DIR, "shims.jsonl");
/** Verbs that read their input when named no file: a filter over a pipe needs no guard. */
const FILTERS = new Set(["grep", "rg", "cat", "sed", "head", "tail"]);

const sq = (s: string): string => `'${s.replaceAll("'", `'\\''`)}'`;

/**
 * One wrapper. The fast path is plain sh, no sgx process: under `SGX_AGENT` unset, and for a filter
 * reading a pipe that names no existing path (`… | grep x`, `… | head -20`), the real binary runs
 * directly. Everything else costs one `sgx shim` call.
 */
export function shimScript(verb: string, root: string, cli: string[], opts: { transparent?: boolean } = {}): string {
  const dir = join(root, SHIM_DIR);
  // Transparent (docs/transparent.md): sgx may answer in the command's place. Exit 3 is "answered,
  // found", 4 "answered, nothing found" (grep's 0 and 1); 2 is a refusal, as in the classic shim.
  const ask = opts.transparent
    ? `${cli.map(sq).join(" ")} shim ${verb} --root ${sq(root)} --transparent -- "$@"
    case $? in 0) ;; 3) exit 0 ;; 4) exit 1 ;; *) exit 2 ;; esac`
    : `${cli.map(sq).join(" ")} shim ${verb} --root ${sq(root)} -- "$@" || exit 2`;
  return `#!/bin/sh
# sgx shim for ${verb}, written by \`sgx shims\` (docs/guard.md). Active only when SGX_AGENT=1.
self_dir=${sq(dir)}
if [ "\${SGX_AGENT:-}" = "1" ]; then
  fast=
${
  FILTERS.has(verb)
    ? `  if [ -p /dev/stdin ]; then
    fast=1
    for a in "$@"; do
      case "$a" in -*) ;; *) if [ -e "$a" ]; then fast=; break; fi ;; esac
    done
  fi
`
    : ""
}  if [ -z "$fast" ]; then
    ${ask}
  fi
fi
IFS=:
for d in $PATH; do
  case "$d" in "$self_dir"|"$self_dir/") continue ;; esac
  if [ -x "$d/${verb}" ]; then unset IFS; exec "$d/${verb}" "$@"; fi
done
echo "sgx shim: no ${verb} on PATH besides $self_dir" >&2
exit 127
`;
}

/** Startup files for the agent's own shell, which would otherwise rebuild PATH without the wrappers. */
export const SHELL_DIR = join(SGX_DIR, "zsh");
const ZSH_FILES = [".zshenv", ".zprofile", ".zshrc", ".zlogin"];

/**
 * An agent's shell tool often starts `zsh` (fx runs `/bin/zsh`), which sources the user's startup
 * files, and those rebuild PATH: the wrappers fall off the front. With `ZDOTDIR` pointed here, each
 * startup file sources the user's own, then puts `.sgx/bin` back in front. `bash` reads `BASH_ENV`.
 */
function shellFiles(root: string): { dir: string; bashEnv: string } {
  const dir = join(root, SHELL_DIR);
  const bin = join(root, SHIM_DIR);
  mkdirSync(dir, { recursive: true });
  const front = `if [ "\${SGX_AGENT:-}" = "1" ]; then PATH=${sq(bin)}:"$(printf %s "$PATH" | command -p tr : '\\n' | command -p grep -vxF ${sq(bin)} | command -p paste -sd: -)"; export PATH; fi`;
  // Your own startup files run unguarded (SGX_AGENT=0 while they run): they are the shell's setup,
  // not the agent's reads — a `.zshrc` that greps `~/.npmrc` must not be denied.
  const unguarded = (source: string) => ['__sgx_agent="${SGX_AGENT:-}"', "SGX_AGENT=0", source, 'SGX_AGENT="$__sgx_agent"', "unset __sgx_agent"];
  for (const f of ZSH_FILES) {
    const lines = [
      `# sgx: written by \`sgx shims\`. Sources your ${f}, then keeps the sgx wrappers first on PATH.`,
      '__sgx_home="${SGX_USER_ZDOTDIR:-$HOME}"',
      ...unguarded(`[ -f "$__sgx_home/${f}" ] && ZDOTDIR="$__sgx_home" . "$__sgx_home/${f}"`),
      `ZDOTDIR=${sq(dir)}`,
      "unset __sgx_home",
      front,
    ];
    writeFileSync(join(dir, f), `${lines.join("\n")}\n`);
  }
  const bashEnv = join(dir, "bash_env");
  const bash = ["# sgx: written by `sgx shims`; bash reads it through BASH_ENV.", ...unguarded('[ -n "${SGX_USER_BASH_ENV:-}" ] && . "$SGX_USER_BASH_ENV"'), front];
  writeFileSync(bashEnv, `${bash.join("\n")}\n`);
  return { dir, bashEnv };
}

/** Write every wrapper, and the shell startup files that keep them in front; returns the directory. */
export function writeShims(root: string, cli: string[] = [selfCommand().command, ...selfCommand().args], opts: { transparent?: boolean } = {}): string {
  const dir = join(root, SHIM_DIR);
  mkdirSync(dir, { recursive: true });
  for (const verb of SHIM_VERBS) {
    const path = join(dir, verb);
    writeFileSync(path, shimScript(verb, root, cli, opts));
    chmodSync(path, 0o755);
  }
  shellFiles(root);
  return dir;
}

/**
 * The environment a shimmed agent runs with: the wrappers first on PATH, switched on, and the shell
 * startup files that keep them first when the agent's shell rebuilds PATH.
 */
export function shimEnv(root: string, env: Record<string, string | undefined> = process.env): Record<string, string> {
  const dir = join(root, SHIM_DIR);
  const path = (env.PATH ?? "").split(":").filter((d) => d && d !== dir);
  const zdot = join(root, SHELL_DIR);
  return {
    PATH: [dir, ...path].join(":"),
    SGX_AGENT: "1",
    ZDOTDIR: zdot,
    BASH_ENV: join(zdot, "bash_env"),
    // Where the user's own startup files are, for ours to source; kept when already set (nested).
    SGX_USER_ZDOTDIR: env.SGX_USER_ZDOTDIR ?? (env.ZDOTDIR && env.ZDOTDIR !== zdot ? env.ZDOTDIR : env.HOME ?? ""),
    ...(env.BASH_ENV && env.BASH_ENV !== join(zdot, "bash_env") ? { SGX_USER_BASH_ENV: env.BASH_ENV } : {}),
  };
}

/** The launch line for a shell-driven agent, e.g. `sgx init --fx`'s. */
export function shimLaunch(root: string, agent: string): string {
  const zdot = join(root, SHELL_DIR);
  return `SGX_AGENT=1 PATH=${join(root, SHIM_DIR)}:$PATH ZDOTDIR=${zdot} BASH_ENV=${join(zdot, "bash_env")} SGX_USER_ZDOTDIR=\${ZDOTDIR:-$HOME} ${agent}`;
}

/**
 * `env` with the wrappers taken out: for the processes sgx itself runs (tests, checks, commits)
 * while a shimmed worker is in flight, so a test script's own `cat` is never judged as an agent's.
 */
export function unshimmed(env: Record<string, string | undefined> = process.env): Record<string, string | undefined> {
  const { SGX_AGENT: _agent, SGX_USER_ZDOTDIR: userZdot, SGX_USER_BASH_ENV: userBashEnv, ZDOTDIR: zdot, BASH_ENV: bashEnv, ...rest } = env;
  const suffix = `/${SHIM_DIR}`;
  const ours = (v: string | undefined) => !!v && v.includes(`/${SHELL_DIR}`);
  return {
    ...rest,
    PATH: (env.PATH ?? "").split(":").filter((d) => !d.endsWith(suffix) && !d.endsWith(`${suffix}/`)).join(":"),
    ...(ours(zdot) ? (userZdot && userZdot !== env.HOME ? { ZDOTDIR: userZdot } : {}) : zdot ? { ZDOTDIR: zdot } : {}),
    ...(ours(bashEnv) ? (userBashEnv ? { BASH_ENV: userBashEnv } : {}) : bashEnv ? { BASH_ENV: bashEnv } : {}),
  };
}

/** Whether `root` has its wrappers written. */
export const hasShims = (root: string): boolean => existsSync(join(root, SHIM_DIR, "grep"));

/** A shell word, quoted only when it has to be, so the guard reads the line an agent would have typed. */
const word = (s: string): string => (/^[\w./@:=,+%-]+$/.test(s) ? s : sq(s));

/**
 * `sgx shim <verb> [--root r] -- <args…>`: one wrapper's question. Exit 0 lets the real binary run;
 * exit 2 has printed the redirect on stderr. Never reads stdin — it belongs to the real command.
 */
/**
 * The transparent shim's question: when sgx can answer the command (docs/transparent.md), it runs
 * sgx's read-only equivalent here, in the command's place, and says so by exit code (3 found, 4 not).
 */
function answerInPlace(root: string, verb: string, command: string, cli: string[]): number {
  if (guardMode() === "off") return 0;
  const index = openIndex(root);
  if (!index) return 0;
  let decision;
  const count = graphCounter(root);
  try {
    decision = decideShell(command, root, index, cli, process.cwd(), count);
  } catch {
    return 0;
  } finally {
    count.close();
    index.close();
  }
  try {
    appendFileSync(join(root, SHIM_LOG), `${JSON.stringify({ ts: Date.now(), agent: detectAgent().name, verb, command, cwd: process.cwd(), action: decision.action })}\n`);
  } catch {}
  if (decision.action !== "rewrite") return 0;
  // Run with the shims out of PATH: the answer is sgx's, and must not come back through a wrapper.
  const ran = Bun.spawnSync(["sh", "-c", decision.command], { stdin: "ignore", stdout: "inherit", stderr: "inherit", env: unshimmed() as Record<string, string> });
  return ran.exitCode === 0 ? 3 : ran.exitCode === 1 ? 4 : 2;
}

export const shimCommand: Command = {
  summary: "the guard for one shimmed command (used by the wrappers `sgx shims` writes)",
  owner: "P8",
  run(ctx) {
    const sep = ctx.args.indexOf("--");
    const [verb] = ctx.args;
    if (!verb || sep < 0) {
      console.error("usage: sgx shim <verb> -- <args…>");
      return 0; // a broken wrapper must not break the command it wraps
    }
    const argv = ctx.args.slice(sep + 1);
    let piped = false;
    try {
      piped = fstatSync(0).isFIFO();
    } catch {}
    // A filter over a pipe reads the pipe, not the repository: judge it as the tail of a pipeline.
    const command = `${piped && FILTERS.has(verb) ? "true | " : ""}${[verb, ...argv].map(word).join(" ")}`;
    const self = selfCommand();
    if (ctx.args.slice(0, sep).includes("--transparent")) return answerInPlace(ctx.root, verb, command, [self.command, ...self.args]);
    const decision = guard(ctx.root, { kind: "shell", command }, { mode: guardMode(), cli: [self.command, ...self.args].join(" "), cwd: process.cwd() });
    try {
      const line = { ts: Date.now(), agent: detectAgent().name, verb, command, cwd: process.cwd(), action: decision.action };
      appendFileSync(join(ctx.root, SHIM_LOG), `${JSON.stringify(line)}\n`);
    } catch {
      // The log is evidence, not a precondition.
    }
    if (decision.action === "deny") {
      console.error(`sgx guard: ${decision.reason}`);
      return 2;
    }
    if (decision.action === "nudge" && decision.reason) console.error(`sgx guard: ${decision.reason}`);
    return 0;
  },
};

/** `sgx shims [--remove]`: write (or remove) the wrappers, and say how to put them in front. */
export const shimsCommand: Command = {
  summary: "write grep/rg/cat/sed/head/tail/find/ls wrappers into .sgx/bin that ask the guard (active with SGX_AGENT=1; --transparent: sgx answers in place)",
  owner: "P8",
  run(ctx) {
    const dir = join(ctx.root, SHIM_DIR);
    if (ctx.args.includes("--remove")) {
      rmSync(dir, { recursive: true, force: true });
      ctx.out(`removed ${dir}`);
      return 0;
    }
    writeShims(ctx.root, undefined, { transparent: ctx.args.includes("--transparent") });
    ctx.out(
      [
        `wrote ${SHIM_VERBS.length} wrappers to ${dir}: ${SHIM_VERBS.join(" ")}`,
        "They guard only a process started with SGX_AGENT=1 and the directory first on PATH, e.g.:",
        `  ${shimLaunch(ctx.root, "fx")}`,
        "(ZDOTDIR and BASH_ENV keep the wrappers first when the agent's shell sources your startup files.)",
        "The harness does this for its workers. Decisions are logged to .sgx/shims.jsonl.",
      ].join("\n"),
    );
    return 0;
  },
};

/** What the wrappers decided, per agent: the measure for agents with no transcript sgx can read. */
export interface ShimTally {
  agent: string;
  deny: number;
  allow: number;
}

/** Tally `.sgx/shims.jsonl`, optionally since a timestamp (ms). */
export function shimTally(root: string, since?: number): ShimTally[] {
  let raw = "";
  try {
    raw = readFileSync(join(root, SHIM_LOG), "utf8");
  } catch {
    return [];
  }
  const by = new Map<string, ShimTally>();
  for (const line of raw.split("\n")) {
    let e: { ts?: number; agent?: string; action?: string };
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    if (since !== undefined && (e.ts ?? 0) < since) continue;
    const agent = e.agent ?? "unknown";
    const t = by.get(agent) ?? { agent, deny: 0, allow: 0 };
    if (e.action === "deny") t.deny++;
    else t.allow++;
    by.set(agent, t);
  }
  return [...by.values()].sort((a, b) => b.deny + b.allow - (a.deny + a.allow));
}
