/** What a run looks like in a terminal. */
import { fmtInt, fmtTokens, plural } from "../render/tokens.ts";
import { paint, width } from "../render/term.ts";
import type { InboxEntry } from "./owner.ts";
import type { RunResult, RunState, TaskPlan } from "./run.ts";
import { ENV_KEYS, PROFILE_ENV, type resolveAll } from "./target.ts";
import type { ConfigSource } from "./config.ts";
import type { Profile } from "./profiles.ts";
import type { AgentTarget, HarnessConfig } from "./types.ts";
import { stepOf } from "./stages.ts";

/** The schedule, before anything runs: what each task would touch, and what it waits for. */
export function renderPlan(plan: TaskPlan[], config: HarnessConfig): string {
  const ink = paint();
  const lines: string[] = [ink.bold(`${plural(plan.length, "task")}, ${config.parallel} at a time`), ""];
  for (const entry of plan) {
    const where = entry.target ? `${entry.target.qualname} — ${entry.target.path}:${entry.target.line}` : (entry.task.files ?? []).join(", ");
    lines.push(`${ink.bold(entry.id)}  ${entry.task.title}`);
    lines.push(`    ${ink.grey(entry.task.kind)}  ${where || ink.grey("no files named")}`);
    if (entry.blockedBy.length) lines.push(`    ${ink.grey(`after ${entry.blockedBy.join(", ")}`)}`);
    if (entry.footprint.length) lines.push(`    ${ink.grey(`touches ${entry.footprint.slice(0, 4).join(", ")}${entry.footprint.length > 4 ? ` (+${entry.footprint.length - 4})` : ""}`)}`);
    if (entry.reason) lines.push(`    ${ink.yellow(entry.reason)}`);
  }
  lines.push("", ink.grey(`flow: ${config.flow.map((f) => stepOf(f).label).join(" → ")}`));
  lines.push(ink.grey(`checks: ${config.checks.map((c) => c.name).join(", ")}  ·  human: ${config.human}`));
  return lines.join("\n");
}

const MARK: Record<string, string> = { accepted: "✓", failed: "✗", waiting: "?", skipped: "–", running: "…", pending: "·" };

/** What a run did: one line per task, then where the work is. */
export function renderRun(result: RunResult): string {
  const ink = paint();
  const lines: string[] = [];
  for (const entry of result.plan) {
    const run = result.state.runs[entry.id];
    const status = run?.status ?? "pending";
    const mark = MARK[status] ?? "·";
    const paintStatus = status === "accepted" ? ink.green : status === "failed" ? ink.red : status === "waiting" ? ink.yellow : ink.grey;
    lines.push(`${paintStatus(mark)} ${ink.bold(entry.id)}  ${entry.task.title}`);
    const detail = result.results[entry.id];
    if (run?.reason) lines.push(`    ${ink.grey(run.reason)}`);
    if (run?.commit) lines.push(`    ${ink.grey(`${run.commit.slice(0, 12)}  ${detail?.diffstat.trim().split("\n").at(-1)?.trim() ?? ""}`)}`);
    const failed = (run?.checks ?? []).filter((c) => !c.passed && !c.skipped);
    for (const check of failed) lines.push(`    ${ink.red(check.name)} ${ink.grey(check.detail.split("\n")[0] ?? "")}`);
  }
  lines.push("");
  lines.push(
    [
      `${result.accepted}/${result.plan.length} accepted`,
      result.waiting ? `${result.waiting} waiting on a person` : "",
      result.failed ? `${result.failed} failed` : "",
      `${plural(result.requests, "request")}`,
    ]
      .filter(Boolean)
      .join("  ·  "),
  );
  if (result.state.commits.length) lines.push(ink.grey(`${plural(result.state.commits.length, "commit")} on ${result.branch} — nothing was merged for you`));
  if (result.waiting) lines.push(ink.grey(`sgx build inbox ${result.runId}  ·  sgx build answer <id> "<answer>"`));
  // A plugin's report is the last word, because it is about the run rather than any one task.
  for (const report of result.reports) lines.push("", `${ink.bold(report.plugin)}  ${report.text.split("\n").join(`\n  `)}`);
  return lines.join("\n");
}

/** The runs on disk. */
export function renderRuns(runs: RunState[]): string {
  const ink = paint();
  if (runs.length === 0) return "no runs yet";
  return runs
    .map((r) => {
      const done = Object.values(r.runs).filter((t) => t.status === "accepted").length;
      return `${ink.bold(r.runId)}  ${done}/${r.tasks.length} accepted  ${ink.grey(r.branch)}  ${r.done ? ink.green("done") : ink.yellow("open")}\n    ${ink.grey(r.brief.slice(0, 100))}`;
    })
    .join("\n");
}

/** The questions a run raised, and how each was settled. */
export function renderInbox(entries: InboxEntry[]): string {
  const ink = paint();
  if (entries.length === 0) return "nothing has been asked";
  return entries
    .map((e) => {
      const head = e.status === "open" ? ink.yellow("open") : e.status === "assumed" ? ink.grey("assumed") : ink.green("answered");
      return [`${ink.bold(e.id)}  ${head}  ${ink.grey(e.task)}`, `    ${e.question}`, e.answer ? `    ${ink.green("→")} ${e.answer}` : "", e.reason && !e.answer ? `    ${ink.grey(e.reason)}` : ""]
        .filter(Boolean)
        .join("\n");
    })
    .join("\n");
}

/**
 * The resolution table: who serves each role and tier, and which layer decided each field.
 *
 * `default` means nothing asked for it, and jev's own routing will choose — deterministically, by
 * capability. Anything else names the layer: the role, the tier, a task kind, the environment, or
 * this invocation's flags.
 */
export function renderAgents(resolved: ReturnType<typeof resolveAll>, config: HarnessConfig, sources: ConfigSource[] = []): string {
  const ink = paint();
  // ANSI escapes take no columns, so the padding is by visible width rather than by length.
  const pad = (text: string, to: number): string => text + " ".repeat(Math.max(1, to - width(text)));
  const field = (value: string | number | null, source: string): string =>
    value === null || value === "" ? ink.grey("—") : `${value}${source === "default" ? "" : ink.grey(` (${source})`)}`;
  const row = (label: string, t: ReturnType<typeof resolveAll>["roles"][number]["target"]): string =>
    `  ${pad(label, 20)}${pad(field(t.provider, t.sources.provider), 20)}${pad(field(t.model, t.sources.model), 22)}${pad(field(t.effort, t.sources.effort), 18)}${field(t.budgetUsd === null ? null : `$${t.budgetUsd}`, t.sources.budgetUsd)}`;

  // A kind row that resolves exactly as its tier says nothing: only the exceptions are shown.
  const same = (a: (typeof resolved.workers)[number]["target"], b: (typeof resolved.workers)[number]["target"]) =>
    a.provider === b.provider && a.model === b.model && a.effort === b.effort && a.budgetUsd === b.budgetUsd;
  const byTier = new Map(resolved.workers.filter((w) => !w.kind).map((w) => [w.tier, w.target]));
  const workers = resolved.workers.filter((w) => !w.kind || !same(w.target, byTier.get(w.tier) ?? w.target));

  const lines = [
    ink.bold(`  ${pad("", 20)}${pad("provider", 20)}${pad("model", 22)}${pad("effort", 18)}budget`),
    "",
    ink.bold("  workers"),
    ...workers.map((w) => row(`${w.tier}${w.kind ? ` · ${w.kind}` : ""}`, w.target)),
    "",
    ink.bold("  other roles"),
    ...resolved.roles.map((r) => row(r.role, r.target)),
    "",
    ink.grey("  role → tier → kind → env → flags, per field. `default` means jev routes it by capability."),
    ink.grey(`  env: ${Object.values(ENV_KEYS).join(", ")}  ·  human: ${config.human}${config.profile ? `  ·  profile: ${config.profile}` : ""}`),
    ink.grey(`  settings: ${sources.length ? sources.map((s) => `${s.scope} ${s.path}`).join("  →  ") : "none — the defaults"}`),
  ];
  return lines.join("\n");
}

/**
 * `sgx build profiles`: who each cast calls, in one line per role and tier.
 *
 * A profile is only `agents` and `tiers`, so this table *is* the profile — there is nothing hidden
 * behind the name, which is the point of keeping the cast separate from the flow.
 */
export function renderProfiles(profiles: Record<string, Profile>, active: string | null, declared: Set<string> = new Set()): string {
  const ink = paint();
  const say = (target: AgentTarget): string => {
    const parts = [target.provider ?? "—", target.model ?? "", target.effort === null ? "no effort" : (target.effort ?? "")].filter(Boolean);
    return parts.join(" ");
  };
  const lines: string[] = [];
  for (const [name, profile] of Object.entries(profiles)) {
    const tags = [name === active ? ink.green("active") : "", declared.has(name) ? ink.grey("this repository") : ""].filter(Boolean);
    lines.push(`  ${ink.bold(name)}${tags.length ? `  ${tags.join(" · ")}` : ""}  ${ink.grey(profile.description)}`);
    const tiers = Object.entries(profile.tiers ?? {});
    const roles = Object.entries(profile.agents ?? {});
    if (tiers.length) lines.push(`      ${ink.grey("tiers")}  ${tiers.map(([tier, t]) => `${tier}: ${say(t)}`).join("  ·  ")}`);
    if (roles.length) lines.push(`      ${ink.grey("roles")}  ${roles.map(([role, t]) => `${role}: ${say(t)}`).join("  ·  ")}`);
  }
  lines.push("", ink.grey("  a profile is a default: this repository's own agents/tiers, the environment and --provider/--model all beat it."));
  lines.push(ink.grey(`  choose one: --profile <name>, ${PROFILE_ENV}=<name>, or \"profile\" in the settings.`));
  return ["profiles", ...lines].join("\n");
}

/** What a dry run prepared: the brief, and what it cost to pack. */
export function renderBriefs(result: RunResult): string {
  const ink = paint();
  const out: string[] = [];
  for (const [id, task] of Object.entries(result.results)) {
    out.push(ink.bold(`── ${id} ${"─".repeat(Math.max(0, 60 - id.length))}`));
    out.push(task.brief);
    if (task.context) out.push(ink.grey(`context ${fmtTokens(task.context.tokens)}/${fmtTokens(task.context.budget)} tok · ${fmtInt(task.context.references)} referenced`));
    out.push("");
  }
  return out.join("\n");
}
