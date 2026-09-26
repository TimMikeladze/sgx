import type { Command } from "../cli.ts";
import { withSpinner } from "../render/term.ts";
import { openGraph } from "../db/graph.ts";
import { parseFlags } from "../index/cli.ts";
import { parseWindow } from "../telemetry/usage.ts";
import { applyGuidance } from "./guidance.ts";
import { improve, renderImprove } from "./improve.ts";

/**
 * `sgx improve` reads the telemetry and the agent's own transcripts and says what to change
 * (docs/improve.md). It never indexes, and `--apply` writes exactly one file: `.sgx/instructions.md`.
 */
const KNOWN = ["--since", "--no-transcripts", "--apply"];

export const improveCommand: Command = {
  summary: "what to change: where agents worked around sgx, and the guidance that fixes it",
  owner: "T14",
  async run(ctx) {
    const flags = parseFlags(ctx.args, ["--since"]);
    // A misspelt flag would otherwise widen the window or scan transcripts the caller opted out of.
    const unknown = [...flags.bools].find((f) => !KNOWN.includes(f));
    if (unknown || flags.positional.length) {
      const near = unknown && KNOWN.find((k) => k.startsWith(unknown.slice(0, 5)));
      console.error(`sgx improve: unknown ${unknown ? `flag ${unknown}` : `argument '${flags.positional[0]}'`}${near ? ` — did you mean ${near}?` : ""} (takes --since, --no-transcripts, --apply)`);
      return 2;
    }
    const sinceText = flags.values.get("--since");
    let since: number | undefined;
    if (sinceText !== undefined) {
      const span = parseWindow(sinceText);
      if (span === null) {
        console.error("sgx improve: --since takes 90s, 30m, 24h, 7d or 2w");
        return 2;
      }
      since = Date.now() - span;
    }
    const graph = openGraph(ctx.root);
    try {
      const report = await withSpinner("reading transcripts and telemetry", () =>
        improve(graph, ctx.root, {
          ...(since === undefined ? {} : { since }),
          ...(flags.bools.has("--no-transcripts") ? { noTranscripts: true } : {}),
        }),
      );
      const applied = flags.bools.has("--apply") ? await applyGuidance(ctx.root, report) : null;
      if (ctx.json) {
        ctx.out(JSON.stringify({ ...report, applied }));
      } else {
        ctx.out(renderImprove(report));
        if (flags.bools.has("--apply")) {
          ctx.out(applied ? `\nwrote ${applied} — the next agent session reads it` : "\nnothing worth telling an agent; .sgx/instructions.md not written");
        }
      }
      // Findings are findings, not failures: exit 1 says there is something to act on.
      return report.findings.length > 0 ? 1 : 0;
    } finally {
      graph.close();
    }
  },
};
