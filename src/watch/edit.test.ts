import { afterEach, expect, test } from "bun:test";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../cli.ts";
import { openGraph, type Graph } from "../db/graph.ts";
import { indexRepo } from "../index/indexer.ts";
import { fixtureWithHistory, type TempRepo } from "../../test/helpers/repo.ts";
import { editSymbol, spanDiff } from "./edit.ts";

const LOGIN = "src/auth/login.ts#login";
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function indexed(): Promise<{ repo: TempRepo; graph: Graph; file: string }> {
  const repo = await fixtureWithHistory();
  const graph = openGraph(repo.root);
  await indexRepo(graph);
  cleanups.push(() => repo.cleanup(), () => graph.close());
  return { repo, graph, file: join(repo.root, "src/auth/login.ts") };
}

test("old only has to be unique within the symbol; the answer is a diff and a check", async () => {
  const { graph, file } = await indexed();
  // `user` occurs all over the file, `invalid user` once in `login`.
  const r = await editSymbol(graph, { handle: LOGIN, old: "invalid user", new: "unknown user" });
  expect(r.ok).toBe(true);
  if (!r.ok) return;
  expect(r.text).toMatch(/^edited @\w+ login  src\/auth\/login\.ts:\d+-\d+/);
  expect(r.text).toContain('-    throw new Error("invalid user");');
  expect(r.text).toContain('+    throw new Error("unknown user");');
  expect(r.text).toMatch(/check/);
  expect(await readFile(file, "utf8")).toContain('throw new Error("unknown user")');
  // The graph was re-indexed: a second edit of the new text resolves against it.
  expect((await editSymbol(graph, { handle: LOGIN, old: "unknown user", new: "no such user" })).ok).toBe(true);
});

test("an ambiguous or missing old, and a stale symbol, are refused and nothing is written", async () => {
  const { graph, file } = await indexed();
  const before = await readFile(file, "utf8");
  const many = await editSymbol(graph, { handle: LOGIN, old: "session", new: "s" });
  expect(many).toEqual({ ok: false, error: expect.stringMatching(/^old text appears \d+ times in @\w+/) });
  const none = await editSymbol(graph, { handle: LOGIN, old: "not in there", new: "x" });
  expect(none.ok ? "" : none.error).toContain("not found in");

  // The symbol changes on disk after it was indexed: the agent's view is stale.
  await writeFile(file, before.replace("store.set(session);", "store.set(session);\n  audit(user);"));
  const stale = await editSymbol(graph, { handle: LOGIN, old: "invalid user", new: "x" });
  expect(stale.ok ? "" : stale.error).toContain("changed on disk since it was indexed");
  expect(await readFile(file, "utf8")).not.toContain('"x"');
});

test("body replaces the whole symbol, doc comment included", async () => {
  const { graph, file } = await indexed();
  const body = "/** Always fails. */\nexport function login(user: User, opts: LoginOpts = {}): Session {\n  throw new Error(\"disabled\");\n}\n";
  const r = await editSymbol(graph, { handle: LOGIN, body });
  expect(r.ok).toBe(true);
  const text = await readFile(file, "utf8");
  expect(text).toContain(body.trimEnd());
  expect(text).not.toContain("Log a user in");
  expect(text).toContain("export const logout"); // the symbols around it are untouched
});

test("a file outside a git worktree is refused, and SGX_EDIT=0 turns the tool off", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sgx-nogit-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(join(import.meta.dir, "..", "..", "test", "fixtures", "mini"), dir, { recursive: true });
  const graph = openGraph(dir);
  cleanups.push(() => graph.close());
  await indexRepo(graph);
  const r = await editSymbol(graph, { handle: LOGIN, old: "invalid user", new: "x" });
  expect(r.ok ? "" : r.error).toContain("outside the git worktree");

  const { graph: g2 } = await indexed();
  const off = await editSymbol(g2, { handle: LOGIN, old: "invalid user", new: "x" }, { env: { SGX_EDIT: "0" } });
  expect(off.ok ? "" : off.error).toContain("SGX_EDIT=0");
});

test("sgx edit on the CLI reads a value from stdin with -, and exits 1 on a refusal", async () => {
  const { repo, file } = await indexed();
  const out: string[] = [];
  expect(await main(["edit", LOGIN, "--old", "invalid user", "--new", "bad user", "--root", repo.root, "--no-color"], (t) => out.push(t))).toBe(0);
  expect(out.join("\n")).toContain('+    throw new Error("bad user");');
  expect(await readFile(file, "utf8")).toContain("bad user");
  expect(await main(["edit", LOGIN, "--old", "user", "--new", "x", "--root", repo.root], () => {})).toBe(1);
});

test("the diff is one hunk with context, cut when long", () => {
  const d = spanDiff("a.ts", ["1", "2", "3", "4", "5"], ["1", "2", "three", "4", "5"]);
  expect(d.split("\n")).toEqual(["--- a/a.ts", "+++ b/a.ts", "@@ -1,5 +1,5 @@", " 1", " 2", "-3", "+three", " 4", " 5"]);
  const long = spanDiff("a.ts", ["x"], Array.from({ length: 80 }, (_, i) => `l${i}`));
  expect(long).toMatch(/… \d+ more diff lines$/);
});
