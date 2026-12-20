/**
 * `bun scripts/context-eval.ts --repo <dir> --suite sgx|vite`: what the prompt hook would add for
 * whole requests (src/v2/context.ts), before any paid agent run. Per request: the rank of the first
 * right symbol in `find`, whether the pack carries the strings an answer needs, its size and time.
 * The requests are the benchmark's concept and daily prompts and held-out ones written the same way
 * (marked held-out), so ranking changes can't be tuned to the benchmark alone.
 */
import { join } from "node:path";
import { openGraph } from "../src/db/graph.ts";
import { embedIndex } from "../src/search/vectors.ts";
import { promptContext } from "../src/v2/context.ts";
import { find } from "../src/v2/find.ts";

const argv = process.argv.slice(2);
const flag = (name: string, fallback: string): string => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1]! : fallback;
};
const SUITE = flag("suite", "sgx");
const REPO = flag("repo", join(import.meta.dir, ".."));
const VERBOSE = argv.includes("--show");

/** [request, symbols that answer it, strings the pack must carry, held out from tuning] */
type R = [prompt: string, gold: string[], must: string[], heldOut?: boolean];
const SGX: R[] = [
  ["Where does sgx keep track of which notes an agent has already been given, so the same note isn't pushed to it twice in one session? Name the file and the class or function.", ["ShownLedger"], ["ShownLedger", "src/v2/brief.ts"]],
  ["What stops two sgx commands from indexing the same checkout at the same time? Name the file and the function that enforces it.", ["withIndexLock", "tryAcquire"], ["withIndexLock", "src/index/lock.ts"]],
  ["When an agent opens a file, sgx pushes the notes written about that file into its context. Where is the cap on how many of those notes go out at once, and what is the cap? Give the file, the name and the value.", ["touchBrief"], ["MAX_TOUCH", "src/v2/brief.ts"]],
  ["sgx forgets which notes it already showed an agent session after two days, so an agent that keeps running gets them again. Make it remember for seven days instead. The existing tests must still pass.", ["ShownLedger.add", "ShownLedger"], ["86_400_000"]],
  ["Which functions under src/, not counting tests, call openGraph directly? Answer with one line per caller: file path and function name.", ["openGraph"], ["runV2", "withGraph", "serveV2Mcp", "openProject"]],
  ["Rename touchBrief to fileBrief everywhere it's used, without changing what it does. The type-check (bun run typecheck) must pass.", ["touchBrief"], ["src/v2/hook.ts"]],
  ["Which commit added the project switcher to the web UI, and which new module keeps the list of projects? Give the short sha and the file path.", ["projects"], ["b7fde0e", "src/v2/projects.ts"]],
  ["`sgx note decision \"Don't retry store.set\"` writes .sgx/notes/don-t-retry-store-set.md. An apostrophe shouldn't split a word: it should be dont-retry-store-set.md. Fix it and make sure the existing tests still pass.", ["slugify"], ["slugify"]],
  ["When sgx writes a note, how does it turn the title into the file name?", ["slugify"], ["slugify"], true],
  ["How does sgx work out which files a shell command an agent runs is reading, so it can attach their notes?", ["shellPaths"], ["shellPaths"], true],
  ["Where does sgx decide a note is out of date because the code it's about changed since it was written?", ["anchorStates", "freshness"], ["anchorStates"], true],
  ["Which part of sgx reads the transcripts that Claude Code and Codex leave on disk?", ["readSessions"], ["readSessions"], true],
  ["If a crashed process leaves the index lock behind, how does sgx know it can take the lock anyway?", ["alive", "tryAcquire"], ["alive"], true],
  ["Where does sgx init add its hooks to the Claude Code settings file without clobbering hooks the user already has?", ["mergeClaudeSettings"], ["mergeClaudeSettings"], true],
  ["how does review know which tests cover a function that changed", ["confidentTests"], ["confidentTests"], true],
  ["what does review compare the current change against when no base is given", ["chooseBase"], ["chooseBase"], true],
  ["where is the code that skips binary files when indexing", ["looksBinary"], ["looksBinary"], true],
  ["opencode has no hooks, so how do notes reach an opencode agent", ["opencodeV2Plugin", "renderNotesIndex", "agentsBlock"], ["opencodeV2Plugin"], true],
];
const VITE: R[] = [
  ["Vite caches pre-bundled dependencies between dev server starts. Where does it decide that cache is out of date and has to be rebuilt? Name the file and the function that makes the decision.", ["loadCachedDepOptimizationMetadata"], ["loadCachedDepOptimizationMetadata", "optimizer/index.ts"]],
  ["Only some variables from a project's .env files reach code that runs in the browser. Where does Vite decide which ones, and what is the rule by default? Name the file and the function.", ["resolveEnvPrefix", "loadEnv"], ["VITE_", "env.ts"]],
  ["When a file changes while the dev server runs, Vite sometimes reloads the whole page instead of swapping the changed module in place. Where does it make that call? Name the file and the function.", ["updateModules", "propagateUpdate"], ["updateModules", "hmr.ts"]],
  ["The dev server refuses to serve files outside the folders it allows. Where is that check made?", ["isFileServingAllowed", "isFileLoadingAllowed", "checkLoadingAccess"], ["isFileLoadingAllowed"], true],
  ["when the port is already in use, where does vite try another one", ["httpServerStart"], ["httpServerStart"], true],
  ["where does vite load and bundle the user's config file", ["loadConfigFromFile", "bundleConfigFile"], ["loadConfigFromFile"], true],
  ["how does vite decide whether an import stays external during SSR", ["shouldExternalize", "createIsConfiguredAsExternal"], ["external.ts"], true],
  ["where does the browser client reconnect to the dev server after the connection drops", ["waitForSuccessfulPing"], ["waitForSuccessfulPing"], true],
];
/**
 * Written on 2026-12-06 after the ranking above was frozen, from functions sampled at random, so they
 * measure what tuning on the lists above didn't see. `--set fresh` runs them.
 */
const SGX_FRESH: R[] = [
  ["When a markdown doc links to a source file with a relative path like ../src/a.ts, where does sgx turn that into a repository path?", ["resolveDocPath"], ["resolveDocPath"]],
  ["Given some changed symbols, where does impact analysis collect the test files that exercise them?", ["testFilesFor", "confidentTests"], ["src/analysis/impact.ts"]],
  ["Which files usually change together with a given file in git history? Where is that computed?", ["cochangeOf"], ["cochangeOf"]],
  ["Where are the box-drawing characters for printing a tree in the terminal produced?", ["treeLines"], ["treeLines"]],
  ["How are Python docstrings dedented before they're stored?", ["cleanDoc"], ["cleanDoc"]],
  ["When sgx changes a setting in its JSON config file, how does it keep the user's other keys intact?", ["updateConfigFile"], ["updateConfigFile"]],
  ["How does sgx figure out which GitHub repository a checkout belongs to, and what happens when there is no remote?", ["repoRef"], ["repoRef"]],
  ["How are the short @ ids for symbols generated?", ["handleFor"], ["handleFor"]],
  ["What does sgx do to undo its setup in a project, and what does it remove?", ["ejectV2"], ["ejectV2"]],
  ["In SQL files, how does the parser avoid matching keywords that appear inside comments or string literals?", ["blanked"], ["blanked"]],
  ["Where does sgx record the projects it has opened recently, for the project menu?", ["rememberProject"], ["rememberProject"]],
  ["Where does sgx work out how far behind the code each document is?", ["listDocuments"], ["listDocuments"]],
];
const VITE_FRESH: R[] = [
  ["where does vite print the Local and Network URLs when the dev server starts", ["printServerUrls"], ["printServerUrls"]],
  ["how are requests forwarded to another backend when server.proxy is configured", ["proxyMiddleware"], ["proxyMiddleware"]],
  ["When does Vite empty the output directory before a build, and when does it refuse because the folder is outside the project root?", ["resolveEmptyOutDir"], ["resolveEmptyOutDir"]],
  ["In library mode, how is the output file name for each format chosen?", ["resolveLibFilename"], ["resolveLibFilename"]],
  ["How does Vite avoid walking up the directories again when it looks for the nearest package.json?", ["getFnpdCache", "findNearestPackageData", "setFnpdCache"], ["packages.ts"]],
  ["After the dev server restarts, where does Vite print the URLs again if they changed?", ["restartServerWithUrls"], ["restartServerWithUrls"]],
  ["where does the CLI strip global flags before passing options to a subcommand", ["cleanGlobalCLIOptions"], ["cleanGlobalCLIOptions"]],
  ["How does Vite turn an imported .wasm file into a JavaScript module that instantiates it?", ["wasmHelperPlugin", "generateWrapperGlue"], ["wasm.ts"]],
];
const FRESH = flag("set", "") === "fresh";
const requests = FRESH ? (SUITE === "vite" ? VITE_FRESH : SGX_FRESH) : SUITE === "vite" ? VITE : SGX;
/** Requests the index has nothing for: the pack should be empty, or a few pointers at most. */
const NONE = ["continue", "yes, do that", "run the tests and commit", "fix the lint errors", "thanks, that looks good", "undo the last change", "write a commit message for this change", "make the build faster", "start the app", "run the dev server on a free port"];

const graph = openGraph(REPO);
const v = await embedIndex(graph, { maxStale: 0 });
const embedder = v?.embedder ?? null;
let found = 0;
let chars = 0;
let missChars = 0;
const ranks: number[] = [];
for (const [prompt, gold, must, held] of requests) {
  const t = performance.now();
  const pack = await promptContext(graph, prompt, { embedder });
  const ms = performance.now() - t;
  const r = await find(graph, prompt, { embedder, limit: 20 });
  const i = r.hits.findIndex((x) => gold.includes(x.qualname) || gold.includes(x.qualname.split(".").pop()!) || gold.some((g) => x.path.includes(g)));
  ranks.push(i < 0 ? 99 : i + 1);
  const missing = must.filter((m) => !pack.text.includes(m));
  if (!missing.length) found++;
  else missChars += pack.text.length;
  chars += pack.text.length;
  console.log(`${missing.length ? "MISS" : "ok  "} rank ${String(i < 0 ? "-" : i + 1).padStart(2)}  ${String(pack.text.length).padStart(5)} ch  ${ms.toFixed(0).padStart(4)} ms  ${held ? "held " : "bench"}  ${pack.sections.join(",").padEnd(22)} ${prompt.slice(0, 60)}${missing.length ? `  [no ${missing.join(", ")}]` : ""}`);
  if (VERBOSE) console.log(pack.text, "\n");
}
let noneChars = 0;
for (const prompt of NONE) {
  const pack = await promptContext(graph, prompt, { embedder });
  noneChars += pack.text.length;
  if (pack.text) console.log(`none ${String(pack.text.length).padStart(5)} ch  ${pack.sections.join(",").padEnd(22)} ${prompt}`);
  if (pack.text && VERBOSE) console.log(pack.text, "\n");
}
const mrr = ranks.reduce((s, r) => s + (r <= 10 ? 1 / r : 0), 0) / ranks.length;
console.log(`${found} of ${requests.length} packs carry the answer; find MRR ${mrr.toFixed(3)}; mean ${Math.round(chars / requests.length)} chars, ${Math.round(missChars / Math.max(1, requests.length - found))} on misses; ${NONE.length} requests with nothing to find got ${noneChars} chars; vectors ${embedder ? "on" : "off"}`);
graph.close();
