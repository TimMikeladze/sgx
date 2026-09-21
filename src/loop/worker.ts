/**
 * The worker: an agent that edits, in a worktree of its own.
 *
 * It runs through jev's provider spine, so the same request reaches a Claude or Codex CLI by
 * capability rather than by a hard-coded command, the model and effort asked for are sent or
 * rejected (never quietly lowered), and what it cost is reported separately from what it claimed.
 *
 * The worker never decides whether it succeeded. It returns a summary and the files it touched;
 * the loop runs the checks and `sgx-finish` reads both.
 */
import { editEnabled } from "../watch/edit.ts";
import { guardMode } from "../claude/guard.ts";
import { hasShims, shimEnv, writeShims } from "../claude/shims.ts";
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { JSONValue } from "jevlang";
import { selfCommand } from "../claude/init.ts";
import { loadJevProvider } from "./jev.ts";

/** Tiers, as `sgx-route` names them. */
export type Tier = "light" | "standard" | "deep";

export const TIER_EFFORT: Record<Tier, string> = { light: "low", standard: "medium", deep: "high" };

/**
 * Providers that advertise no effort levels at all. jev refuses an exact effort rather than
 * approximating it — fx's adapter throws `fx v0.0.10 does not support exact effort selection` —
 * so a tier reaches them as the tier alone, and the model is the only dial.
 */
export const NO_EFFORT = new Set(["fx"]);

/**
 * fx keys its MCP trust decision by absolute workspace path — `~/.fx/settings.json` holds
 * `workspaces["<path>"].enabledMcpjsonServers` — so a worktree is a workspace fx has never been
 * told to trust, and sgx's server there starts `admission=pending` (docs/fx-harness.md §0). An
 * untrusted worker greps a repository sgx has already indexed, which wastes the whole premise.
 *
 * Approving it is one idempotent command with the worktree as cwd. It is best-effort and silent:
 * a profile-scope install (`sgx init --global`, `~/.fx/mcp.json`) needs no trust at all, and a
 * repository with no `.mcp.json` has nothing to approve.
 */
export async function ensureFxTrust(directory: string, server = "sgx"): Promise<boolean> {
  if (!existsSync(join(directory, ".mcp.json"))) return false;
  try {
    const child = Bun.spawn(["fx", "mcp", "trust", "approve", server], { cwd: directory, stdout: "pipe", stderr: "pipe" });
    await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
    return (await child.exited) === 0;
  } catch {
    return false;
  }
}

/** fx's own settings file, which is where its per-workspace trust decisions live. */
export const FX_SETTINGS = join(homedir(), ".fx", "settings.json");

/**
 * Forget the trust granted to a throwaway worktree.
 *
 * `fx mcp trust reject` does not remove a workspace, it disables the server in it, and
 * `trust reset` forgets every workspace there is — so a loop that approved a temporary directory
 * per run would grow that file without bound. This removes exactly the one entry, for exactly the
 * directory the loop made, and only when nothing else is recorded against it.
 */
export function forgetFxTrust(directory: string, settingsPath = FX_SETTINGS): boolean {
  if (!existsSync(settingsPath)) return false;
  let real = directory;
  try {
    real = realpathSync(directory);
  } catch {
    // Already gone: the recorded key is then whatever was passed in.
  }
  try {
    const settings = JSON.parse(readFileSync(settingsPath, "utf8")) as { workspaces?: Record<string, unknown> };
    const workspaces = settings.workspaces;
    if (!workspaces || typeof workspaces !== "object") return false;
    let removed = false;
    for (const key of [real, directory]) {
      const entry = workspaces[key] as { enabledMcpjsonServers?: unknown } | undefined;
      // Only an entry that says nothing but "sgx is allowed here" — never a decision of the user's.
      if (!entry || Object.keys(entry).join() !== "enabledMcpjsonServers") continue;
      if (!Array.isArray(entry.enabledMcpjsonServers) || entry.enabledMcpjsonServers.join() !== "sgx") continue;
      delete workspaces[key];
      removed = true;
    }
    if (removed) writeFileSync(settingsPath, JSON.stringify(settings));
    return removed;
  } catch {
    return false;
  }
}

export interface WorkRequest {
  /** What to do, in full: the symptom, the target, what failed last time. */
  brief: string;
  /** The worktree the worker may edit. Nothing outside it is writable. */
  directory: string;
  tier: Tier;
  /** Seconds before the worker is killed. */
  timeout?: number;
  provider?: string;
  model?: string;
  /**
   * The exact effort to ask for. Without one the tier's own level is used; a provider that
   * advertises no efforts is sent none at all, because jev refuses an exact value rather than
   * approximating it.
   */
  effort?: string;
  /** Hard cap in USD, where the provider supports one. */
  budgetUsd?: number;
  /**
   * The repository the worktree was cut from. When given, the worker runs behind the PATH shims
   * (docs/guard.md): `.sgx/bin` first on PATH and `SGX_AGENT=1`, the only guard a hookless worker has.
   */
  root?: string;
}

/** Workers in flight behind the shims, and the environment they replaced. */
let shimmed = 0;
let saved: { PATH: string | undefined; SGX_AGENT: string | undefined } | null = null;

/**
 * Run `fn` with the shims in front. jev's providers spawn with the harness's own environment, so the
 * change is process-wide while any worker runs; sgx's own test and check runs strip it (`unshimmed`).
 */
async function behindShims<T>(root: string | undefined, fn: () => Promise<T>): Promise<T> {
  if (!root || guardMode() === "off") return fn();
  if (!hasShims(root)) writeShims(root);
  if (shimmed++ === 0) {
    saved = { PATH: process.env.PATH, SGX_AGENT: process.env.SGX_AGENT };
    Object.assign(process.env, shimEnv(root));
  }
  try {
    return await fn();
  } finally {
    if (--shimmed === 0 && saved) {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      saved = null;
    }
  }
}

export interface WorkResult {
  summary: string;
  changed: string[];
  /**
   * True when the provider reported that the run may have edited files before it failed. jev's
   * workspace rule: never fall back to another provider after edits may have begun.
   */
  mutated?: boolean;
  status: "done" | "blocked" | "needs-input";
  provider: string | null;
  model: string | null;
  /** What the provider reported, unchanged: a number, a subscription call, or nothing. */
  cost: JSONValue | null;
  usage: JSONValue | null;
}

/** What a worker must answer with. Anything else is rejected before the loop sees it. */
export const WORK_SCHEMA = {
  type: "object",
  properties: {
    summary: { type: "string" },
    changed: { type: "array", items: { type: "string" } },
    status: { type: "string", enum: ["done", "blocked", "needs-input"] },
  },
  required: ["summary", "status"],
  additionalProperties: false,
} as const;

/** How a worker's shell reaches sgx: this very process, so the worker needs nothing installed. */
const SGX_CLI = [selfCommand().command, ...selfCommand().args].map((a) => (/^[\w./@:-]+$/.test(a) ? a : `'${a}'`)).join(" ");

const SYSTEM = [
  "You are fixing one defect in a repository, in a worktree of your own.",
  "Make the smallest change that fixes it. Do not reformat, do not refactor around it, do not fix anything you were not asked about.",
  "The tests are run for you afterwards; do not report success you have not seen.",
  "Answer with the structured output: a summary of what you changed and why, the files you changed, and a status.",
  "Use status 'blocked' when you could not make the change, and 'needs-input' when only a person can decide what the behaviour should be.",
  // A worker is launched with no MCP servers and no hooks (jev isolates it), so the routing rule
  // reaches it only as this line — and the CLI is the one form of sgx every provider's shell can run.
  `sgx has indexed this repository: to find or read code, run \`${SGX_CLI} find <name>\`, \`${SGX_CLI} search "<text>"\`, \`${SGX_CLI} where "<question>"\`, \`${SGX_CLI} outline <path>\` or \`${SGX_CLI} show <handle>\` in the shell rather than grep, find, cat or sed.`,
  // Off with SGX_EDIT=0, like the MCP tool.
  editEnabled() ? `To change code, \`${SGX_CLI} edit <handle> --old "<text>" --new "<text>"\` (old unique within that symbol, or \`--body -\` with the whole new symbol on stdin) answers with the diff and a check.` : "",
]
  .filter(Boolean)
  .join(" ");

/**
 * What a failed provider run says about the worktree it was editing. `mutated` rides on jev's
 * timeout and protocol errors: the run may already have written files. jev's workspace rule is to
 * never hand the same directory to another provider after that, and the loop's retry is exactly
 * such a hand-off, so it stops.
 */
export function providerFailure(err: unknown): { mutated: boolean; kind: string; message: string } {
  const e = err as { mutated?: unknown; kind?: unknown; message?: unknown } | null;
  return {
    mutated: e?.mutated === true,
    kind: typeof e?.kind === "string" ? e.kind : "provider-failure",
    message: typeof e?.message === "string" ? e.message : String(err),
  };
}

/** Run one worker. Throws `ProviderError` when no provider can take the request. */
export async function runWorker(req: WorkRequest): Promise<WorkResult> {
  const spine = await loadJevProvider();
  const request = spine.providerRequest("workspace", "workspace", {
    role: "worker",
    kind: "code",
    tier: req.tier,
    modalities: ["text"],
    // Edits and the commands a test needs; the directory is the worktree, not the repository.
    permissions: ["read", "write", "shell"],
    prompt: req.brief,
    schema: WORK_SCHEMA as unknown as JSONValue,
    directory: req.directory,
    target: spine.targetSpec({
      provider: req.provider ?? null,
      model: req.model ?? null,
      effort: req.provider && NO_EFFORT.has(req.provider) ? null : (req.effort ?? TIER_EFFORT[req.tier]),
    }),
    limits: { timeout_seconds: req.timeout ?? 900, ...(req.budgetUsd ? { max_budget_usd: req.budgetUsd } : {}) },
    metadata: { system: SYSTEM },
  });
  const config = spine.loadProviderConfig({ role: "worker" });
  const registry = spine.makeDefaultRegistry(config);
  // Resolved before the run so that an fx worker can be given sgx's tools in the worktree it is
  // about to edit; resolution is cached, so this costs nothing the run was not about to pay.
  const resolved = await spine.resolveProvider(request, config, registry).catch(() => null);
  if (resolved?.target.provider.id === "fx") await ensureFxTrust(req.directory);
  const result = (await behindShims(req.root, () =>
    spine.runProviderRequest(request, config, registry, {
      validate: (output: unknown) => (output && typeof output === "object" && typeof (output as { summary?: unknown }).summary === "string" ? null : "a worker must answer with a summary"),
    }),
  )) as unknown as {
    output: { summary: string; changed?: string[]; status?: string };
    target?: { provider?: { id?: string } };
    model: string | null;
    cost: JSONValue | null;
    usage: JSONValue | null;
    changed?: string[];
  };
  const status = result.output.status === "blocked" || result.output.status === "needs-input" ? result.output.status : "done";
  return {
    summary: result.output.summary,
    changed: result.output.changed ?? result.changed ?? [],
    status,
    provider: result.target?.provider?.id ?? null,
    model: result.model,
    cost: result.cost ?? null,
    usage: result.usage ?? null,
  };
}
