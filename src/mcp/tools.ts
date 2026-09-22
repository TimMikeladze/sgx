import { z } from "zod";
import { LOOKUP_TOOLS } from "./lookup-tools.ts";
import { check, renderCheck } from "../analysis/check.ts";
import { documentCovers, documentsCovering, listDocuments, renderDocuments, renderDocumentsOf, renderStale, staleDocuments } from "../analysis/documents.ts";
import { DEFAULT_DEPTH, diffTargets, impact, renderImpact, resolveTargets } from "../analysis/impact.ts";
import { DEFAULT_BUDGET, packContext } from "../context/pack.ts";
import { fileOwners, gitOverview, listCommits, renderLog, renderOwners, renderStatus } from "../git/query.ts";
import { renderPullList, renderReview, reviewPull } from "../github/review.ts";
import { listPulls } from "../github/store.ts";
import { ensureSynced } from "../github/sync.ts";
import { findSymbols } from "../index/search.ts";
import { answerWhere } from "../semantic/answer.ts";
import { renderVerify, verifyEdit } from "../analysis/verify.ts";
import { DEFAULT_WHERE_LIMIT } from "../semantic/query.ts";
import { DEFAULT_ROUNDS, hunt } from "../loop/hunt.ts";
import { huntSummary, renderHunt } from "../loop/render.ts";
import { recordHunt } from "../loop/record.ts";
import { detectProbeCommand, makeRunner } from "../loop/runner.ts";
import { renderFlavors } from "../flavors/render.ts";
import { listFlavors } from "../flavors/store.ts";
import { renderFind } from "../render/find.ts";
import { nearestPaths, outlineAll } from "../render/outline.ts";
import { renderIndexStatus } from "../index/status.ts";
import { addNote, renderNote } from "../watch/notes.ts";
import { parseRange, showSymbols } from "../watch/show.ts";
import { editSymbol } from "../watch/edit.ts";
import { outlineReach, searchReach, showReach } from "../workspace/reach.ts";
import { renderSearch, SEARCH_LIMIT, searchText } from "../index/grep.ts";
import { freshRecall } from "../recall/ingest.ts";
import { type RecallKind, headOf, liveSession, recall, renderRecall } from "../recall/query.ts";
import type { McpSession } from "./session.ts";

/** What a tool handler returns: the response text (the epoch footer is added for it) and whether it failed. */
export interface ToolOutput {
  text: string;
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
}

export interface ToolDef<S extends z.ZodRawShape = z.ZodRawShape> {
  name: string;
  /** Short on purpose: tool schemas are paid on every turn. */
  description: string;
  shape: S;
  run(session: McpSession, args: z.infer<z.ZodObject<S>>): Promise<ToolOutput> | ToolOutput;
}

function tool<S extends z.ZodRawShape>(def: ToolDef<S>): ToolDef {
  return def as unknown as ToolDef;
}

const fail = (text: string): ToolOutput => ({ text, isError: true });

/** Thin adapters over the library functions the CLI also calls. */
export const TOOLS: ToolDef[] = [
  ...LOOKUP_TOOLS,
  tool({
    name: "find",
    description: "Search symbols by name. One line per hit: handle, kind, signature, location.",
    shape: { query: z.string(), limit: z.number().int().min(1).max(200).default(20) },
    async run(session, { query, limit }) {
      const { graph } = await session.ready();
      return { text: renderFind(findSymbols(graph, query, { limit })) };
    },
  }),
  tool({
    name: "search",
    description: "Text search (literal or /regex/) over code and docs, hits grouped by enclosing symbol — instead of grep.",
    shape: { query: z.string(), paths: z.array(z.string()).default([]), limit: z.number().int().min(1).max(200).default(SEARCH_LIMIT) },
    async run(session, { query, paths, limit }) {
      const { graph } = await session.ready();
      // A path in a registered sibling repository is searched in that repository's graph.
      const r = searchReach(graph, query, { paths, limit });
      return r.error ? fail(r.text) : { text: r.text };
    },
  }),
  tool({
    name: "flavors",
    description: "Detected frameworks and ecosystems by package, with optional supporting evidence.",
    shape: { evidence: z.boolean().default(false) },
    async run(session, { evidence }) {
      const { graph } = await session.ready();
      return { text: renderFlavors(listFlavors(graph, { evidence }), evidence) };
    },
  }),
  tool({
    name: "outline",
    description: "Skeleton of one or more files or directories: signatures with handles, bodies elided. Pass every path you care about in one call.",
    shape: { path: z.string().optional(), paths: z.array(z.string()).optional() },
    async run(session, { path, paths }) {
      const { graph } = await session.ready();
      const targets = [...(paths ?? []), ...(path === undefined ? [] : [path])];
      if (targets.length === 0) return fail("outline needs a path (or paths)");
      const { text, missing } = outlineReach(graph, targets);
      // A path that matched nothing is answered with the near misses: a bare failure sends the agent to `ls`.
      const notes = missing.map((m) => {
        const near = nearestPaths(graph, m);
        return near.length === 0 ? `nothing indexed at '${m}'` : `nothing indexed at '${m}' — did you mean ${near.map((n) => `\`${n}\``).join(", ")}?`;
      });
      if (text === "") return fail(notes.join("\n"));
      return { text: [text, ...notes].join("\n\n") };
    },
  }),
  tool({
    name: "show",
    description: "Source by handle: function, class or Markdown section. Over 120 lines comes back trimmed: range=\"40-80\", around=\"text\" or full=true. Repeats come back as references.",
    shape: { handles: z.array(z.string()).min(1), fresh: z.boolean().default(false), full: z.boolean().default(false), range: z.string().optional(), around: z.string().optional() },
    async run(session, { handles, fresh, full, range, around }) {
      const { graph, ledger } = await session.ready();
      const lines = range === undefined ? undefined : parseRange(range);
      if (lines === null) return fail(`range '${range}' is not a line range like 40-80`);
      const { blocks, errors } = showReach(graph, handles, { level: 3, ledger, fresh, full, ...(lines ? { range: lines } : {}), ...(around ? { around } : {}) });
      const text = [...blocks.map((b) => b.text), ...errors.map((e) => `error: ${e}`)].join("\n\n");
      return blocks.length === 0 ? fail(text) : { text };
    },
  }),
  tool({
    name: "edit",
    // Every word here is paid on every turn; the refusals and the diff explain themselves.
    description: "Edit by handle: {old,new} (old unique within the symbol) or {body} (whole symbol). Returns a diff and check.",
    shape: { handle: z.string(), old: z.string().optional(), new: z.string().optional(), body: z.string().optional() },
    async run(session, args) {
      const { graph, ledger } = await session.ready();
      const r = await editSymbol(graph, args, { ledger });
      return r.ok ? { text: r.text } : fail(r.error);
    },
  }),
  tool({
    name: "context",
    description: "Task-relevant code packed into a token budget, at the fidelity each symbol earns.",
    shape: { task: z.string(), budget: z.number().int().min(200).max(50000).default(DEFAULT_BUDGET), working_set: z.boolean().default(false) },
    async run(session, { task, budget, working_set }) {
      const { graph, ledger } = await session.ready();
      return { text: packContext(graph, task, { budget, workingSet: working_set, ledger }).text };
    },
  }),
  tool({
    name: "impact",
    description: "What an edit affects: callers, tests and co-change partners of a symbol or file. Without a target, the working diff.",
    shape: { target: z.string().optional(), diff: z.boolean().default(false), depth: z.number().int().min(1).max(6).default(DEFAULT_DEPTH) },
    async run(session, { target, diff, depth }) {
      const { graph } = await session.ready();
      // No target means the working diff: the question an agent asking for blast radius almost always means.
      let targets;
      if (diff || !target) targets = await diffTargets(graph);
      else {
        const found = resolveTargets(graph, [target!]);
        if ("error" in found) return fail(found.error);
        targets = found.symbols;
      }
      if (targets.length === 0) return { text: "no changed symbols" };
      return { text: renderImpact(impact(graph, targets, depth)) };
    },
  }),
  tool({
    name: "hunt",
    // Naming the failing file or test inside `symptom` is what seeds it, so there is no seeds
    // parameter to pay for on every turn.
    description: "Find the code behind a symptom. Quote the failing test's name and paste the error.",
    shape: { symptom: z.string(), rounds: z.number().int().min(0).max(12).default(DEFAULT_ROUNDS), dry_run: z.boolean().default(false) },
    async run(session, { symptom, rounds, dry_run }) {
      const { graph } = await session.ready();
      const commands = detectProbeCommand(session.root);
      const result = await hunt(graph, session.root, symptom, {
        rounds,
        dryRun: dry_run,
        runner: commands && !dry_run ? makeRunner(session.root, commands) : null,
      });
      recordHunt(session.root, result);
      return { text: renderHunt(result), structuredContent: huntSummary(result) };
    },
  }),
  tool({
    name: "docs",
    description: "Which documents cover which code. target: a file path (what documents it, what it covers). stale=true lists documents the code has moved on without.",
    shape: { target: z.string().optional(), stale: z.boolean().default(false) },
    async run(session, { target, stale }) {
      const { graph } = await session.ready();
      if (stale) return { text: renderStale(staleDocuments(graph)) };
      if (target === undefined) return { text: renderDocuments(listDocuments(graph)) };
      return { text: renderDocumentsOf(target, documentsCovering(graph, [target]), documentCovers(graph, target)) };
    },
  }),
  tool({
    name: "changes",
    description: "Symbol changes since your last call to this tool.",
    shape: {},
    async run(session) {
      const { cursor } = await session.ready();
      return { text: cursor.poll().text };
    },
  }),
  tool({
    name: "check",
    description: "Edit-time guard. scope: diff (uncommitted changes), all, or a file path. Findings one per line.",
    shape: { scope: z.string().default("diff") },
    async run(session, { scope }) {
      const { graph } = await session.ready();
      const result = await check(graph, scope === "all" ? { mode: "all" } : scope === "diff" ? { mode: "diff" } : { mode: "diff", file: scope });
      return { text: renderCheck(result) };
    },
  }),
  tool({
    name: "verify_edit",
    description: "One verdict on your change: check, type-check, covering tests.",
    shape: {},
    async run(session) {
      const { graph } = await session.ready();
      const r = await verifyEdit(graph);
      return r.ok ? { text: renderVerify(r) } : fail(renderVerify(r));
    },
  }),
  tool({
    name: "recall",
    description: "What agents said and what was committed: past sessions, commits, branches, with the handles each touched. For a reference to earlier work the code does not name.",
    shape: { query: z.string(), kind: z.enum(["turn", "commit", "branch"]).optional(), limit: z.number().int().min(1).max(50).default(5) },
    async run(session, { query, kind, limit }) {
      const { graph } = await session.ready();
      await freshRecall(graph);
      const hits = recall(graph, query, { limit, ...(kind ? { kind: kind as RecallKind } : {}), excludeSession: liveSession(graph) });
      return { text: renderRecall(query, hits) };
    },
  }),
  tool({
    name: "where",
    description: "Locate code by concept or by name — always answers, falling back to name search when the repository has no semantic layer. A weak concept match is routed through the model once and cached; route=true forces that.",
    shape: { query: z.string(), limit: z.number().int().min(1).max(100).default(DEFAULT_WHERE_LIMIT), route: z.boolean().default(false) },
    async run(session, { query, limit, route }) {
      const { graph } = await session.ready();
      // Same policy as the CLI: lexical first, the model on a weak or empty match, never a dead end.
      const a = await answerWhere(graph, query, { limit, route });
      // No concept matched: the words may name past work, not code. Say what was said or committed about them.
      if (a.result.hits.length === 0) {
        await freshRecall(graph).catch(() => undefined);
        const said = recall(graph, query, { limit: 3, excludeSession: liveSession(graph) });
        if (said.length > 0) {
          const more = ["", "also said or committed before (`recall` for more):", ...said.map((h) => `  ${headOf(h)} · ${h.excerpt}`)].join("\n");
          return { text: a.empty ? more.trimStart() : a.text + "\n" + more };
        }
      }
      return a.empty ? fail(a.text) : { text: a.text };
    },
  }),
  tool({
    name: "git",
    description: "Local git history. what: status, log, or owners (needs path). Renames are not followed.",
    shape: { what: z.enum(["status", "log", "owners"]).default("status"), path: z.string().optional(), limit: z.number().int().min(1).max(200).default(20) },
    async run(session, { what, path, limit }) {
      const { graph } = await session.ready();
      if (what === "status") return { text: renderStatus(await gitOverview(graph)) };
      if (what === "log") return { text: renderLog(listCommits(graph, { limit, path })) };
      if (!path) return fail("git owners needs a path");
      return { text: renderOwners(path, fileOwners(graph, path)) };
    },
  }),
  tool({
    name: "pr",
    description: "Pull requests. Without a number, the open list; with one, its changed symbols, callers, tests and downstream repos.",
    shape: { number: z.number().int().min(1).optional(), state: z.enum(["open", "merged", "closed", "all"]).default("open") },
    async run(session, { number, state }) {
      const { graph } = await session.ready();
      // Refreshes a cache older than 15 minutes; a provider failure falls back to what is cached.
      await ensureSynced(graph);
      if (number === undefined) return { text: renderPullList(listPulls(graph, { state })) };
      const review = reviewPull(graph, number);
      return review ? { text: renderReview(review) } : fail(`no pull request #${number}`);
    },
  }),
  tool({
    name: "status",
    description: "What is indexed and how fresh it is: epoch, when it was built, counts, semantic coverage. With paths, per-file lines, symbols and what reading each file would cost.",
    shape: { paths: z.array(z.string()).default([]) },
    async run(session, { paths }) {
      const { graph } = await session.ready();
      return { text: renderIndexStatus(graph, paths) };
    },
  }),
  tool({
    name: "note",
    description: "Attach a note to a symbol; it shows up wherever the symbol does and goes stale when the body changes.",
    shape: { handle: z.string(), text: z.string() },
    async run(session, { handle, text }) {
      const { graph } = await session.ready();
      const r = addNote(graph, handle, text, "agent");
      if ("none" in r) return fail(`no symbol matches '${handle}'`);
      if ("candidates" in r) return fail(`'${handle}' is ambiguous; use a handle:\n${r.candidates.map((c) => `  ${c.handle} ${c.path}:${c.start_line}`).join("\n")}`);
      if ("empty" in r) return fail("the note text is empty");
      return { text: renderNote(r.note) };
    },
  }),
];
