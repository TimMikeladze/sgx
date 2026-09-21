import { afterEach, expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { openGraph, type Graph } from "../db/graph.ts";
import { indexRepo } from "../index/indexer.ts";
import { renderSearch, searchText } from "../index/grep.ts";
import { copyFixture } from "../../test/helpers/repo.ts";
import { SessionLedger } from "./ledger.ts";
import { parseRange, SHOW_MAX_LINES, showSymbols } from "./show.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

/** The mini fixture plus one file long enough to be trimmed: a class of methods and a long function. */
async function open(): Promise<Graph> {
  const repo = await copyFixture();
  const method = (i: number) => `  step${i}(): number {\n${Array.from({ length: 6 }, (_, j) => `    const v${j} = ${i} + ${j};`).join("\n")}\n    return ${i};\n  }\n`;
  const long = Array.from({ length: 200 }, (_, i) => `  const line${i} = ${i}; // filler`).join("\n");
  await writeFile(
    join(repo.root, "src/long.ts"),
    `export class Pipeline {\n${Array.from({ length: 30 }, (_, i) => method(i)).join("\n")}}\n\nexport function sprawl(): number {\n${long}\n  const needle = "Unique Marker";\n  return line0;\n}\n`,
  );
  const graph = openGraph(repo.root);
  cleanups.push(async () => {
    graph.close();
    await repo.cleanup();
  });
  await indexRepo(graph);
  return graph;
}

test("a long body comes back trimmed and says how to get the rest; full, range and around override it", async () => {
  const graph = await open();

  // A class folds its methods to one line each, handles included.
  const cls = showSymbols(graph, ["src/long.ts#Pipeline"]).blocks[0]!;
  expect(cls.partial).toBe(true);
  expect(cls.text.split("\n")[0]).toContain("full=true for all");
  expect(cls.text).toMatch(/⋯ @\w+ method Pipeline\.step0 {2}:\d+-\d+ \(9 lines\)/);
  expect(cls.text).not.toContain("const v3 = 0 + 3");

  // A long function with nothing to fold is cut in the middle, and the cut names its range.
  const fn = showSymbols(graph, ["src/long.ts#sprawl"]).blocks[0]!;
  expect(fn.text.split("\n").length).toBeLessThanOrEqual(SHOW_MAX_LINES + 3);
  expect(fn.text).toMatch(/⋯ lines \d+-\d+ cut: range=\d+-\d+/);

  expect(showSymbols(graph, ["src/long.ts#sprawl"], { full: true }).blocks[0]!.partial).toBeUndefined();
  const range = showSymbols(graph, ["src/long.ts#sprawl"], { range: [340, 342] }).blocks[0]!;
  // `sprawl` opens on line 303, so its filler line N sits on file line 304 + N.
  expect(range.text.split("\n").slice(1)).toEqual(["340|   const line36 = 36; // filler", "341|   const line37 = 37; // filler", "342|   const line38 = 38; // filler"]);
  // Smart case: lower-case text matches either case.
  const around = showSymbols(graph, ["src/long.ts#sprawl"], { around: "unique marker" }).blocks[0]!;
  expect(around.text).toContain('const needle = "Unique Marker"');
  expect(around.text.split("\n").length).toBeLessThan(20);
  expect(showSymbols(graph, ["src/long.ts#sprawl"], { range: [1, 2] }).blocks[0]!.text).toContain("is outside this symbol");

  // Short bodies are untouched.
  expect(showSymbols(graph, ["src/auth/login.ts#validate"]).blocks[0]!.partial).toBeUndefined();
  expect(parseRange("40-80")).toEqual([40, 80]);
  expect(parseRange("12")).toEqual([12, 12]);
  expect(parseRange("80-40")).toBeNull();
});

test("a partial show is not recorded as held, so the full body still comes when asked", async () => {
  const graph = await open();
  const ledger = new SessionLedger(graph, "s1");
  expect(showSymbols(graph, ["src/long.ts#sprawl"], { ledger }).blocks[0]!.partial).toBe(true);
  const full = showSymbols(graph, ["src/long.ts#sprawl"], { ledger, full: true }).blocks[0]!;
  expect(full.ledger).toBe("new");
  expect(full.text).toContain("const line100 = 100");
  // Once the whole body is held, any view of it is a one-line reference.
  expect(showSymbols(graph, ["src/long.ts#sprawl"], { ledger, range: [340, 342] }).blocks[0]!.ledger).toBe("unchanged");
});

test("search finds any text, places each hit in its symbol, and caps what it prints", async () => {
  const graph = await open();
  const r = searchText(graph, "unique marker");
  expect(r.total).toBe(1);
  expect(r.hits[0]).toMatchObject({ path: "src/long.ts", text: 'const needle = "Unique Marker";', symbol: { name: "sprawl", kind: "function" } });
  // Capitals make it case-sensitive; /…/ is a regular expression; paths scope it.
  expect(searchText(graph, "UNIQUE MARKER").total).toBe(0);
  expect(searchText(graph, "/line1\\d\\d =/").total).toBe(100);
  expect(searchText(graph, "filler", { paths: ["src/auth"] }).total).toBe(0);
  expect(searchText(graph, "/(/").error).toContain("bad regular expression");

  // 200 hits in one function: the limit holds the list, and one symbol prints only a few lines.
  const many = searchText(graph, "filler", { limit: 30 });
  expect(many.total).toBe(200);
  expect(many.hits).toHaveLength(30);
  const text = renderSearch(many);
  expect(text.split("\n")[0]).toBe('search "filler" · 200 hits in 1 file (first 30; narrow with paths)');
  expect(text).toContain("+26 more here");

  // Few symbols hit: a short one comes back whole, hit marked, so no `show` is needed; a long one does not.
  const one = searchText(graph, "v3 = 7 + 3");
  expect(Object.keys(one.bodies ?? {})).toHaveLength(1);
  const shown = renderSearch(one);
  expect(shown).toContain("return 7;");
  expect(shown).toMatch(/> +\d+  +const v3 = 7 \+ 3;/);
  expect(searchText(graph, "unique marker").bodies).toBeUndefined();

  // grep's own switches, for a rewritten grep: exact case, any case, whole words, basename globs.
  expect(searchText(graph, "unique marker", { caseSensitive: true }).total).toBe(0);
  expect(searchText(graph, "UNIQUE MARKER", { caseSensitive: false }).total).toBe(1);
  expect(searchText(graph, "/uNiQuE/", { caseSensitive: false }).total).toBe(1);
  // `line1` alone is one declaration; as a substring it is also line10–line199.
  expect(searchText(graph, "line1 =", { word: true }).total).toBe(1);
  expect(searchText(graph, "line1 =").total).toBe(1);
  expect(searchText(graph, "line1", { word: true }).total).toBe(1);
  expect(searchText(graph, "line1").total).toBeGreaterThan(100);
  expect(searchText(graph, "Unique Marker", { include: ["*.py"] }).total).toBe(0);
  expect(searchText(graph, "Unique Marker", { include: ["*.py", "*.ts"] }).total).toBe(1);
});
