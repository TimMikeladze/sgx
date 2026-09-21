import type { Graph } from "../db/graph.ts";
import { lookupSymbol } from "../index/handles.ts";
import { childrenOf, loadFileSyms, loadSymsById, renderSymbol, Sources, type Level, type Sym } from "../render/symbols.ts";
import { estimateTokens, fmtInt, plural } from "../render/tokens.ts";
import { dedupeBody, type Dedup, type SessionLedger } from "../watch/ledger.ts";
import { getCsr, pageRank } from "./csr.ts";
import { findSeeds, personalization } from "./seeds.ts";
import { isSourcePath } from "../sources/store.ts";
import { matchConcepts } from "../semantic/query.ts";
import { freshSummaries, renderSummary } from "../semantic/summaries.ts";

export interface ContextOptions {
  /** An already validated source snapshot for code lookup. */
  sources?: Sources;
  /** Token budget (estimated, ~4 chars/token). Default 4000. */
  budget?: number;
  /** Extra explicit seeds: handles, `path#name` or bare names. */
  seeds?: string[];
  /** Also seed with symbols in files changed in the git working tree. */
  workingSet?: boolean;
  /** Seed from the semantic layer's concepts (default true; false measures what it adds). */
  semantic?: boolean;
  /**
   * The session's ledger: bodies it already holds at the same hash print as one-line references,
   * changed ones are marked, and the bodies sent now are recorded (docs/spec.md §8).
   */
  ledger?: SessionLedger;
  /** Bypass the ledger: send every body in full (they are still recorded). */
  fresh?: boolean;
  /**
   * Only code: drop symbols in prose and data languages, unless the task named one by handle or
   * path. A brief for an agent that is about to *edit* wants functions; in a repository with as much
   * Markdown as this one, a section heading outranks the function being fixed and the worker is
   * handed documentation instead of code.
   */
  code?: boolean;
  /**
   * Also consider mirrored remote sources (docs/remote-sources.md). Off by default: remote text is
   * third-party data, and a documentation page must not evict the function being edited. When on,
   * it may take at most `REMOTE_SHARE` of the budget.
   */
  remote?: boolean;
  /**
   * Prepend the narrator's generated summaries of the directories and concept the pack is about,
   * each labelled `generated: <model> <date>`. Off unless asked for: they are paid for out of the
   * same budget, and at a fixed budget they displaced symbols without raising recall (B1's gate in
   * docs/superpowers/plans/2026-09-21-second-model-proposal.md).
   */
  summaries?: boolean;
}

/** Summaries a pack may carry: the directories of its first seeds, and the concept the task names. */
const SUMMARY_DIRS = 2;

export interface ContextSymbol {
  handle: string;
  path: string;
  line: number;
  level: Level;
  /** Rank relative to the best candidate (0..1). */
  score: number;
  seed: boolean;
}

export interface ContextResult {
  text: string;
  /** Estimated tokens of `text`; never above `budget`. */
  tokens: number;
  budget: number;
  epoch: number;
  files: number;
  symbols: ContextSymbol[];
  /** Best candidates that did not fit, by score. */
  dropped: { handle: string; score: number }[];
  /** With a ledger: bodies referenced instead of re-sent, and the bytes that saved. */
  ledger?: { references: number; savedBytes: number };
}

export const DEFAULT_BUDGET = 4000;
const POOL = 150;
const DROPPED_LISTED = 10;
const HEADER_RESERVE = 90;
/**
 * Score value of reaching each level (index = level + 1; unplaced = 0).
 *
 * The even steps look wrong — reaching L3 gains the same 0.2 as naming one more symbol at L0, while
 * costing a whole body — but steepening the last step was measured and lost a point of recall
 * (`bun run eval:context`, 54/68 → 53/68). Depth for the symbol the task named trades against the
 * signatures of its neighbours, and the neighbours are a third of what the cases ask for.
 */
const VALUE = [0, 0.2, 0.5, 0.8, 1];
/** Explicit seeds are worth more than their rank alone says: they are what the task named. */
const SEED_BONUS = 2;
/** Non-seed candidates below this share of the best rank are not shown at all. */
const FLOOR = 0.02;
/** Depth-first phase: at most this many of the best seeds, and the share of the budget their sources may take. */
const PRIMARY_MAX = 8;
/** Share of the budget mirrored remote sources may take when `remote` is on (docs/remote-sources.md). */
const REMOTE_SHARE = 0.25;
const FIRST_SEED_SHARE = 0.9;
const SEEDS_SHARE = 0.8;
const CONTAINERS = new Set(["class", "interface", "struct", "enum"]);
const CONTAINER_SHARE = 0.4;
/**
 * L0 lines (a name and a line number) take at most this share of the budget. Tightening it to 0.05
 * changed no case in the eval set: the cap is a guard that does not bind in practice, not a knob.
 */
const L0_SHARE = 0.25;
/**
 * Config keys are structure, not behaviour. A JSON or YAML key ranks like any other symbol, so
 * `.github/workflows/ci.yml @rfb8v push:` lands in packs about code it has nothing to do with;
 * a quarter of this repository's symbols are such keys. They stay indexed and findable — `find` and
 * `docs` want them — but the packer only spends on one the task named.
 */
const DATA_KINDS = new Set(["key"]);
const DATA_LANGS = new Set(["json", "yaml"]);
/** Languages that are documentation or data rather than behaviour (`code: true` drops them). */
export const PROSE_LANGS = new Set(["markdown", "html", "json", "yaml"]);
const background = (sym: Sym) => DATA_KINDS.has(sym.kind) && DATA_LANGS.has(sym.lang);

interface Cand {
  sym: Sym;
  node: number;
  score: number;
  seed: boolean;
  /** Named by the task itself (weight at least half the best seed's): outranks every non-primary candidate. */
  primary: boolean;
  maxLevel: Level;
  level: number;
  dead: boolean;
  texts: (string | undefined)[];
  /** Ledger verdict on the L3 text, when a ledger is in play. */
  dedup?: Dedup;
}

const chars = (text: string) => text.length + 1;

/**
 * Whether `parent`'s block already shows `c` at `level`: its outline (L2) lists its members, its source (L3)
 * only those written inside it (a Go method sits outside its receiver type).
 */
function coveredBy(parent: Cand | undefined, c: Cand, level: number): boolean {
  if (!parent) return false;
  if (parent.level === 3) return parent.sym.fileId === c.sym.fileId && parent.sym.startByte <= c.sym.startByte && c.sym.endByte <= parent.sym.endByte;
  return parent.level === 2 && level <= 2;
}

class MaxHeap {
  private a: { ratio: number; cand: Cand }[] = [];
  private before(x: { ratio: number; cand: Cand }, y: { ratio: number; cand: Cand }): boolean {
    if (x.ratio !== y.ratio) return x.ratio > y.ratio;
    if (x.cand.score !== y.cand.score) return x.cand.score > y.cand.score;
    return x.cand.sym.handle < y.cand.sym.handle;
  }
  get size() {
    return this.a.length;
  }
  push(ratio: number, cand: Cand) {
    const a = this.a;
    a.push({ ratio, cand });
    let i = a.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (!this.before(a[i]!, a[p]!)) break;
      [a[i], a[p]] = [a[p]!, a[i]!];
      i = p;
    }
  }
  pop(): Cand | undefined {
    const a = this.a;
    if (a.length === 0) return undefined;
    const top = a[0]!;
    const last = a.pop()!;
    if (a.length > 0) {
      a[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        const r = l + 1;
        let m = i;
        if (l < a.length && this.before(a[l]!, a[m]!)) m = l;
        if (r < a.length && this.before(a[r]!, a[m]!)) m = r;
        if (m === i) break;
        [a[i], a[m]] = [a[m]!, a[i]!];
        i = m;
      }
    }
    return top.cand;
  }
}

/**
 * `context(task, { budget, seeds, workingSet })` (docs/spec.md §5): seeds from the task, personalized
 * PageRank over the CSR adjacency, then greedy fidelity upgrades by score gain per estimated token until
 * nothing fits. Deterministic for a given epoch; the text never exceeds `budget` estimated tokens.
 */
export function packContext(graph: Graph, task: string, opts: ContextOptions = {}): ContextResult {
  const budget = Math.max(1, Math.floor(opts.budget ?? DEFAULT_BUDGET));
  const limit = budget * 4;
  const epoch = graph.epoch();
  const csr = getCsr(graph);
  const seeds = findSeeds(graph, task, { workingSet: opts.workingSet, semantic: opts.semantic });
  for (const ref of opts.seeds ?? []) {
    const r = lookupSymbol(graph, ref);
    if ("symbol" in r) {
      seeds.weights.set(r.symbol.id, 1);
      seeds.explicit.add(r.symbol.id);
    } else if ("candidates" in r) {
      for (const c of r.candidates.slice(0, 5)) {
        seeds.weights.set(c.id, 1);
        seeds.explicit.add(c.id);
      }
    }
  }
  const rank = pageRank(csr, personalization(csr, seeds));

  // Candidate pool: the best-ranked non-module symbols plus every seed.
  const seedNodes = new Set<number>();
  for (const id of seeds.weights.keys()) {
    const i = id < csr.index.length ? csr.index[id]! : -1;
    if (i >= 0 && !csr.isModule[i]) seedNodes.add(i);
  }
  const order: number[] = [];
  for (let i = 0; i < csr.n; i++) if (!csr.isModule[i] && rank[i]! > 0) order.push(i);
  order.sort((a, b) => rank[b]! - rank[a]! || csr.ids[a]! - csr.ids[b]!);
  const pool = new Set<number>(order.slice(0, POOL));
  for (const i of seedNodes) pool.add(i);
  const nodes = [...pool].sort((a, b) => rank[b]! - rank[a]! || csr.ids[a]! - csr.ids[b]!);
  const top = nodes.length > 0 ? rank[nodes[0]!]! : 1;
  const syms = loadSymsById(graph, nodes.map((i) => csr.ids[i]!));
  const bySymId = new Map(syms.map((s) => [s.id, s]));
  const maxSeedWeight = Math.max(0, ...seeds.weights.values());
  const topTenth = Math.ceil(nodes.length * 0.1);
  const collect = (skipBackground: boolean, skipProse: boolean): Cand[] => {
    const out: Cand[] = [];
    nodes.forEach((node, rankPos) => {
      const sym = bySymId.get(csr.ids[node]!);
      if (!sym) return;
      const seed = seedNodes.has(node);
      // A task word landing on a config key is a coincidence, not a request: "symbol search ranking"
      // matches `symbol` in a .json file. Only a key the caller named by handle or path survives.
      if (skipBackground && background(sym) && !seeds.explicit.has(sym.id)) return;
      if (skipProse && PROSE_LANGS.has(sym.lang) && !seeds.explicit.has(sym.id)) return;
      if (!opts.remote && isSourcePath(sym.path) && !seeds.explicit.has(sym.id)) return;
      const primary = seed && (seeds.weights.get(sym.id) ?? 0) >= 0.5 * maxSeedWeight;
      out.push({ sym, node, score: rank[node]! / top, seed, primary, maxLevel: seed ? 3 : rankPos < topTenth ? 3 : 2, level: -1, dead: false, texts: [] });
    });
    return out;
  };
  // A question genuinely about configuration has nothing but keys to answer with, and a config key
  // beats an empty pack: demoting them is a preference for code, not a ban on data. `code` reads the
  // same way — a task whose only answer is a document still gets it rather than nothing.
  const strict = collect(true, opts.code === true);
  const withoutData = strict.length > 0 ? strict : collect(true, false);
  const cands = withoutData.length > 0 ? withoutData : collect(false, false);
  const byNode = new Map(cands.map((c) => [c.node, c]));
  const primaries = cands
    .filter((c) => c.primary)
    .sort((a, b) => (seeds.weights.get(b.sym.id) ?? 0) - (seeds.weights.get(a.sym.id) ?? 0) || b.score - a.score || (a.sym.handle < b.sym.handle ? -1 : 1))
    .slice(0, PRIMARY_MAX);

  // Generated summaries go first and are paid for first: a fixed budget means they displace symbols.
  const summaryLines = opts.summaries ? packSummaries(graph, task, primaries.map((c) => c.sym.path)) : [];
  const summaryBlock = summaryLines.join("\n");

  const sources = opts.sources ?? new Sources(graph.root);
  const fileKids = new Map<number, Map<number, Sym[]>>();
  const kidsFor = (s: Sym) => {
    let k = fileKids.get(s.fileId);
    if (!k) fileKids.set(s.fileId, (k = childrenOf(loadFileSyms(graph, s.fileId))));
    return k;
  };
  const textOf = (c: Cand, level: Level): string => {
    if (c.texts[level] === undefined) {
      let text = renderSymbol(c.sym, level, sources, level === 2 ? kidsFor(c.sym) : new Map(), { location: "file" });
      if (level === 3 && opts.ledger) {
        c.dedup = dedupeBody(opts.ledger, c.sym, text, opts.fresh);
        text = c.dedup.text;
      }
      c.texts[level] = text;
    }
    return c.texts[level]!;
  };

  const pack = (avail: number) => {
    for (const c of cands) {
      c.level = -1;
      c.dead = false;
    }
    const filesPlaced = new Set<string>();
    let used = 0;
    let l0Chars = 0;
    let remoteChars = 0;
    /** Members shown inside their parent's outline (L2) or source (L3) need no line of their own. */
    const subsumed = (c: Cand, level: number) => {
      return coveredBy(csr.parent[c.node]! >= 0 ? byNode.get(csr.parent[c.node]!) : undefined, c, level);
    };
    const costTo = (c: Cand, level: Level) => {
      const before = c.level < 0 ? 0 : chars(textOf(c, c.level as Level));
      const heading = filesPlaced.has(c.sym.path) ? 0 : c.sym.path.length + 3;
      return Math.max(0, chars(textOf(c, level)) - before) + heading;
    };
    const place = (c: Cand, level: Level, cost: number) => {
      if (c.level === 0) l0Chars -= chars(textOf(c, 0));
      if (level === 0) l0Chars += chars(textOf(c, 0));
      used += cost;
      if (isSourcePath(c.sym.path)) remoteChars += cost;
      c.level = level;
      filesPlaced.add(c.sym.path);
    };
    /**
     * Third-party text may take at most its share of the budget, however well it ranks: a
     * documentation page that outranks the function being edited is still not the answer.
     */
    const overRemoteShare = (c: Cand, cost: number) => isSourcePath(c.sym.path) && remoteChars + cost > REMOTE_SHARE * avail;

    // Depth first: the best seeds go straight to their source (L3), as long as they fit the depth share of
    // the budget; the best of all may take most of it. A seed too big for that is shown at its best level that fits.
    let depth = 0;
    /** Fidelity nobody else may exceed: a best seed the whole budget could not lift higher holds the rest back. */
    let cap = 3;
    for (const c of primaries) {
      if (subsumed(c, 0)) continue;
      const allow = (depth === 0 ? FIRST_SEED_SHARE : SEEDS_SHARE) * avail;
      let starved = false;
      let got = -1;
      for (let level = c.maxLevel; level >= 1; level--) {
        const cost = costTo(c, level as Level);
        if (used + cost > avail) starved = true;
        if (used + cost > allow || used + cost > avail || overRemoteShare(c, cost)) continue;
        // A container's source is mostly members it can show one by one: keep it to its outline when it is big.
        if (level === 3 && CONTAINERS.has(c.sym.kind) && cost > CONTAINER_SHARE * avail) continue;
        place(c, level as Level, cost);
        depth++;
        got = level;
        break;
      }
      if (starved && got < c.maxLevel) cap = Math.min(cap, Math.max(0, got));
    }

    // Breadth with what is left: upgrades by score gain per estimated token; L0 lines stay under their share.
    const heap = new MaxHeap();
    const push = (c: Cand) => {
      const next = (c.level + 1) as Level;
      const before = c.level < 0 ? 0 : chars(textOf(c, c.level as Level));
      const cost = Math.max(1, chars(textOf(c, next)) - before);
      const gain = c.score * (c.seed ? SEED_BONUS : 1) * (VALUE[next + 1]! - VALUE[c.level + 1]!);
      heap.push(gain / cost, c);
    };
    for (const c of cands) if (c.level < c.maxLevel && (c.level >= 0 || c.seed || c.score >= FLOOR)) push(c);
    for (let c = heap.pop(); c; c = heap.pop()) {
      const next = (c.level + 1) as Level;
      if (subsumed(c, next) || (!c.primary && next > cap)) {
        c.dead = true;
        continue;
      }
      const cost = costTo(c, next);
      if (used + cost > avail || overRemoteShare(c, cost) || (next === 0 && l0Chars + chars(textOf(c, 0)) > L0_SHARE * limit)) {
        c.dead = true;
        continue;
      }
      place(c, next, cost);
      if (next < c.maxLevel) push(c);
    }
  };

  const assemble = (footerEntries: number) => {
    const placed = cands.filter((c) => c.level >= 0);
    // Members already shown inside their parent's block are not printed twice.
    const shown = placed.filter((c) => {
      return !coveredBy(csr.parent[c.node]! >= 0 ? byNode.get(csr.parent[c.node]!) : undefined, c, c.level);
    });
    shown.sort((a, b) => (a.sym.path < b.sym.path ? -1 : a.sym.path > b.sym.path ? 1 : 0) || a.sym.startLine - b.sym.startLine || (a.sym.handle < b.sym.handle ? -1 : 1));
    const sections: string[] = [];
    let files = 0;
    for (let i = 0; i < shown.length; ) {
      let j = i;
      while (j < shown.length && shown[j]!.sym.path === shown[i]!.sym.path) j++;
      sections.push([shown[i]!.sym.path, ...shown.slice(i, j).map((c) => textOf(c, c.level as Level))].join("\n"));
      files++;
      i = j;
    }
    const subsumed = (c: Cand) => coveredBy(csr.parent[c.node]! >= 0 ? byNode.get(csr.parent[c.node]!) : undefined, c, 2);
    const unplaced = cands.filter((c) => c.level < 0 && !subsumed(c)).sort((a, b) => b.score - a.score || (a.sym.handle < b.sym.handle ? -1 : 1));
    const dropped = unplaced.map((c) => ({ handle: c.sym.handle, score: Math.round(c.score * 100) / 100 }));
    const listed = dropped.slice(0, Math.min(DROPPED_LISTED, footerEntries));
    const footer =
      dropped.length > 0 && listed.length > 0
        ? `not shown (${dropped.length}): ${listed.map((d) => `${d.handle} ${d.score.toFixed(2)}`).join(" · ")}${dropped.length > listed.length ? " · …" : ""} — expand: sgx show <handle>`
        : "";
    const body = [...(sections.length ? [sections.join("\n\n")] : ["no relevant symbols found"]), ...(footer ? [footer] : [])].join("\n\n");
    const head = (tokens: number) => `context · ~${fmtInt(tokens)}/${fmtInt(budget)} tok · ${plural(shown.length, "symbol")} in ${plural(files, "file")} · epoch ${epoch}`;
    // The header quotes the size of the whole text, itself included: iterate to a fixed point.
    const withSummaries = summaryBlock ? `${summaryBlock}\n\n${body}` : body;
    let text = `${head(0)}\n\n${withSummaries}`;
    for (let i = 0; i < 3; i++) text = `${head(estimateTokens(text))}\n\n${withSummaries}`;
    return { text, shown, files, dropped };
  };

  // The footer and header are not known until the pack is: pack, measure, and reserve the overshoot.
  // Small budgets list fewer dropped handles: the footer must not eat the pack.
  const footerEntries = Math.min(DROPPED_LISTED, Math.floor(budget / 80));
  let reserve = HEADER_RESERVE + (summaryBlock ? summaryBlock.length + 2 : 0);
  let out = { text: "", shown: [] as Cand[], files: 0, dropped: [] as { handle: string; score: number }[] };
  for (let round = 0; round < 6; round++) {
    pack(Math.max(0, limit - reserve));
    out = assemble(footerEntries);
    if (out.text.length <= limit) break;
    reserve += out.text.length - limit + 8;
  }
  // Last resort (absurdly small budgets): shorten the footer, then cut.
  for (let n = footerEntries - 1; n >= 0 && out.text.length > limit; n--) out = assemble(n);
  let text = out.text;
  if (text.length > limit) text = text.slice(0, limit);
  let ledger: ContextResult["ledger"];
  if (opts.ledger) {
    // Only bodies that survived the final truncation were received.
    const full = out.shown.filter((c) => c.level === 3 && text.includes(c.texts[3] ?? "\0"));
    const held = full.filter((c) => c.dedup?.state === "unchanged");
    ledger = { references: held.length, savedBytes: held.reduce((n, c) => n + c.dedup!.savedBytes, 0) };
    opts.ledger.record(full.filter((c) => c.dedup?.state !== "unchanged").map((c) => ({ handle: c.sym.handle, bodyHash: c.sym.bodyHash })), epoch);
    opts.ledger.addSavings(ledger.savedBytes, ledger.references);
  }
  return {
    text,
    tokens: estimateTokens(text),
    budget,
    epoch,
    files: out.files,
    symbols: out.shown.map((c) => ({ handle: c.sym.handle, path: c.sym.path, line: c.sym.startLine, level: c.level as Level, score: Math.round(c.score * 100) / 100, seed: c.seed })),
    dropped: out.dropped.slice(0, DROPPED_LISTED),
    ...(ledger ? { ledger } : {}),
  };
}

/** The summary lines for a pack: its seeds' directories, then the concept its task names, fresh ones only. */
function packSummaries(graph: Graph, task: string, seedPaths: string[]): string[] {
  const dirs = [...new Set(seedPaths.map((p) => p.slice(0, Math.max(0, p.lastIndexOf("/")))).filter(Boolean))].slice(0, SUMMARY_DIRS);
  const concept = matchConcepts(graph, task).find((m) => m.strength === "strong");
  const subjects = [...dirs.map((d) => `dir:${d}`), ...(concept ? [`concept:${concept.concept}`] : [])];
  return freshSummaries(graph, subjects).map(renderSummary);
}
