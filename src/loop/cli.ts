import type { CliContext, Command } from "../cli.ts";
import { blame, DEFAULT_CHECKOUTS } from "./blame.ts";
import { COMMIT_RATES, makeCommitRunner } from "./commits.ts";
import { namedCases, namedFiles, resolveNamed } from "./facts.ts";
import { withFreshGraph, parseFlags } from "../index/cli.ts";
import { withSpinner } from "../render/term.ts";
import { hunt, DEFAULT_ROUNDS, type HuntOptions } from "./hunt.ts";
import { JevUnavailable, loadJev, loadJevSession, routedAsker } from "./jev.ts";
import { calibrationCases, huntStats, labelLast, measureRates, readHunts, recordBlame, recordHunt, tuneVerdict, VERDICT_GRID } from "./record.ts";
import { verdictPolicy } from "./policies/verdict.ts";
import { renderBlame, renderHunt, renderStats, renderTune, type CalibrationRow } from "./render.ts";
import { detectProbeCommand, makeRunner, TEST_TOKEN, type ProbeCommands } from "./runner.ts";

const USAGE = [
  "usage: sgx hunt <symptom> [--seed a,b] [--rounds n] [--probe '<cmd> {file} -t {test}'] [--dry-run]",
  "               [--limit n] [--no-working-set] [--no-deps] [--no-cases] [--no-judge] [--json]",
  "",
  "  <symptom>          what went wrong: a message, a stack trace, a failing expectation",
  "  --seed             extra starting points: handles, path#name, names or files (comma separated)",
  `  --rounds           most probes to run (default ${DEFAULT_ROUNDS})`,
  "  --probe            the command a probe runs; {file} is the test file, {test} one case in it",
  "  --no-cases         probe whole test files only, never a single case",
  "  --since <ref>      bisect history instead: which commit introduced it (--checkouts, --range, --test)",
  "  --dry-run          rank and plan the probes without running any",
  "  --no-working-set   do not seed from what the working tree changed",
  "  --no-deps          do not pull in what the seeds call",
  "  --provider/--model/--effort  route the questions through jev's provider spine (claude, codex, fx)",
  "  --max-tokens n     do not send a request estimated above this; drop to facts only instead",
  "  --no-judge         facts only: no model is asked anything",
  "  --no-record        do not append this hunt to .sgx/hunts.jsonl",
  "",
  "  --answer <text>        answer the question the last hunt asked, and hunt again",
  "  --label <handle|none>  say what the last hunt actually was; 'none' means it was not on the list",
  "  --stats                what the labelled hunts say: accuracy, measured probe rates, calibration",
  "  --tune                 the verdict thresholds those hunts say would have been right",
  "  --schema               the probe action as JSON Schema, with the safety rules it carries",
].join("\n");

/**
 * `sgx hunt --since <ref>`: the commit bisect. The probe is a checkout in a temporary worktree, so
 * it needs to know which test to run — the one the symptom names, or `--probe`'s own command.
 */
async function blameRun(
  ctx: CliContext,
  symptom: string,
  since: string,
  flags: ReturnType<typeof parseFlags>,
  commands: ProbeCommands | null,
  dryRun: boolean,
): Promise<number> {
  const file = flags.values.get("--test") ?? namedFiles(symptom).find((f) => /test|spec/.test(f));
  const resolved = file
    ? await withFreshGraph(ctx, (graph) => resolveNamed(graph, [file])[0] ?? file)
    : undefined;
  if (!resolved && !dryRun) {
    console.error("sgx hunt --since: name the failing test file in the symptom, or pass --test <path>");
    return 2;
  }
  const checkouts = Number(flags.values.get("--checkouts") ?? DEFAULT_CHECKOUTS);
  // The rates this repository has actually measured for commit probes, where it has enough of them.
  const measured = measureRates(readHunts(ctx.root)).rates;
  const result = await withFreshGraph(ctx, (graph) =>
    withSpinner("bisecting history", () =>
      blame(graph, ctx.root, symptom, {
        since,
        checkouts,
        dryRun,
        ...(measured.byKind?.commit ? { rates: { ...COMMIT_RATES, byKind: { commit: measured.byKind.commit } } } : {}),
        ...(flags.values.get("--range") ? { range: Number(flags.values.get("--range")) } : {}),
        ...(flags.bools.has("--no-judge") ? { asker: null } : {}),
        runner:
          commands && resolved && !dryRun
            ? makeCommitRunner(ctx.root, commands, { file: resolved, ...(namedCases(symptom)[0] ? { test: namedCases(symptom)[0]! } : {}) })
            : null,
      }),
    ),
  );
  if (!flags.bools.has("--no-record")) recordBlame(ctx.root, result);
  if (ctx.json) ctx.out(JSON.stringify(result));
  else ctx.out(renderBlame(result));
  return result.decision.target === "accept" ? 0 : 1;
}

/** `sgx hunt --tune`: the thresholds the labelled hunts say the verdict should be using. */
async function tuneReport(ctx: { root: string; json: boolean; out: (text: string) => void }): Promise<number> {
  const records = readHunts(ctx.root).filter((r) => r.truth !== undefined && r.verdict);
  if (records.length === 0) {
    ctx.out("no labelled hunt carries a verdict to replay yet; label a few hunts first");
    return 1;
  }
  const rows = tuneVerdict(await verdictPolicy(), records, VERDICT_GRID);
  const current = rows.find((r) => r.overrides["top-min"] === 0.5 && r.overrides["margin-min"] === 0.35 && r.overrides["consistent-min"] === 0.7) ?? null;
  if (ctx.json) ctx.out(JSON.stringify({ rows: rows.slice(0, 10), current }));
  else ctx.out(renderTune(rows, current, records.length));
  return 0;
}

/** `sgx hunt --stats`: what the recorded, labelled hunts say about the hunt itself. */
async function statsReport(ctx: { root: string; json: boolean; out: (text: string) => void }): Promise<number> {
  const records = readHunts(ctx.root);
  const stats = huntStats(records);
  let calibration: CalibrationRow[] = [];
  if (stats.labelled > 0) {
    const jev = await loadJev();
    calibration = jev.calibrate(calibrationCases(records)) as unknown as CalibrationRow[];
  }
  if (ctx.json) ctx.out(JSON.stringify({ ...stats, calibration }));
  else ctx.out(renderStats(stats, calibration));
  return 0;
}

/**
 * `sgx hunt` locates the code behind a symptom (docs/jev-harness.md §4): the graph proposes the
 * candidates, a Jev policy ranks them in one request, and a deterministic bisect over the tests
 * that cover them narrows the set. It edits nothing.
 */
export const huntCommand: Command = {
  summary: "find the code behind a symptom: rank candidates, then bisect with the tests that cover them",
  owner: "T20",
  async run(ctx) {
    const flags = parseFlags(ctx.args, ["--seed", "--rounds", "--probe", "--limit", "--label", "--provider", "--model", "--effort", "--max-tokens", "--answer", "--since", "--checkouts", "--range", "--test"]);

    if (flags.bools.has("--stats")) return await statsReport(ctx);
    if (flags.bools.has("--tune")) return await tuneReport(ctx);
    if (flags.bools.has("--schema")) {
      // The probe action as an MCP tool listing carries it: an input schema, annotations, and the
      // safety rules under `_meta` (`jev/confirm`, `jev/min_confidence`, `jev/timeout_seconds`).
      // Printed on request rather than shipped in the tool definition, which is paid every turn.
      const jev = await loadJev();
      ctx.out(JSON.stringify(jev.policyActions(await verdictPolicy()), null, 2));
      return 0;
    }
    const label = flags.values.get("--label");
    if (label !== undefined) {
      const truth = label === "none" ? null : label;
      const record = labelLast(ctx.root, truth);
      if (!record) {
        console.error("sgx hunt: no unlabelled hunt to label");
        return 1;
      }
      ctx.out(`labelled: ${record.symptom.slice(0, 60)} → ${truth ?? "none of the candidates"}`);
      return 0;
    }

    // `--answer` resumes the last hunt that asked a question, merging the reply the way jev's own
    // sessions do, so the loop asks instead of dead-ending on a vague report.
    const answer = flags.values.get("--answer");
    let symptom = flags.positional.join(" ").trim();
    if (answer !== undefined) {
      const last = readHunts(ctx.root).at(-1);
      if (!last?.question) {
        console.error("sgx hunt: the last hunt did not ask anything to answer");
        return 2;
      }
      const session = await loadJevSession();
      symptom = String(session.defaultMerge(last.symptom, last.question, answer));
    }
    if (!symptom || flags.bools.has("--help") || flags.bools.has("-h")) {
      ctx.out(USAGE);
      return symptom ? 0 : 2;
    }
    const number = (name: string, fallback: number): number | null => {
      const raw = flags.values.get(name);
      if (raw === undefined) return fallback;
      const n = Number(raw);
      return Number.isInteger(n) && n >= 0 ? n : null;
    };
    const rounds = number("--rounds", DEFAULT_ROUNDS);
    const limit = number("--limit", 0);
    const maxTokens = number("--max-tokens", 0);
    if (rounds === null || limit === null || maxTokens === null) {
      console.error("sgx hunt: --rounds, --limit and --max-tokens take a non-negative whole number");
      return 2;
    }
    // An explicit provider, model or effort routes through jev's provider spine, which can answer
    // from a Claude or Codex CLI; without one, the request goes straight to TypeSafe.
    const target = { provider: flags.values.get("--provider"), model: flags.values.get("--model"), effort: flags.values.get("--effort") };
    const routed = Boolean(target.provider || target.model || target.effort);

    const custom = flags.values.get("--probe");
    // A template of the user's own is used for whole files, and for one case only when it says
    // where the case name goes.
    const commands = custom ? { file: custom, ...(custom.includes(TEST_TOKEN) ? { case: custom } : {}) } : detectProbeCommand(ctx.root);
    const dryRun = flags.bools.has("--dry-run");
    const opts: HuntOptions = {
      rounds,
      dryRun,
      ...(limit ? { limit } : {}),
      ...(flags.values.get("--seed") ? { seeds: flags.values.get("--seed")!.split(",").map((s) => s.trim()).filter(Boolean) } : {}),
      ...(flags.bools.has("--no-working-set") ? { workingSet: false } : {}),
      ...(flags.bools.has("--no-deps") ? { dependencies: false } : {}),
      ...(flags.bools.has("--no-judge") ? { asker: null } : routed ? { asker: routedAsker({ ...(target.provider ? { provider: target.provider } : {}), ...(target.model ? { model: target.model } : {}), ...(target.effort ? { effort: target.effort } : {}) }) } : {}),
      ...(maxTokens ? { maxTokens } : {}),
      // Rates measured from this repository's own labelled hunts, once there are enough of them.
      // Until then `measureRates` hands back the documented guesses.
      rates: measureRates(readHunts(ctx.root)).rates,
      ...(flags.bools.has("--no-cases") ? { cases: false } : {}),
      runner: commands && !dryRun ? makeRunner(ctx.root, commands) : null,
    };

    const since = flags.values.get("--since");
    try {
      if (since !== undefined) return await blameRun(ctx, symptom, since, flags, commands, dryRun);
      const result = await withFreshGraph(ctx, (graph) =>
        withSpinner("hunting", () => hunt(graph, ctx.root, symptom, opts)),
      );
      if (!flags.bools.has("--no-record")) recordHunt(ctx.root, result);
      if (ctx.json) ctx.out(JSON.stringify(result));
      else {
        ctx.out(renderHunt(result));
        if (!commands && !dryRun) ctx.out("\nno test command was detected; pass --probe '<cmd> {file}' to let the hunt run probes");
      }
      // An accepted culprit is the answer, not a failure; anything else says a person is needed.
      return result.decision.target === "accept" ? 0 : 1;
    } catch (err) {
      if (err instanceof JevUnavailable) {
        console.error(err.message);
        return 2;
      }
      throw err;
    }
  },
};
