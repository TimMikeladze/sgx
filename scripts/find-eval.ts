/**
 * `bun scripts/find-eval.ts [--repo <dir>] [--suite sgx|vite]`: how well `find` ranks the symbol a
 * question is about, with keywords only and with vectors at several weights. Each question has the
 * names that count as a right answer; the score is the rank of the first one (MRR over the top 10,
 * hits in the top 1 and 5). The sgx suite runs on this repository at 85476c7 (the benchmark's daily
 * clone works), the vite suite on Vite at the commit memory-ab.ts pins.
 *
 * The questions include the concept tasks' prompts and grep patterns agents wrote in the 2026-12-05
 * baseline runs, since those are what the PreToolUse hook sees.
 */
import { join } from "node:path";
import { openGraph } from "../src/db/graph.ts";
import { indexRepo } from "../src/index/indexer.ts";
import { embedIndex, type Embedder } from "../src/search/vectors.ts";
import { find, rankDocs } from "../src/v2/find.ts";
import { renderFind } from "../src/v2/find.ts";

const argv = process.argv.slice(2);
const flag = (name: string, fallback: string): string => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1]! : fallback;
};
const SUITE = flag("suite", "sgx");
const REPO = flag("repo", join(import.meta.dir, ".."));

type Q = [question: string, gold: string[], mustShow?: string[]];
const SGX: Q[] = [
  ["Where does sgx keep track of which notes an agent has already been given, so the same note isn't pushed to it twice in one session? Name the file and the class or function.", ["ShownLedger", "ShownLedger.has"], ["ShownLedger", "src/v2/brief.ts"]],
  ["What stops two sgx commands from indexing the same checkout at the same time? Name the file and the function that enforces it.", ["withIndexLock", "tryAcquire"], ["withIndexLock", "src/index/lock.ts"]],
  ["When an agent opens a file, sgx pushes the notes written about that file into its context. Where is the cap on how many of those notes go out at once, and what is the cap? Give the file, the name and the value.", ["touchBrief"], ["MAX_TOUCH", "src/v2/brief.ts"]],
  ["sgx forgets which notes it already showed an agent session after two days, so an agent that keeps running gets them again. Make it remember for seven days instead.", ["ShownLedger.add", "ShownLedger"], ["86_400_000"]],
  ["where does sgx decide an agent has already seen a note", ["ShownLedger", "ShownLedger.has"]],
  ["how long does sgx remember which notes a session was shown", ["ShownLedger.add", "ShownLedger"]],
  ["turn a note title into a file name", ["slugify"]],
  ["which repository files does a shell command read", ["shellPaths"]],
  ["split a shell command into words honouring quotes", ["shellWords"]],
  ["skip files that are not text", ["looksBinary"]],
  ["add sgx hooks to claude code settings without removing the user's own hooks", ["mergeClaudeSettings"]],
  ["reparse every file once when the parser starts recording something new", ["EXTRACTOR_VERSION", "indexUnlocked"]],
  ["check whether the process that holds the lock is still running", ["alive"]],
  ["has the code a note is about changed since the note was written", ["freshness", "anchorStates"]],
  ["which tests reach a changed function", ["confidentTests"]],
  ["read the transcripts claude code and codex leave on disk", ["readSessions"]],
  ["change a note's fields and rewrite its markdown file", ["updateNote"]],
  // Grep patterns from the baseline runs, as the hook receives them.
  ["seen|delivered|already (been )?(given|shown|sent|pushed)|dedup", ["ShownLedger", "ShownLedger.has", "touchBrief"]],
  ["(?i)flock|lockfile|\\.lock\\b|try_lock|lock_exclusive|acquire.*lock|withLock|O_EXCL|'wx'", ["withIndexLock", "tryAcquire"]],
  ["(?i)(max|cap|limit)\\w*note|note\\w*(max|cap|limit)|MAX_\\w+", ["touchBrief"]],
  ["(?i)(two|2)[ -]?days?|48 ?\\* ?|48h|2 ?\\* ?24|86_?400|ttl|retention|expir|prune", ["ShownLedger.add", "ShownLedger"]],
  ["already (seen|pushed|sent|delivered)|seenNotes|delivered|dedup", ["ShownLedger", "ShownLedger.has", "touchBrief"]],
];
const VITE: Q[] = [
  ["Vite caches pre-bundled dependencies between dev server starts. Where does it decide that cache is out of date and has to be rebuilt? Name the file and the function that makes the decision.", ["loadCachedDepOptimizationMetadata"], ["loadCachedDepOptimizationMetadata", "optimizer/index.ts"]],
  ["when the dev server port is already taken, where does vite pick another port", ["httpServerStart", "tryBindServer"]],
  ["where are environment variables loaded from .env files", ["loadEnv"]],
  ["how does vite rewrite bare module imports in served javascript to the pre-bundled path", ["importAnalysisPlugin"]],
  ["where does the browser client reconnect to the dev server after the connection drops", ["waitForSuccessfulPing"]],
  ["where does vite decide which files a config change should trigger a full restart for", ["restartServer", "handleHMRUpdate"]],
  ["loadCachedDepOptimizationMetadata|getDepHash|getConfigHash|getLockfileHash|needsReload|isDepOptimizationNeeded", ["loadCachedDepOptimizationMetadata", "getDepHash"]],
];
const questions = SUITE === "vite" ? VITE : SGX;

const graph = openGraph(REPO);
await indexRepo(graph);
const v = await embedIndex(graph, { download: true, log: console.error });
const embedder: Embedder | null = v?.embedder ?? null;
console.log(`${REPO}: ${questions.length} questions, vectors ${v ? `${v.vectors} of ${v.docs}` : "off"}`);

const rankOf = (names: string[], gold: string[]): number => {
  const i = names.findIndex((n) => gold.includes(n) || gold.includes(n.split(".").pop()!));
  return i < 0 ? 99 : i + 1;
};
const report = (label: string, ranks: number[]): void => {
  const mrr = ranks.reduce((s, r) => s + (r <= 10 ? 1 / r : 0), 0) / ranks.length;
  console.log(`${label.padEnd(30)} MRR ${mrr.toFixed(3)}  top1 ${ranks.filter((r) => r === 1).length}  top5 ${ranks.filter((r) => r <= 5).length}  of ${ranks.length}  [${ranks.join(" ")}]`);
};

const weights = [0, 0.3, 0.6, 1, 2];
for (const w of embedder ? weights : [0]) {
  const ranks: number[] = [];
  for (const [q, gold] of questions) {
    const r = await rankDocs(graph, q, { embedder: w > 0 ? embedder : null, limit: 20, vectorWeight: w });
    ranks.push(rankOf(r.rows.map((x) => x.qualname), gold));
  }
  report(w === 0 ? "keywords only" : `keywords + vectors x${w}`, ranks);
}

// What an agent reads: does the rendered top 5 carry the strings the benchmark's check needs?
for (const [q, , must] of questions) {
  if (!must) continue;
  const text = renderFind(await find(graph, q, { embedder }));
  const missing = must.filter((m) => !text.includes(m));
  console.log(`${missing.length ? "MISSING " + missing.join(", ") : "ok"}  ${q.slice(0, 70)}`);
}
graph.close();
