import type { CliContext, Command } from "../cli.ts";
import { openGraph } from "../db/graph.ts";
import { parseFlags, withFreshGraph } from "../index/cli.ts";
import { setEnrichMode } from "../index/config.ts";
import { acquireEnrichLock, releaseEnrichLock } from "./auto.ts";
import { enrich, estimateCost, hasApiKey, isOffline, resolveJudge } from "./enrich.ts";
import { edgePrecision, enrichEdges, type EdgeSource } from "./edges.ts";
import { JudgeError } from "./jev.ts";
import { renderConcepts, renderWhere, where } from "./query.ts";
import { whereAnswer } from "./answer.ts";
import { routeConcepts } from "./route.ts";
import { coverage, listConcepts } from "./store.ts";
import { buildVocabulary, renderVocabulary } from "./taxonomy.ts";
import { PULSE_FRAMES, withSpinner } from "../render/term.ts";
import { conceptNeighbours, federatedWhere, renderConceptNeighbours, renderFederatedWhere } from "../workspace/concepts.ts";

const n = (x: number) => x.toLocaleString("en-US");

export const enrichCommand: Command = {
  summary: "judge symbols into concepts, and edges for precision (--edges, --precision); --auto leaves it to index and watch",
  owner: "T18",
  async federated(ctx, scope) {
    // Enrichment is per repository by construction: each one judges its own symbols against its own
    // vocabulary. Running them in series keeps the model's concurrency where it was set.
    let failed = 0;
    for (const repo of scope.repos) {
      try {
        const r = await withSpinner(`judging ${repo.slug}`, () => enrich(repo.graph, {}), { frames: PULSE_FRAMES });
        ctx.out(ctx.json ? JSON.stringify({ repo: repo.slug, ...r }) : `${repo.slug.padEnd(20)} ${r.model} · judged ${n(r.judged)} of ${n(r.sent)} · ${r.concepts} concepts in use`);
      } catch (err) {
        failed++;
        console.error(`sgx enrich: ${repo.slug}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return failed > 0 ? 1 : 0;
  },
  async run(ctx: CliContext) {
    const flags = parseFlags(ctx.args, ["--limit", "--concurrency", "--auto"]);
    const number = (name: string): number | undefined | "error" => {
      if (!flags.values.has(name)) return undefined;
      const v = Number(flags.values.get(name));
      if (!Number.isFinite(v) || v < 1) {
        console.error(`sgx enrich: ${name} needs a positive number`);
        return "error";
      }
      return v;
    };
    const limit = number("--limit");
    const concurrency = number("--concurrency");
    if (limit === "error" || concurrency === "error") return 2;

    // `--auto` edits the config and nothing else; `--auto off` turns it back off.
    if (flags.values.has("--auto")) {
      const mode = flags.values.get("--auto") || "on";
      if (mode !== "on" && mode !== "off") {
        console.error("sgx enrich: --auto takes `on` (the default) or `off`");
        return 2;
      }
      setEnrichMode(ctx.root, mode === "on" ? "auto" : "off");
      ctx.out(ctx.json ? JSON.stringify({ enrich: mode === "on" ? "auto" : "off" }) : `auto-enrichment ${mode === "on" ? "on: index and watch will enrich pending symbols in the background" : "off"}`);
      return 0;
    }

    // Internal: the detached child spawned by auto-enrichment. Same pass as below, plus the lock
    // that keeps one enricher per repository, and a header line for `.sgx/enrich.log`. The parent
    // just indexed, so no freshness pass of its own.
    if (flags.bools.has("--auto-run")) {
      if (!acquireEnrichLock(ctx.root)) return 0;
      console.error(`[auto ${new Date().toISOString()}] enriching ${ctx.root}`);
      const graph = openGraph(ctx.root);
      try {
        const r = await enrich(graph, {});
        console.error(`[auto ${new Date().toISOString()}] judged ${n(r.judged)} of ${n(r.sent)} · ${n(r.inputTokens)} input tokens`);
        return r.judged === 0 && r.sent > 0 ? 1 : 0;
      } finally {
        graph.close();
        releaseEnrichLock(ctx.root);
      }
    }

    return withFreshGraph(ctx, async (graph) => {
      if (flags.bools.has("--vocabulary")) {
        const v = buildVocabulary(graph);
        ctx.out(ctx.json ? JSON.stringify({ concepts: [...v.concepts].map(([name, detail]) => ({ name, detail, kind: v.kinds.get(name) })) }) : renderVocabulary(v));
        return 0;
      }
      if (flags.bools.has("--status")) {
        const c = coverage(graph);
        ctx.out(
          ctx.json
            ? JSON.stringify(c)
            : `${n(c.judged)} of ${n(c.eligible)} symbols judged · ${n(c.stale)} stale · ${c.concepts} concepts in use · ${c.model ?? "no model"}${c.judgedTs ? ` · last ${new Date(c.judgedTs).toISOString().slice(0, 16).replace("T", " ")}` : ""}`,
        );
        return 0;
      }
      if (flags.bools.has("--concepts")) {
        const rows = listConcepts(graph, { used: true });
        ctx.out(ctx.json ? JSON.stringify({ concepts: rows }) : renderConcepts(rows));
        return 0;
      }
      if (flags.bools.has("--estimate") || flags.bools.has("--dry-run")) {
        const e = estimateCost(graph, { force: flags.bools.has("--force"), limit, concurrency });
        ctx.out(
          ctx.json
            ? JSON.stringify(e)
            : e.symbols === 0
              ? "nothing to enrich — every eligible symbol is judged at its current body hash"
              : `~${n(e.symbols)} symbols × ${e.concepts} concepts ≈ ${n(e.inputTokens)} input tokens ≈ $${e.usd.toFixed(2)} and ~${Math.ceil(e.seconds)}s (estimates)`,
        );
        return 0;
      }
      if (flags.bools.has("--precision")) {
        const p = edgePrecision(graph);
        ctx.out(
          ctx.json
            ? JSON.stringify(p)
            : `${n(p.ambiguousEdges)} ambiguous edges in ${n(p.ambiguousGroups)} call sites · ${n(p.testEdges)} tests edges · ${n(p.judged)} judged (${n(p.confirmed)} confirmed, ${n(p.rejected)} rejected, ${n(p.droppable)} tests edges dropped)`,
        );
        return 0;
      }
      const judge = resolveJudge(graph, concurrency);
      if (flags.bools.has("--edges")) {
        if (judge.kind === "jev" && (!hasApiKey() || isOffline())) {
          console.error("sgx enrich --edges: needs a TypeSafe API key, or recorded verdicts in .sgx/semantic.json");
          return 1;
        }
        const r = await withSpinner("judging edges", () => enrichEdges(graph, judge as unknown as EdgeSource, { limit }), { frames: PULSE_FRAMES });
        ctx.out(
          ctx.json
            ? JSON.stringify(r)
            : `${r.model} · ${n(r.groups)} ambiguous call sites · ${n(r.testEdges)} unjudged tests edges · ${n(r.verdicts)} verdicts · ${n(r.applied.adjusted)} edges adjusted, ${n(r.applied.dropped)} dropped · ${Math.round(r.ms)} ms`,
        );
        return 0;
      }
      if (judge.kind === "jev" && !hasApiKey()) {
        console.error("sgx enrich: no TypeSafe API key ($SGX_TYPESAFE_API_KEY or $TYPESAFE_API_KEY), and no recorded judgements in .sgx/semantic.json");
        return 1;
      }
      try {
        // The judge runs for as long as the repository is big, so it gets the wider graph pulse.
        // Judgements are stored in batches as they arrive, so the spinner counts what is already on
        // disk: an interrupted pass keeps everything the label last showed.
        const r = await withSpinner(
          "judging symbols",
          (sp) => enrich(graph, { judge, force: flags.bools.has("--force"), limit, onProgress: (p) => sp.label(`judging symbols · ${n(p.judged)} of ${n(p.sent)} stored`) }),
          { frames: PULSE_FRAMES },
        );
        const cost = r.inputTokens > 0 ? ` · ${n(r.inputTokens)} input tokens` : "";
        const failed = r.failed.length > 0 ? `\n${r.failed.length} symbols failed: ${r.failed.slice(0, 3).map((f) => f.handle).join(", ")}${r.failed.length > 3 ? " …" : ""}` : "";
        ctx.out(
          ctx.json
            ? JSON.stringify(r)
            : `${r.model} · judged ${n(r.judged)} of ${n(r.sent)} sent (${n(r.eligible)} eligible) · ${r.vocabulary} concepts, ${r.concepts} in use · ${Math.round(r.ms)} ms${cost}${failed}`,
        );
        return r.judged === 0 && r.sent > 0 ? 1 : 0;
      } catch (err) {
        if (err instanceof JudgeError || err instanceof Error) {
          console.error(`sgx enrich: ${err.message}`);
          return 1;
        }
        throw err;
      }
    });
  },
};

export const whereCommand: Command = {
  summary: "symbols by concept, with the judge's confidence (--route asks the model)",
  owner: "T18",
  run(ctx: CliContext) {
    const flags = parseFlags(ctx.args, ["--limit", "--min"]);
    const query = flags.positional.join(" ");
    if (!query) {
      console.error('sgx where: needs a concept or question, e.g. `sgx where "how do we retry failed calls"`');
      return 2;
    }
    const limit = flags.values.has("--limit") ? Number(flags.values.get("--limit")) : undefined;
    if (limit !== undefined && (!Number.isFinite(limit) || limit < 1)) {
      console.error("sgx where: --limit needs a positive number");
      return 2;
    }
    const min = flags.values.has("--min") ? Number(flags.values.get("--min")) : undefined;
    if (min !== undefined && (!Number.isFinite(min) || min < 0 || min > 1)) {
      console.error("sgx where: --min needs a confidence between 0 and 1");
      return 2;
    }
    const route = flags.bools.has("--route");
    return withFreshGraph(ctx, async (graph) => {
      // `--route` spends one model call to map a question with no concept words onto a concept.
      let concepts;
      if (route) {
        if (!hasApiKey()) {
          console.error("sgx where --route: no TypeSafe API key ($SGX_TYPESAFE_API_KEY or $TYPESAFE_API_KEY)");
          return 1;
        }
        try {
          concepts = await withSpinner("routing the question to concepts", () => routeConcepts(graph, query));
        } catch (err) {
          console.error(`sgx where: routing failed (${err instanceof Error ? err.message : String(err)}); matching words instead`);
        }
      }
      // Same promise as the MCP tool: a question the concept index cannot answer falls through to name search.
      const a = whereAnswer(graph, query, { limit, min, concepts });
      ctx.out(ctx.json ? JSON.stringify({ ...a.result, fallback: a.fallback }) : a.text);
      return a.empty ? 1 : 0;
    });
  },
  federated(ctx, scope) {
    const flags = parseFlags(ctx.args, ["--limit", "--min"]);
    const query = flags.positional.join(" ");
    if (!query) {
      console.error("sgx where: needs a concept or question");
      return 2;
    }
    if (flags.bools.has("--shared")) {
      const rows = conceptNeighbours(scope);
      ctx.out(ctx.json ? JSON.stringify({ workspace: scope.workspace, shared: rows }) : renderConceptNeighbours(rows));
      return 0;
    }
    const limit = flags.values.has("--limit") ? Number(flags.values.get("--limit")) : undefined;
    const r = federatedWhere(scope, query, { limit, min: flags.values.has("--min") ? Number(flags.values.get("--min")) : undefined });
    ctx.out(ctx.json ? JSON.stringify(r) : renderFederatedWhere(r));
    return r.hits.length === 0 ? 1 : 0;
  },
};
