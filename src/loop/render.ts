/** The terminal report for a hunt: what it believes, what it ran, and what it decided. */
import { paint } from "../render/term.ts";
import { DEFAULT_RATES } from "./bisect.ts";
import type { BlameResult } from "./blame.ts";
import type { DoctorReport } from "./doctor.ts";
import type { FixResult } from "./fix.ts";
import type { HuntResult } from "./hunt.ts";
import { MIN_OBSERVATIONS, type HuntStats, type TuneRow } from "./record.ts";
import type { TasksResult } from "./tasks.ts";

const pct = (p: number): string => `${(p * 100).toFixed(0)}%`.padStart(4);

/** A module symbol has no name of its own; its file is what a person would call it. */
const name = (c: { qualname: string; path: string } | undefined, fallback: string): string =>
  c ? c.qualname || (c.path.split("/").at(-1) ?? c.path) : fallback;

export function renderHunt(r: HuntResult): string {
  const ink = paint();
  const byHandle = new Map(r.candidates.map((c) => [c.handle, c]));
  const out: string[] = [];

  out.push(`${ink.bold("hunt")} ${ink.dim("·")} ${r.symptom}`);
  const who = [r.provider, r.model].filter(Boolean).join("/") || "a judge";
  const judged = r.judged ? `judged by ${who} · ${r.requests} request${r.requests === 1 ? "" : "s"}` : ink.yellow("facts only: no judge answered");
  out.push(
    ink.dim(
      `  ${r.candidates.length} candidate${r.candidates.length === 1 ? "" : "s"}${r.dropped ? ` (+${r.dropped} dropped)` : ""} · ` +
        `${r.available.length} probe${r.available.length === 1 ? "" : "s"} available · epoch ${r.epoch} · ${judged}`,
    ),
  );

  if (r.estimate) {
    const warn = r.estimate.warnings.length ? ink.yellow(` · ${r.estimate.warnings[0]}`) : "";
    out.push(ink.dim(`  the prior's request: ~${r.estimate.tokens.toLocaleString()} tokens, ~$${r.estimate.usd.toFixed(4)}${warn}`));
  }

  if (r.top.length > 0) {
    out.push("");
    for (const [i, row] of r.top.slice(0, 8).entries()) {
      const c = byHandle.get(row.handle);
      const label = i === 0 ? ink.bold(pct(row.p)) : ink.dim(pct(row.p));
      const why = [c?.origins.join(" · "), c?.drift.length ? `drift: ${c.drift.join(", ")}` : ""].filter(Boolean).join(" · ");
      out.push(`  ${label}  ${name(c, row.handle).padEnd(28)} ${ink.dim(`${c?.path ?? ""}:${c?.line ?? ""}`)}${why ? ink.dim(`  ${why}`) : ""}`);
    }
  }

  if (r.probes.length > 0) {
    out.push("");
    out.push(ink.dim("  probes"));
    for (const p of r.probes) {
      const mark = p.failed ? ink.red("✗") : ink.green("✓");
      out.push(`   ${mark} ${p.probe.padEnd(38)} ${ink.dim(`${p.failed ? "reproduced" : "passed"} · ${Math.round(p.ms)} ms · covers ${p.covers.length}`)}`);
    }
  } else if (r.planned) {
    out.push("");
    out.push(ink.dim(`  next probe: ${r.planned.probe} (${r.planned.gain.toFixed(2)} bits)`));
  } else if (r.available.length > 0) {
    out.push("");
    out.push(ink.dim("  no probe can discriminate: every one of them covers the whole candidate set"));
  }

  out.push("");
  if (r.decision.action === "clarify" && r.decision.question) {
    out.push(`  ${ink.yellow("question")} ${r.decision.question}`);
    out.push(ink.dim(`  answer it with: sgx hunt --answer "<your answer>"`));
    return out.join("\n");
  }
  const accepted = r.decision.target === "accept";
  const leader = r.top[0];
  const culprit = leader ? byHandle.get(leader.handle) : undefined;
  if (accepted && culprit) {
    out.push(`  ${ink.green("culprit")} ${name(culprit, culprit.handle)} ${ink.dim(`${culprit.path}:${culprit.line}`)} ${ink.dim(`(${culprit.handle})`)}`);
    if (r.decision.reason) out.push(ink.dim(`  ${r.decision.reason}`));
  } else {
    out.push(`  ${ink.yellow(r.decision.target ?? r.decision.action)} ${ink.dim(r.decision.reason ?? "")}`);
    if (leader && culprit) out.push(ink.dim(`  best so far: ${name(culprit, culprit.handle)} ${culprit.path}:${culprit.line} at ${pct(leader.p).trim()}`));
  }
  return out.join("\n");
}

/** The terminal report for a fix loop. */
export function renderFix(r: FixResult): string {
  const ink = paint();
  const out: string[] = [`${ink.bold("loop")} ${ink.dim("·")} ${r.symptom}`];
  const who = r.judged ? `${r.requests} request${r.requests === 1 ? "" : "s"}` : ink.yellow("facts only: no judge answered");
  out.push(ink.dim(`  ${r.target ? `${r.target.qualname}  ${r.target.path}:${r.target.line}` : "nothing located"} · ${r.tier ?? "unrouted"} tier · ${who}`));
  if (r.context) {
    const saved = r.context.references ? ` · ${r.context.references} body reference${r.context.references === 1 ? "" : "s"} the worker already held` : "";
    out.push(ink.dim(`  brief context ~${r.context.tokens}/${r.context.budget} tok${saved}`));
  }

  if (r.route.action !== "assign") {
    out.push("");
    out.push(`  ${ink.yellow(r.route.target ?? r.route.action)} ${ink.dim(r.route.reason ?? "")}`);
    if (r.route.question) out.push(ink.dim(`  ${r.route.question}`));
    return out.join("\n");
  }

  for (const a of r.attempts) {
    out.push("");
    const mark = a.finish.target === "accept" ? ink.green("✓") : a.finish.target === "retry" ? ink.yellow("↻") : ink.red("✗");
    out.push(`  ${mark} attempt ${a.n} ${ink.dim(`· ${a.tier} · ${[a.provider, a.model].filter(Boolean).join("/") || "worker"} · ${a.changed.length} file${a.changed.length === 1 ? "" : "s"}`)}`);
    out.push(`    ${a.summary.split("\n")[0]?.slice(0, 100) ?? ""}`);
    if (r.suspects.length && a.n === r.attempts.length) {
      out.push(ink.dim(`    the failure now points at ${r.suspects.slice(0, 3).map((x) => `${x.qualname || x.handle} ${(x.p * 100).toFixed(0)}%`).join(", ")}`));
    }
    out.push(ink.dim(`    ${a.passed ? "tests pass" : "tests fail"}${a.newDrift ? `, ${a.newDrift} new drift finding${a.newDrift === 1 ? "" : "s"}` : ""} — ${a.finish.target}${a.finish.reason ? `: ${a.finish.reason}` : ""}`));
  }

  out.push("");
  if (r.decision.target === "accept" && r.branch) {
    out.push(`  ${ink.green("fixed")} on ${ink.bold(r.branch)}`);
    if (r.diffstat) out.push(ink.dim(r.diffstat.split("\n").map((l) => `  ${l}`).join("\n")));
    out.push(ink.dim(`  land it with: git merge ${r.branch}`));
  } else if (r.mutated) {
    // jev's workspace rule, said out loud: nothing else was run against that worktree.
    out.push(`  ${ink.red("stopped")} ${ink.dim(r.decision.reason ?? "the worker may have edited before it failed")}`);
    if (r.branch) out.push(ink.dim(`  the partial work is on ${r.branch} — look at it with: git diff HEAD...${r.branch}`));
  } else {
    out.push(`  ${ink.yellow(r.decision.target ?? r.decision.action)} ${ink.dim(r.decision.reason ?? "")}`);
    if (r.decision.target === "dry-run") {
      out.push("");
      out.push(ink.dim(r.brief.split("\n").slice(0, 40).map((l) => `  ${l}`).join("\n")));
    }
  }
  return out.join("\n");
}

/** The terminal report for `sgx loop doctor`: who can work, and what the work has cost. */
export function renderDoctor(r: DoctorReport): string {
  const ink = paint();
  const out: string[] = [`${ink.bold("loop doctor")} ${ink.dim("·")} ${r.providers.length} provider${r.providers.length === 1 ? "" : "s"} discovered`];
  if (r.providers.length === 0) out.push(ink.dim("  none — is jevlang installed?"));
  for (const p of r.providers) {
    const ready = p.status === "ready";
    const mark = ready ? ink.green("✓") : ink.yellow("·");
    const chosen = r.chosen?.provider === p.id ? ink.bold("  ← the next worker") : "";
    const bits = [p.version ? `v${p.version}` : null, `billing ${p.billing}`, p.efforts.length ? `effort ${p.efforts.join("/")}` : "no effort levels", `≤${p.maxParallel} at once`, p.worker ? null : "cannot take a worker"]
      .filter(Boolean)
      .join(" · ");
    out.push(`  ${mark} ${p.id.padEnd(8)} ${(ready ? p.status : ink.yellow(p.status)).padEnd(12)} ${ink.dim(bits)}${chosen}`);
    if (!ready && p.detail) out.push(ink.dim(`      ${p.detail}`));
  }
  if (!r.chosen) {
    out.push("");
    out.push(`  ${ink.yellow("no provider can take a worker")}${r.error ? ink.dim(` — ${r.error.split("\n")[0]}`) : ""}`);
    for (const rej of r.rejections.slice(0, 6)) out.push(ink.dim(`    ${rej.provider}: ${rej.kind}${rej.detail ? ` — ${rej.detail}` : ""}`));
  } else if (r.chosen.model || r.chosen.effort) {
    out.push(ink.dim(`  a worker would run on ${[r.chosen.provider, r.chosen.model].filter(Boolean).join("/")}${r.chosen.effort ? ` at ${r.chosen.effort} effort` : ""}`));
  }

  const s = r.spend;
  out.push("");
  out.push(ink.dim(`  ${s.runs} worker run${s.runs === 1 ? "" : "s"} recorded · ${s.accepted} accepted`));
  if (s.runs > 0) {
    // Three buckets, never added together: a subscription call has no price, and fx reports none.
    out.push(
      `    ${ink.bold(`$${s.reported.usd.toFixed(4)}`)} over ${s.reported.runs} run${s.reported.runs === 1 ? "" : "s"} that reported a price` +
        ink.dim(` · ${s.subscription} on a subscription · ${s.unreported} unreported`),
    );
    for (const p of s.byProvider) {
      out.push(ink.dim(`    ${p.provider.padEnd(8)} ${p.runs} run${p.runs === 1 ? "" : "s"}, ${p.accepted} accepted · ${p.usd === null ? "no price reported" : `$${p.usd.toFixed(4)}`} (${p.modes.join(", ")})`));
    }
  }
  return out.join("\n");
}

/** The terminal report for `sgx loop tasks`: the schedule, then what each task did. */
export function renderTasks(r: TasksResult): string {
  const ink = paint();
  const parallel = r.groups.length > 1 ? `${Math.min(r.maxParallel, r.groups.length)} at once` : "one at a time";
  const out: string[] = [
    `${ink.bold("loop tasks")} ${ink.dim("·")} ${r.plan.length} task${r.plan.length === 1 ? "" : "s"} in ${r.groups.length} group${r.groups.length === 1 ? "" : "s"} ${ink.dim(`· ${parallel} · ${r.requests} request${r.requests === 1 ? "" : "s"}`)}`,
  ];
  for (const p of r.plan) {
    const result = r.results[p.index];
    const mark = !p.target ? ink.yellow("·") : result?.decision.target === "accept" ? ink.green("✓") : result ? ink.red("✗") : ink.dim("…");
    const where = p.target ? `${p.target.qualname} ${ink.dim(`${p.target.path}:${p.target.line}`)}` : ink.yellow(p.reason ?? "not located");
    out.push("");
    out.push(`  ${mark} ${p.task.symptom.slice(0, 72)}`);
    out.push(`      ${where}`);
    if (p.target) {
      const with_ = p.overlaps.length ? `overlaps ${p.overlaps.map((i) => `#${i + 1}`).join(", ")}` : "no overlap";
      out.push(ink.dim(`      group ${p.group + 1} · ${p.footprint.length} file${p.footprint.length === 1 ? "" : "s"} in its footprint · ${with_}`));
    }
    if (result) {
      out.push(
        ink.dim(
          `      ${result.decision.target ?? result.decision.action}${result.branch ? ` on ${result.branch}` : ""}` +
            `${result.attempts.length ? ` · ${result.attempts.length} attempt${result.attempts.length === 1 ? "" : "s"}` : ""}` +
            `${result.decision.reason ? ` — ${result.decision.reason.slice(0, 80)}` : ""}`,
        ),
      );
    }
  }
  out.push("");
  if (r.branches.length === 0) out.push(`  ${ink.yellow("nothing was committed")}`);
  else out.push(`  ${ink.green(`${r.accepted} accepted`)} ${ink.dim(`· land them with: ${r.branches.map((b) => `git merge ${b}`).join(" && ")}`)}`);
  return out.join("\n");
}

/** The terminal report for a commit bisect. */
export function renderBlame(r: BlameResult): string {
  const ink = paint();
  const bySha = new Map(r.commits.map((c) => [c.sha, c]));
  const out: string[] = [];
  out.push(`${ink.bold("blame")} ${ink.dim("·")} ${r.symptom}`);
  const judged = r.judged ? `judged by ${r.model ?? "a judge"} · ${r.requests} request${r.requests === 1 ? "" : "s"}` : ink.yellow("facts only: no judge answered");
  out.push(
    ink.dim(
      `  ${r.commits.length} commit${r.commits.length === 1 ? "" : "s"} since ${r.since}` +
        `${r.paths.length ? ` touching ${r.paths.length} candidate file${r.paths.length === 1 ? "" : "s"}` : ""} · ${judged}`,
    ),
  );

  if (r.top.length > 0) {
    out.push("");
    for (const [i, row] of r.top.slice(0, 6).entries()) {
      const c = bySha.get(row.handle);
      const label = i === 0 ? ink.bold(pct(row.p)) : ink.dim(pct(row.p));
      out.push(`  ${label}  ${(c?.short ?? row.handle).padEnd(10)} ${(c?.subject ?? "").slice(0, 52).padEnd(52)} ${ink.dim(c?.author ?? "")}`);
    }
  }

  if (r.probes.length > 0) {
    out.push("");
    out.push(ink.dim("  checkouts"));
    for (const p of r.probes) {
      const mark = p.usable === false ? ink.dim("·") : p.failed ? ink.red("✗") : ink.green("✓");
      const what = p.usable === false ? `skipped — ${p.detail}` : `${p.failed ? "reproduced" : "clean"} · ${(p.ms / 1000).toFixed(1)} s`;
      out.push(`   ${mark} ${p.probe.padEnd(20)} ${ink.dim(what)}`);
    }
  }

  out.push("");
  const leader = r.top[0];
  const c = leader ? bySha.get(leader.handle) : undefined;
  if (r.decision.target === "accept" && c) {
    out.push(`  ${ink.green("introduced by")} ${c.short} ${c.subject}`);
    out.push(ink.dim(`  ${c.author} · ${new Date(c.ts).toISOString().slice(0, 10)} · ${c.files.join(", ") || "no candidate file"}`));
  } else {
    out.push(`  ${ink.yellow(r.decision.target ?? r.decision.action)} ${ink.dim(r.decision.reason ?? "")}`);
    if (c && leader) out.push(ink.dim(`  best so far: ${c.short} ${c.subject} at ${pct(leader.p).trim()}`));
  }
  if (r.atRangeEdge && r.probes.some((p) => p.failed)) {
    out.push(ink.yellow(`  the oldest commit in the range leads: the cause may predate ${r.since} — widen it`));
  }
  return out.join("\n");
}

/**
 * The machine-readable half of a hunt, for `structuredContent` on the MCP tool: what an agent acts
 * on, without the report's formatting.
 */
export function huntSummary(r: HuntResult): Record<string, unknown> {
  const byHandle = new Map(r.candidates.map((c) => [c.handle, c]));
  return {
    decision: r.decision,
    culprit:
      r.decision.target === "accept" && r.top[0]
        ? { handle: r.top[0].handle, name: byHandle.get(r.top[0].handle)?.qualname ?? null, path: byHandle.get(r.top[0].handle)?.path ?? null, line: byHandle.get(r.top[0].handle)?.line ?? null, p: r.top[0].p }
        : null,
    ranked: r.top.slice(0, 8).map((t) => ({
      handle: t.handle,
      p: t.p,
      name: byHandle.get(t.handle)?.qualname ?? null,
      path: byHandle.get(t.handle)?.path ?? null,
      line: byHandle.get(t.handle)?.line ?? null,
    })),
    probes: r.probes.map((p) => ({ probe: p.probe, failed: p.failed, source: p.source })),
    margin: r.margin,
    judged: r.judged,
    requests: r.requests,
    epoch: r.epoch,
  };
}

/** The grid search over verdict thresholds, best first. */
export function renderTune(rows: readonly TuneRow[], current: TuneRow | null, cases: number): string {
  const ink = paint();
  const out: string[] = [`${ink.bold("verdict thresholds")} ${ink.dim("·")} replayed over ${cases} labelled hunt${cases === 1 ? "" : "s"}`];
  const line = (r: TuneRow, mark: string) =>
    `  ${mark} top ${r.overrides["top-min"]?.toFixed(2)}  margin ${r.overrides["margin-min"]?.toFixed(2)}  consistent ${r.overrides["consistent-min"]?.toFixed(2)}  ${`${Math.round(100 * r.accuracy)}%`.padStart(4)} right${r.wrong ? ink.red(`, ${r.wrong} named wrong`) : ""}`;
  out.push("");
  if (current) out.push(line(current, ink.dim("now ")));
  for (const row of rows.slice(0, 5)) out.push(line(row, ink.green("best")));
  out.push("");
  out.push(ink.dim(`  ${cases} hunts is not a calibration set; treat this as a direction, not a setting.`));
  return out.join("\n");
}

/** One `Calibration` row as `jevlang` returns it; only the fields this report prints. */
export interface CalibrationRow {
  question?: string;
  n?: number;
  hits?: number;
  enough_labels?: boolean;
  ece?: number | null;
  brier?: number | null;
}

/** What the recorded hunts say about the hunt itself: accuracy, measured rates, calibration. */
export function renderStats(s: HuntStats, calibration: readonly CalibrationRow[] = []): string {
  const ink = paint();
  const out: string[] = [];
  const pc = (n: number, of: number) => (of ? `${Math.round((100 * n) / of)}%` : "—");

  out.push(`${ink.bold("hunt stats")} ${ink.dim("·")} ${s.labelled} labelled, ${s.unlabelled} waiting for a label`);
  if (s.labelled === 0) {
    out.push(ink.dim("  label a hunt with `sgx hunt --label <handle>`, or `--label none` when the culprit was not on the list"));
    return out.join("\n");
  }

  out.push("");
  out.push(`  ${ink.bold(pc(s.top1, s.withCulprit).padStart(4))}  the culprit led the final belief ${ink.dim(`(of ${s.withCulprit} hunts whose culprit was on the list)`)}`);
  out.push(`  ${pc(s.top3, s.withCulprit).padStart(4)}  it was in the top three of the prior`);
  out.push(`  ${ink.green(String(s.namedRight).padStart(4))}  named and right`);
  out.push(`  ${ink.red(String(s.namedWrong).padStart(4))}  named and wrong`);
  out.push(`  ${String(s.escalated).padStart(4)}  escalated ${ink.dim(`(${s.escalatedRightly} where the culprit really was not on the list)`)}`);
  out.push(ink.dim(`  ${s.requests.perHunt.toFixed(1)} requests per hunt, ${s.requests.total} in all`));

  const m = s.measured;
  out.push("");
  out.push(ink.dim("  probe rates"));
  const source = m.enough ? "measured" : `guessed — ${MIN_OBSERVATIONS} of each kind needed`;
  out.push(`   miss  ${m.rates.miss.toFixed(2)}  ${ink.dim(`${m.covered} probe${m.covered === 1 ? "" : "s"} covered the culprit`)}`);
  out.push(`   flake ${m.rates.flake.toFixed(2)}  ${ink.dim(`${m.uncovered} did not`)}`);
  out.push(ink.dim(`   ${source}${m.enough ? "" : `; the hunt is using miss ${DEFAULT_RATES.miss}, flake ${DEFAULT_RATES.flake}`}`));
  for (const [kind, k] of Object.entries(m.byKind)) {
    out.push(ink.dim(`   ${kind}: miss ${k.miss.toFixed(2)}, flake ${k.flake.toFixed(2)} over ${k.covered}/${k.uncovered}${k.enough ? " (used)" : ""}`));
  }

  const rows = calibration.filter((c) => typeof c.n === "number" && c.n > 0);
  if (rows.length > 0) {
    out.push("");
    out.push(ink.dim("  calibration of the prior"));
    for (const row of rows) {
      const ece = typeof row.ece === "number" ? row.ece.toFixed(3) : "—";
      const brier = typeof row.brier === "number" ? row.brier.toFixed(3) : "—";
      const enough = row.enough_labels ? "" : ink.dim(" (too few labels to trust)");
      out.push(`   ${row.question ?? "suspect"}  n=${row.n}  ECE ${ece}  Brier ${brier}${enough}`);
    }
  }
  return out.join("\n");
}
