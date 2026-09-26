import { afterAll, beforeAll, expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { main } from "../cli.ts";
import { openGraph, type Graph } from "../db/graph.ts";
import { indexRepo } from "../index/indexer.ts";
import { estimateTokens } from "../render/tokens.ts";
import { fixtureWithHistory, type TempRepo } from "../../test/helpers/repo.ts";
import { buildCsr, getCsr, pageRank } from "./csr.ts";
import { packContext } from "./pack.ts";
import { findSeeds, scoreTerms, terms } from "./seeds.ts";

let repo: TempRepo;
let graph: Graph;

beforeAll(async () => {
  repo = await fixtureWithHistory();
  graph = openGraph(repo.root);
  await indexRepo(graph);
});
afterAll(async () => {
  graph.close();
  await repo.cleanup();
});

const idOf = (path: string, qualname: string) =>
  graph.db.query<{ id: number }, [string, string]>("SELECT s.id FROM symbols s JOIN files f ON f.id = s.file_id WHERE f.path = ? AND s.qualname = ?").get(path, qualname)!.id;

const BUDGETS = [30, 60, 100, 150, 250, 400, 800, 1600, 4000];

test("CSR: rows are normalised, cached per epoch, and PageRank is a distribution led by its seed", () => {
  const csr = getCsr(graph);
  expect(getCsr(graph)).toBe(csr);
  expect(csr.rowPtr.length).toBe(csr.n + 1);
  for (let i = 0; i < csr.n; i++) {
    if (csr.rowPtr[i] === csr.rowPtr[i + 1]) continue;
    let sum = 0;
    for (let k = csr.rowPtr[i]!; k < csr.rowPtr[i + 1]!; k++) sum += csr.w[k]!;
    expect(sum).toBeCloseTo(1, 5);
  }
  const uniform = pageRank(csr);
  expect(uniform.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 6);
  const seed = csr.index[idOf("src/util/format.ts", "formatName")]!;
  const ranked = pageRank(csr, new Map([[seed, 1]]));
  expect(ranked.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 6);
  const best = ranked.reduce((bi, x, i) => (x > ranked[bi]! ? i : bi), 0);
  expect(best).toBe(seed);
  // login calls formatName, so it outranks an unrelated symbol.
  expect(ranked[csr.index[idOf("src/auth/login.ts", "login")]!]!).toBeGreaterThan(ranked[csr.index[idOf("go/greeter/greeter.go", "New")]!]!);
  // Deterministic: a rebuilt CSR gives identical ranks.
  expect(Array.from(pageRank(buildCsr(graph), new Map([[seed, 1]])))).toEqual(Array.from(ranked));
});

test("seeds: explicit handles, path#name and file paths outweigh FTS hits; the working set weighs 0.6", async () => {
  const login = idOf("src/auth/login.ts", "login");
  const s = findSeeds(graph, "look at @twtp1 and src/util/format.ts#unusedHelper, then core/a.ts");
  expect(s.weights.get(login)).toBe(1);
  expect(s.weights.get(idOf("src/util/format.ts", "unusedHelper"))).toBe(1);
  expect(s.weights.get(idOf("src/core/a.ts", "ping"))).toBe(1);
  expect(s.explicit.has(login)).toBe(true);
  const fts = findSeeds(graph, "how does formatName work");
  expect(fts.weights.get(idOf("src/util/format.ts", "formatName"))).toBeCloseTo(0.4, 6);
  expect(fts.explicit.size).toBe(0);
  // A working-tree edit seeds its symbols.
  await writeFile(join(repo.root, "src/util/format.ts"), `${await Bun.file(join(repo.root, "src/util/format.ts")).text()}\n// wip\n`);
  try {
    const ws = findSeeds(graph, "unrelated words", { workingSet: true });
    expect(ws.weights.get(idOf("src/util/format.ts", "formatName"))).toBe(0.6);
    expect(findSeeds(graph, "unrelated words").weights.size).toBe(0);
  } finally {
    await repo.git("checkout", "--", "src/util/format.ts");
  }
});

test("context never exceeds the requested token budget estimate", () => {
  for (const task of ["fix login retries in src/auth/login.ts", "@atvdc", "nothing matches zzzqqq", "what does formatName do"]) {
    for (const budget of BUDGETS) {
      const r = packContext(graph, task, { budget });
      expect(r.tokens).toBeLessThanOrEqual(budget);
      expect(estimateTokens(r.text)).toBe(r.tokens);
      expect(r.text.length).toBeLessThanOrEqual(budget * 4);
      expect(r.text.startsWith(`context · ~${r.tokens.toLocaleString("en-US")}/${budget.toLocaleString("en-US")} tok · `)).toBe(true);
    }
  }
});

test("higher budgets upgrade the seed's fidelity first and never lower it", () => {
  const login = "@twtp1";
  const levels: number[] = [];
  for (const budget of BUDGETS) {
    const r = packContext(graph, login, { budget });
    const seed = r.symbols.find((s) => s.handle === login);
    if (seed) {
      levels.push(seed.level);
      // Seeds first: nobody else is shown at a higher fidelity than the seed.
      for (const s of r.symbols) expect(s.level).toBeLessThanOrEqual(seed.level);
    } else {
      expect(levels.length).toBe(0); // only the smallest budgets can leave the seed out
    }
  }
  expect(levels.length).toBeGreaterThan(4);
  for (let i = 1; i < levels.length; i++) expect(levels[i]!).toBeGreaterThanOrEqual(levels[i - 1]!);
  expect(levels[0]!).toBeLessThan(2);
  expect(levels[levels.length - 1]).toBe(3);
});

test("a small budget keeps the seed at L1 with neighbours at L0/L1; a large one puts its source at L3", () => {
  const small = packContext(graph, "@twtp1", { budget: 60 });
  expect(small.text).toBe(
    [
      "context · ~46/60 tok · 2 symbols in 2 files · epoch 1",
      "",
      "src/auth/login.ts",
      "@twtp1 fn login(user: User, opts: LoginOpts = {}): Session  :17",
      "",
      "src/auth/types.ts",
      "@rxqer interface User  :1",
    ].join("\n"),
  );
  const big = packContext(graph, "@twtp1", { budget: 300 });
  expect(big.text).toContain("@twtp1 fn login  :14-25\n/**\n * Log a user in and remember the session.\n */\nexport function login(");
  expect(big.symbols.find((s) => s.handle === "@twtp1")).toMatchObject({ level: 3, seed: true, score: 1 });
});

test("output is grouped by file in path order, symbols in line order, with a footer of dropped handles", () => {
  const r = packContext(graph, "@atvdc", { budget: 200 });
  const paths = r.symbols.map((s) => s.path);
  expect(paths).toEqual([...paths].sort());
  const login = packContext(graph, "fix login retries in src/auth/login.ts", { budget: 300 });
  for (const path of new Set(login.symbols.map((s) => s.path))) {
    const inFile = login.symbols.filter((s) => s.path === path).map((s) => s.line);
    expect(inFile).toEqual([...inFile].sort((a, b) => a - b));
  }
  expect(r.dropped.length).toBeGreaterThan(0);
  expect(r.dropped.length).toBeLessThanOrEqual(10);
  expect(r.text).toMatch(/\nnot shown \(\d+\): @\w{5} \d\.\d\d/);
  expect(r.text.split("\n").at(-1)).toEndWith("— expand: sgx show <handle>");
  // Members shown inside their class outline are not repeated as separate entries.
  for (const budget of [100, 150, 250, 400, 4000]) {
    expect((packContext(graph, "@atvdc", { budget }).text.match(/@rtj1r/g) ?? []).length).toBeLessThanOrEqual(1);
  }
});

test("notes on included symbols ride along", () => {
  const sym = graph.db.query<{ handle: string; body_hash: string }, []>("SELECT handle, body_hash FROM symbols WHERE qualname = 'validate'").get()!;
  graph.db.query("INSERT INTO notes (handle, text, author, created_ts, body_hash_at) VALUES (?, 'keep the id check', '', 0, ?)").run(sym.handle, sym.body_hash);
  try {
    const r = packContext(graph, "@twtp1", { budget: 300 });
    expect(r.text).toContain("  note: keep the id check");
    expect(r.tokens).toBeLessThanOrEqual(300);
  } finally {
    graph.db.query("DELETE FROM notes").run();
  }
});

test("deterministic: same epoch, same bytes, including in a fresh index of the same tree", async () => {
  const task = "fix login retries in src/auth/login.ts";
  const a = packContext(graph, task, { budget: 700 });
  expect(packContext(graph, task, { budget: 700 }).text).toBe(a.text);
  const other = await fixtureWithHistory();
  const g2 = openGraph(other.root);
  try {
    await indexRepo(g2);
    expect(packContext(g2, task, { budget: 700 }).text).toBe(a.text);
  } finally {
    g2.close();
    await other.cleanup();
  }
});

test("with no seeds the pack falls back to global rank; an empty match still yields a header", () => {
  const r = packContext(graph, "zzzqqq", { budget: 300 });
  expect(r.symbols.length).toBeGreaterThan(0);
  expect(r.symbols.every((s) => !s.seed)).toBe(true);
  const tiny = packContext(graph, "zzzqqq", { budget: 3 });
  expect(tiny.tokens).toBeLessThanOrEqual(3);
});

test("config keys are background: the packer skips them unless the task names one", () => {
  const isKey = (path: string) => path.endsWith(".json") || path.endsWith(".yml");

  // "login" is code, and `package.json`'s `scripts`/`dependencies` keys must not crowd it out: a
  // JSON key is structure, not behaviour.
  const loose = packContext(graph, "login scripts and dependencies", { budget: 1500 });
  expect(loose.symbols.length).toBeGreaterThan(0);
  expect(loose.symbols.some((s) => isKey(s.path))).toBe(false);
  expect(loose.symbols.some((s) => s.path === "src/auth/login.ts")).toBe(true);

  // Demotion, not a ban: a question with nothing but keys to answer it still gets them.
  const onlyKeys = packContext(graph, "compilerOptions paths", { budget: 600 });
  expect(onlyKeys.symbols.some((s) => isKey(s.path))).toBe(true);

  // Naming one by handle is a request, and a request is always honoured.
  const handle = graph.db
    .query<{ handle: string }, []>("SELECT s.handle FROM symbols s JOIN files f ON f.id = s.file_id WHERE f.path = 'package.json' AND s.qualname = 'scripts'")
    .get()!.handle;
  const named = packContext(graph, "scripts", { budget: 1500, seeds: [handle] });
  expect(named.symbols.some((s) => s.handle === handle)).toBe(true);
});

test("`code` drops documentation: a brief for an agent that edits gets functions, not headings", () => {
  // The fixture's README describes the repository, so its section ranks for a task worded this way.
  const prose = packContext(graph, "mini fixture repository known facts", { budget: 1200 });
  expect(prose.symbols.some((s) => s.path.endsWith(".md"))).toBe(true);

  // With code beside it, the document loses; with nothing else to say, it is still better than an
  // empty pack — the same demotion the packer already applies to config keys.
  const mixed = packContext(graph, "mini fixture: login and validate, known facts", { budget: 1200, code: true });
  expect(mixed.symbols.length).toBeGreaterThan(0);
  expect(mixed.symbols.some((s) => s.path.endsWith(".md"))).toBe(false);
  expect(mixed.symbols.some((s) => s.path === "src/auth/login.ts")).toBe(true);

  const onlyProse = packContext(graph, "mini fixture repository known facts", { budget: 1200, code: true });
  expect(onlyProse.symbols.some((s) => s.path.endsWith(".md"))).toBe(true);
});

test("sgx context: text and --json, --budget validation, --working-set", async () => {
  const out: string[] = [];
  expect(await main(["context", "fix login retries", "--budget", "200", "--root", repo.root], (t) => out.push(t))).toBe(0);
  expect(out[0]!.split("\n")[0]).toMatch(/^context · ~\d+\/200 tok · \d+ symbols? in \d+ files? · epoch 1$/);
  out.length = 0;
  expect(await main(["context", "@twtp1", "--budget", "100", "--json", "--root", repo.root], (t) => out.push(t))).toBe(0);
  const json = JSON.parse(out[0]!);
  expect(json.budget).toBe(100);
  expect(json.tokens).toBeLessThanOrEqual(100);
  expect(json.symbols[0]).toHaveProperty("handle");
  const errors: string[] = [];
  const orig = console.error;
  console.error = (...x: unknown[]) => void errors.push(x.join(" "));
  try {
    expect(await main(["context", "x", "--budget", "0", "--root", repo.root])).toBe(2);
    expect(await main(["context", "--root", repo.root])).toBe(2);
    expect(await main(["context", "   ", "--root", repo.root])).toBe(2);
  } finally {
    console.error = orig;
  }
  expect(errors[0]).toContain("--budget needs an integer");
  out.length = 0;
  expect(await main(["context", "anything", "--working-set", "--no-refresh", "--root", repo.root], (t) => out.push(t))).toBe(0);
});

const levelOf = (r: ReturnType<typeof packContext>, path: string, qualname: string) => {
  const handle = graph.db.query<{ handle: string }, [string, string]>("SELECT s.handle FROM symbols s JOIN files f ON f.id = s.file_id WHERE f.path = ? AND s.qualname = ?").get(path, qualname)!.handle;
  return r.symbols.find((x) => x.handle === handle)?.level;
};

test("seed terms: identifiers split on camelCase, snake_case and dots; stopwords and short words drop out", () => {
  expect(terms("resolveImport")).toEqual(["resolv", "import"]);
  expect(terms("make_person.greetAll")).toEqual(["person", "greet"]);
  expect(terms("how does the HTTPServer handle bindings")).toEqual(["http", "server", "handl", "bind"]);
});

test("seed scoring: rare terms outweigh generic ones and multi-term matches beat single hits", () => {
  const top = (task: string) => scoreTerms(graph, task).map((h) => graph.db.query<{ qualname: string }, [number]>("SELECT qualname FROM symbols WHERE id = ?").get(h.id)!.qualname);
  // `validate` names one symbol; `user` is in several.
  expect(top("validate the user")[0]).toBe("validate");
  // Both terms in one name beat either term alone.
  expect(top("session store")[0]).toBe("SessionStore");
  expect(top("zzzqqq nothing")).toEqual([]);
  // Words in the task that are stopwords contribute nothing.
  expect(scoreTerms(graph, "how does the what")).toEqual([]);
  // A compound word naming a symbol exactly wins even against symbols matching its parts.
  expect(top("formatname")[0]).toBe("formatName");
});

test("login validation question: login and validate come back at L3, the generic 'handle' does not seed", () => {
  const r = packContext(graph, "how does login validation work", { budget: 600 });
  expect(levelOf(r, "src/auth/login.ts", "login")).toBe(3);
  expect(levelOf(r, "src/auth/login.ts", "validate")).toBe(3);
  expect(r.tokens).toBeLessThanOrEqual(600);
  const ids = new Set(findSeeds(graph, "how do we handle data").weights.keys());
  expect(ids.size).toBeLessThanOrEqual(2);
});

test("more pinned cases on the fixture: depth first, seeds at L3", () => {
  expect(levelOf(packContext(graph, "ping and pong recursion between core a and b", { budget: 500 }), "src/core/a.ts", "ping")).toBe(3);
  const py = packContext(graph, "how does greet_all build greetings for a list of names in python", { budget: 800 });
  expect(levelOf(py, "py/app/service.py", "greet_all")).toBe(3);
  expect(levelOf(py, "py/app/service.py", "make_person")).toBeGreaterThanOrEqual(2);
  const go = packContext(graph, "the Go Greeter type and its Greet method", { budget: 700 });
  expect(levelOf(go, "go/greeter/greeter.go", "Greeter.Greet")).toBe(3);
});

test("L0 name lines take at most a quarter of the budget, and the best seed is at L3 before others get L1+", () => {
  for (const budget of [300, 800, 1600]) {
    const r = packContext(graph, "zzzqqq", { budget });
    const l0 = new Set(r.symbols.filter((s) => s.level === 0).map((s) => s.handle));
    const chars = r.text.split("\n").filter((line) => l0.has(line.split(" ")[0]!)).reduce((n, line) => n + line.length + 1, 0);
    expect(chars).toBeLessThanOrEqual(budget * 4 * 0.25);
  }
  const r = packContext(graph, "how does login validation work", { budget: 300 });
  const top = r.symbols.filter((s) => s.seed).sort((a, b) => b.score - a.score || b.level - a.level)[0]!;
  expect(top.level).toBe(3);
});
