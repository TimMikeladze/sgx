import { afterEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { git, gitHead, gitListFiles, gitOk, gitSync, gitToplevel } from "./git.ts";
import { copyFixture, fixtureWithHistory, type TempRepo } from "../../test/helpers/repo.ts";

const repos: TempRepo[] = [];
afterEach(async () => {
  while (repos.length) await repos.pop()!.cleanup();
});

test("builds multi-commit history in a temp copy of the fixture and removes it", async () => {
  const repo = await fixtureWithHistory();
  repos.push(repo);
  const log = (await repo.git("log", "--format=%s")).trim().split("\n");
  expect(log).toEqual(["format note", "auth tweak 3", "auth tweak 2", "auth tweak 1", "initial import"]);
  expect(await gitHead(repo.root)).toMatch(/^[0-9a-f]{40}$/);
  expect(await gitToplevel(repo.root)).toBeTruthy();

  const files = await gitListFiles(repo.root);
  expect(files).toContain("src/auth/login.ts");
  expect(files).toContain("py/app/service_test.py");
  expect(files).toContain("go/greeter/greeter_test.go");
  expect(files).toContain("tests/login.ts");

  const authors = (await repo.git("log", "--format=%an <%ae>")).trim().split("\n");
  expect(new Set(authors)).toEqual(new Set(["Test Author <author@example.com>"]));

  await repo.cleanup();
  expect(existsSync(repo.root)).toBe(false);
});

test("git helper takes an argument array (no shell interpretation)", async () => {
  const repo = await copyFixture();
  repos.push(repo);
  const r = await git(repo.root, ["log", "--format=%s; echo pwned"]);
  expect(r.code).not.toBe(0); // no commits yet
  expect(r.stdout).not.toContain("pwned\npwned");
  await expect(gitOk(repo.root, ["rev-parse", "--verify", "nope"])).rejects.toThrow("failed");
  expect(gitSync(repo.root, ["rev-parse", "--is-inside-work-tree"]).stdout.trim()).toBe("true");
  expect(await gitHead(repo.root)).toBeUndefined();
});
