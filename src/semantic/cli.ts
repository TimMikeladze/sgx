import type { CliContext, Command } from "../cli.ts";
import { parseFlags, withFreshGraph } from "../index/cli.ts";
import { enrich, hasApiKey, resolveJudge } from "./enrich.ts";
import { JudgeError } from "./jev.ts";
import { renderConcepts, renderWhere, where } from "./query.ts";
import { routeConcepts } from "./route.ts";
import { coverage, listConcepts } from "./store.ts";
import { buildVocabulary, renderVocabulary } from "./taxonomy.ts";

const n = (x: number) => x.toLocaleString("en-US");

export const enrichCommand: Command = {
  summary: "judge symbols into concepts (the only command that calls a model)",
  owner: "T18",
  run(ctx: CliContext) {
    const flags = parseFlags(ctx.args, ["--limit", "--concurrency"]);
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
      const judge = resolveJudge(graph, concurrency);
      if (judge.kind === "jev" && !hasApiKey()) {
        console.error("sgx enrich: no TypeSafe API key ($SGX_TYPESAFE_API_KEY or $TYPESAFE_API_KEY), and no recorded judgements in .sgx/semantic.json");
        return 1;
      }
      try {
        const r = await enrich(graph, { judge, force: flags.bools.has("--force"), limit });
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
          concepts = await routeConcepts(graph, query);
        } catch (err) {
          console.error(`sgx where: routing failed (${err instanceof Error ? err.message : String(err)}); matching words instead`);
        }
      }
      const r = where(graph, query, { limit, min, concepts });
      ctx.out(ctx.json ? JSON.stringify(r) : renderWhere(r));
      return r.hits.length === 0 ? 1 : 0;
    });
  },
};
