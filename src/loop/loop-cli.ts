import type { Command } from "../cli.ts";
import { withFreshGraph, parseFlags } from "../index/cli.ts";
import { withSpinner } from "../render/term.ts";
import { DEFAULT_ATTEMPTS, fix, type FixOptions } from "./fix.ts";
import { JevUnavailable } from "./jev.ts";
import { labelLast, recordHunt } from "./record.ts";
import { renderFix } from "./render.ts";

const USAGE = [
  "usage: sgx loop <symptom> [--target <handle>] [--attempts n] [--dry-run]",
  "                [--provider p] [--model m] [--budget usd] [--no-judge] [--json]",
  "",
  "  <symptom>      what went wrong, the way you would say it to a person",
  "  --target       skip the hunt and fix this symbol (handle, path#name or name)",
  `  --attempts     most worker attempts before giving up (default ${DEFAULT_ATTEMPTS})`,
  "  --dry-run      locate and route, print the brief, call no worker",
  "  --provider     which agent does the work: claude, codex, fx (jev's provider spine)",
  "  --budget       hard USD cap per worker run, where the provider supports one",
  "  --no-judge     facts only: no model is asked anything, which routes everything to review",
  "  --no-record    do not label the hunt that located it with the outcome",
  "",
  "The work happens in a git worktree on a branch of its own. Nothing is merged for you.",
].join("\n");

/**
 * `sgx loop` takes a symptom to a verified fix on its own branch (docs/jev-harness.md §6):
 * `sgx hunt` locates it, `sgx-route` picks a tier from the graph's numbers, a worker edits in an
 * isolated worktree, the loop runs the covering tests itself, and `sgx-finish` decides.
 */
export const loopCommand: Command = {
  summary: "symptom to verified fix: locate, route, work in a worktree, verify, decide",
  owner: "T21",
  async run(ctx) {
    const flags = parseFlags(ctx.args, ["--target", "--attempts", "--provider", "--model", "--budget"]);
    const symptom = flags.positional.join(" ").trim();
    if ((!symptom && !flags.values.get("--target")) || flags.bools.has("--help")) {
      ctx.out(USAGE);
      return symptom ? 0 : 2;
    }
    const attempts = Number(flags.values.get("--attempts") ?? DEFAULT_ATTEMPTS);
    if (!Number.isInteger(attempts) || attempts < 1) {
      console.error("sgx loop: --attempts takes a whole number of at least 1");
      return 2;
    }
    const budget = flags.values.get("--budget") ? Number(flags.values.get("--budget")) : undefined;
    const opts: FixOptions = {
      attempts,
      ...(flags.values.get("--target") ? { target: flags.values.get("--target")! } : {}),
      ...(flags.bools.has("--dry-run") ? { dryRun: true } : {}),
      ...(flags.bools.has("--no-judge") ? { asker: null } : {}),
      ...(flags.values.get("--provider") ? { provider: flags.values.get("--provider")! } : {}),
      ...(flags.values.get("--model") ? { model: flags.values.get("--model")! } : {}),
      ...(budget !== undefined && Number.isFinite(budget) ? { budgetUsd: budget } : {}),
    };

    try {
      const result = await withFreshGraph(ctx, (graph) =>
        withSpinner("fixing", () => fix(graph, ctx.root, symptom, opts)),
      );
      // An accepted fix is ground truth for the hunt that located it: the symbol whose change made
      // the failing tests pass is the symbol that was wrong. Labelling it here is free evidence,
      // and it is what `sgx hunt --stats` and `--tune` read later.
      if (result.hunt && !flags.bools.has("--no-record")) {
        recordHunt(ctx.root, result.hunt);
        labelLast(ctx.root, result.decision.target === "accept" ? (result.target?.handle ?? null) : null);
      }
      if (ctx.json) ctx.out(JSON.stringify(result));
      else ctx.out(renderFix(result));
      return result.decision.target === "accept" ? 0 : 1;
    } catch (err) {
      if (err instanceof JevUnavailable) {
        console.error(err.message);
        return 2;
      }
      // A provider that is missing or logged out is a setup problem, not a crash.
      const message = err instanceof Error ? err.message : String(err);
      if (/provider|Claude|Codex|executable|authenticated/i.test(message)) {
        console.error(`sgx loop: ${message}`);
        return 2;
      }
      throw err;
    }
  },
};
