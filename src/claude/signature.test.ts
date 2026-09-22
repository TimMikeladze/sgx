import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import { openGraph, type Graph } from "../db/graph.ts";
import { indexRepo } from "../index/indexer.ts";
import { fixtureWithHistory, type TempRepo } from "../../test/helpers/repo.ts";
import { preEditBrief } from "./brief.ts";
import { requiresOf, splitTop } from "./signature.ts";

const repos: TempRepo[] = [];
afterEach(async () => {
  while (repos.length) await repos.pop()!.cleanup();
});

async function indexed(): Promise<{ repo: TempRepo; graph: Graph }> {
  const repo = await fixtureWithHistory();
  repos.push(repo);
  const graph = openGraph(repo.root);
  await indexRepo(graph);
  return { repo, graph };
}

test("what a declaration requires: positional parameters, options-object keys, exports", () => {
  expect(splitTop("a, { b, c }: { b: T; c?: U }, ...rest")).toEqual(["a", "{ b, c }: { b: T; c?: U }", "...rest"]);
  const fn = requiresOf("export function login(user: User, opts: LoginOpts = {}): Session {}", "login")!;
  expect(fn.positional).toBe(1);
  expect(fn.total).toBe(2);
  expect(fn.exported).toBe(true);
  const obj = requiresOf("export const sanitize = ({ fields, payload, where }: { fields: F[]\n  payload: P\n  where?: W }) => {}", "sanitize")!;
  expect([...obj.keys.get(0)!].sort()).toEqual(["fields", "payload"]);
  expect(obj.positional).toBe(1);
  const plain = requiresOf("const helper = (a, b) => a + b", "helper")!;
  expect(plain.exported).toBe(false);
  expect(requiresOf("const x = 1", "login")).toBeNull();
});

test("an edit that adds a required parameter names the call sites that no longer fit; one that does not stays quiet", async () => {
  const { repo, graph } = await indexed();
  const path = join(repo.root, "src/auth/login.ts");
  const edit = (newString: string) => preEditBrief(repo.root, graph, { session: "s1", path, oldString: "export function login(user: User, opts: LoginOpts = {}): Session {", newString });

  // `opts` becomes required: both callers pass one argument.
  const text = edit("export function login(user: User, opts: LoginOpts): Session {");
  expect(text).toContain("signature: login(user: User, opts: LoginOpts = {}) → login(user: User, opts: LoginOpts)");
  expect(text).toContain("call sites that no longer fit (2 of 2):");
  expect(text).toMatch(/src\/cli\.ts:\d+ 1 argument, 2 required/);
  expect(text).toMatch(/tests\/login\.ts:\d+ 1 argument, 2 required/);

  // A change to the body alone, or a widening, says nothing about callers — and the brief itself
  // was already given this session, so the second call carries only the signature lines or nothing.
  expect(preEditBrief(repo.root, graph, { session: "s1", path, oldString: 'throw new Error("invalid user")', newString: 'throw new Error("bad user")' })).toBe("");
  expect(edit("export function login(user: User, opts: LoginOpts = {}, extra?: number): Session {")).toBe("");

  // Removing the export breaks every caller.
  const removed = edit("function login(user: User, opts: LoginOpts = {}): Session {");
  expect(removed).toContain("→ login removed");
  expect(removed).toContain("calls a declaration the edit removes");
  graph.close();
});
