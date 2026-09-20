import { cpus, hostname, platform, arch } from "node:os";
import { join } from "node:path";
import { openGraph } from "../src/db/graph.ts";
import { indexRepo } from "../src/index/indexer.ts";
import { findSymbols } from "../src/index/search.ts";
import { outline } from "../src/render/outline.ts";
import { showSymbols } from "../src/watch/show.ts";
import { SessionLedger } from "../src/watch/ledger.ts";
import { packContext } from "../src/context/pack.ts";
import { impact, resolveTargets } from "../src/analysis/impact.ts";
import { makeTempRepo } from "../test/helpers/repo.ts";
import { assert, binary, command, ensureBinary } from "./process.ts";

// Acceptance: docs/spec.md performance targets (following §11), including every
// latency and all three byte comparisons. Generation/setup are outside timings.
await ensureBinary();
const repo = await makeTempRepo("sgx-bench-");
const files = new Map<string, string>();
const tsPath = (i: number) => `${i % 10 === 9 ? "tests" : "src"}/unit${i}.ts`;
function add(path: string, lines: string[]) {
  assert(lines.length <= 50, `generator overflow: ${path}`);
  const comment = path.endsWith(".py") ? "#" : "//";
  while (lines.length < 50) lines.push(`${comment} ${path} boundary case ${lines.length}: preserve stable results for repeated inputs.`);
  files.set(path, lines.join("\n") + "\n");
}
for (let i = 0; i < 1600; i++) {
  const prior = i - 1;
  const lines = i % 10 ? [`import { compute${prior} } from "../${tsPath(prior)}";`] : [];
  lines.push(`/** Compute the normalized result for unit ${i}. */`, `export function compute${i}(value: number): number {`, "  let result = value;");
  for (let j = 0; j < 25; j++) lines.push(`  result += ${j + i};`);
  lines.push("  if (result < 0) return 0;", i % 10 ? `  return compute${prior}(result);` : "  return result;", "}", `export class Processor${i} {`, "  run(value: number): number {", `    return compute${i}(value);`, "  }", "}");
  add(tsPath(i), lines);
}
for (let i = 0; i < 200; i++) {
  add(`python/unit${i}.py`, [ ...(i % 10 ? [`from unit${i - 1} import compute_py${i - 1}`] : []), `def compute_py${i}(value):`, '    """Normalize a Python input."""', "    result = value", ...Array.from({ length: 30 }, (_, j) => `    result += ${j + i}`), "    if result < 0:", "        return 0", i % 10 ? `    return compute_py${i - 1}(result)` : "    return result"]);
  add(`go/group${Math.floor(i / 10)}/unit${i}.go`, [`package group${Math.floor(i / 10)}`, `func ComputeGo${i}(value int) int {`, "  result := value", ...Array.from({ length: 30 }, (_, j) => `  result += ${j + i}`), "  if result < 0 { return 0 }", i % 10 ? `  return ComputeGo${i - 1}(result)` : "  return result", "}"]);
}
const failures: string[] = [];
function report(name: string, ms: number, target: number, samples = 1) {
  const limit = target * 2;
  console.log(`${name}: ${ms.toFixed(2)} ms${samples > 1 ? ` p50 (n=${samples})` : ""} · target ${target} ms · check < ${limit} ms${ms >= limit ? " FAIL" : " PASS"}`);
  if (ms >= limit) failures.push(name);
}
async function median(name: string, target: number, fn: (i: number) => unknown | Promise<unknown>, n = 21, prepare?: (i: number) => Promise<void>) {
  const times: number[] = [];
  for (let i = 0; i < n; i++) { await prepare?.(i); const start = performance.now(); await fn(i); times.push(performance.now() - start); }
  times.sort((a, b) => a - b);
  report(name, times[Math.floor(n / 2)]!, target, n);
}
function savings(name: string, raw: string[], compact: string[]) {
  const bytes = (items: string[]) => items.reduce((n, s) => n + Buffer.byteLength(s), 0);
  const tokens = (items: string[]) => items.reduce((n, s) => n + Math.ceil(s.length / 4), 0);
  const a = bytes(raw), b = bytes(compact);
  console.log(`${name}: ${a} → ${b} bytes · saved ${a - b} bytes (${(100 * (a - b) / a).toFixed(1)}%) · estimated tokens ${tokens(raw)} → ${tokens(compact)} (~4 chars/token)`);
}
try {
  await Promise.all([...files].map(([path, text]) => repo.write(path, text)));
  await repo.write("go.mod", "module bench.local/generated\n\ngo 1.23\n");
  await repo.commit("deterministic benchmark corpus", "2026-01-01T00:00:00Z");
  console.log(`machine: ${hostname()} · ${cpus()[0]?.model} · ${platform()}/${arch()} · Bun ${Bun.version}`);
  console.log("corpus: 2,000 source files · 100,000 lines · TS 1,600 / Python 200 / Go 200 · 160 TS test files · cross-file calls and classes");
  console.log("timings: core library over one graph handle; cold includes parsing, inserts, resolution and git; hook includes binary startup; no warmup samples discarded");
  const start = performance.now();
  const graph = openGraph(repo.root);
  try {
    const result = await indexRepo(graph);
    report("cold index", performance.now() - start, 4000);
    assert(result.files >= 2000 && result.symbols > 2000 && result.edges > 0, "benchmark corpus was not indexed");
    console.log(`graph: ${result.files} files · ${result.symbols} symbols · ${result.edges} edges`);
    await median("no-op refresh", 150, async () => { assert(!(await indexRepo(graph)).changed, "no-op changed epoch"); });
    await median("one-file edit → committed epoch", 25, async i => {
      const path = tsPath(0), epoch = graph.epoch();
      await repo.write(path, files.get(path)!.replace("result += 0;", `result += ${1000 + i};`));
      const result = await indexRepo(graph, { files: [path] });
      assert(result.changed && graph.epoch() === epoch + 1, "incremental edit not committed");
    });
    const targets = Array.from({ length: 20 }, (_, i) => `compute${i * 70}`);
    await median("find", 5, i => { assert(findSymbols(graph, targets[i % 20]!).length, "empty find"); });
    await median("outline", 5, i => { assert(outline(graph, tsPath((i % 20) * 70)), "empty outline"); });
    await median("show", 5, i => { assert(showSymbols(graph, [targets[i % 20]!]).blocks.length, "empty show"); });
    const getImpact = (target: string) => {
      const found = resolveTargets(graph, [target]);
      assert("symbols" in found, `missing target ${target}`);
      return impact(graph, found.symbols, 3);
    };
    await median("impact depth 3", 20, i => { getImpact(targets[i % 20]!); });
    await median("context 4k", 60, i => { assert(packContext(graph, targets[i % 20]!, { budget: 4000 }).symbols.length, "empty context"); });
    const raw: string[] = [], outlines: string[] = [];
    for (const path of files.keys()) {
      raw.push(await Bun.file(join(repo.root, path)).text());
      outlines.push(outline(graph, path)!.text);
    }
    savings("full files vs outlines (entire corpus)", raw, outlines);
    const naive: string[] = [], packed: string[] = [];
    for (let i = 0; i < targets.length; i++) {
      const target = targets[i]!;
      const callers = getImpact(target);
      const paths = new Set([tsPath(i * 70), ...callers.callers.map(c => c.path)]);
      naive.push((await Promise.all([...paths].sort().map(p => Bun.file(join(repo.root, p)).text()))).join("\n"));
      packed.push(packContext(graph, target, { budget: 4000 }).text);
    }
    savings("naive target + callers vs context (20 targets, depth 3, 4k budget)", naive, packed);
    const ledger = new SessionLedger(graph, "bench-replay");
    const without: string[] = [], withLedger: string[] = [];
    for (let i = 0; i < 30; i++) {
      const target = targets[i % 10]!;
      // Edit one previously delivered body midway through the replay.
      if (i === 15) {
        const path = tsPath(0);
        await repo.write(path, files.get(path)!.replace("result += 0;", "result += 9999;"));
        await indexRepo(graph, { files: [path] });
      }
      without.push(showSymbols(graph, [target]).blocks.map(b => b.text).join("\n"));
      const sent = showSymbols(graph, [target], { ledger });
      const expected = i < 10 ? "new" : i === 20 ? "changed" : "unchanged";
      assert(sent.blocks[0]?.ledger === expected, `ledger replay ${i}: expected ${expected}`);
      withLedger.push(sent.blocks.map(b => b.text).join("\n"));
    }
    savings("30-call show replay (10 targets, one body edit), without vs with ledger", without, withLedger);
  } finally { graph.close(); }
  await median("post-edit hook process start → exit", 150, async i => {
    const path = tsPath(0);
    await command([binary, "hook", "post-edit", "--root", repo.root], repo.root, JSON.stringify({ tool_name: "Edit", tool_input: { file_path: join(repo.root, path) } }));
  }, 9, async i => {
    const path = tsPath(0);
    await repo.write(path, files.get(path)!.replace("result += 0;", `result += ${2000 + i};`));
  });
  if (process.argv.includes("--check")) assert(failures.length === 0, `performance limits exceeded: ${failures.join(", ")}`);
} finally { await repo.cleanup(); }
