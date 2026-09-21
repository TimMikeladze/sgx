import { afterEach, beforeEach, expect, test } from "bun:test";
import { realpathSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { guard } from "../claude/guard.ts";
import { openGraph, type Graph } from "../db/graph.ts";
import { indexRepo } from "../index/indexer.ts";
import { copyFixture, type TempRepo } from "../../test/helpers/repo.ts";
import { outlineReach, searchReach, showReach } from "./reach.ts";
import { addRepo, openRegistry } from "./registry.ts";
import { partition } from "./sibling.ts";

let home = "";
const cleanups: (() => Promise<void> | void)[] = [];
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "sgx-home-"));
  process.env.SGX_HOME = home;
});
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
  delete process.env.SGX_HOME;
  await rm(home, { recursive: true, force: true });
});

/** Two indexed copies of the mini fixture: `here`, and `other` registered as its sibling. */
async function pair(register = true): Promise<{ here: Graph; other: TempRepo }> {
  const a = await copyFixture();
  const b = await copyFixture();
  const here = openGraph(a.root);
  const there = openGraph(b.root);
  await indexRepo(here);
  await indexRepo(there);
  there.close();
  cleanups.push(() => a.cleanup(), () => b.cleanup(), () => here.close());
  if (register) {
    const reg = openRegistry();
    addRepo(reg, { root: b.root, slug: "other" });
    reg.close();
  }
  return { here, other: b };
}

test("outline, search and show answer a sibling's path from its own graph", async () => {
  const { here, other } = await pair();
  const out = outlineReach(here, [join(other.root, "src/auth/login.ts")]);
  expect(out.missing).toEqual([]);
  expect(out.text).toMatch(/^repo other · .*\nsrc\/auth\/login\.ts · \d+ lines/);

  const hits = searchReach(here, "invalid user", { paths: [join(other.root, "src")] });
  expect(hits.total).toBe(1);
  expect(hits.text).toContain("repo other");
  expect(hits.text).toContain('throw new Error("invalid user")');

  const shown = showReach(here, [`${join(other.root, "src/auth/login.ts")}#login`]);
  expect(shown.errors).toEqual([]);
  expect(shown.blocks[0]!.text).toContain("export function login(");
});

test("an unregistered path outside the repository stays outside", async () => {
  const { here, other } = await pair(false);
  expect(partition(here.root, [join(other.root, "src")]).outside).toEqual([join(other.root, "src")]);
  expect(outlineReach(here, [join(other.root, "src")]).missing).toHaveLength(1);
});

test("the guard redirects a read of a registered sibling, and leaves an unregistered one alone", async () => {
  const { here, other } = await pair();
  const cat = guard(here.root, { kind: "search", pattern: "login", path: join(other.root, "src") }, { mode: "deny" });
  expect(cat.action).toBe("deny");
  expect(cat.reason).toContain(`search login ${join(realpathSync(other.root), "src")} (any text`);

  const reg = openRegistry();
  reg.db.exec("DELETE FROM repos");
  reg.close();
  expect(guard(here.root, { kind: "search", pattern: "login", path: join(other.root, "src") }, { mode: "deny" }).action).toBe("allow");
});
