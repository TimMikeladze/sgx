import { afterAll, beforeAll, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { openGraph } from "../db/graph.ts";
import { indexRepo } from "../index/indexer.ts";
import { copyFixture, type TempRepo } from "../../test/helpers/repo.ts";
import { shimEnv, SHIM_LOG, unshimmed, writeShims } from "./shims.ts";

let repo: TempRepo;
beforeAll(async () => {
  repo = await copyFixture();
  const graph = openGraph(repo.root);
  await indexRepo(graph);
  graph.close();
  writeShims(repo.root, [process.execPath, join(import.meta.dir, "..", "cli.ts")]);
});
afterAll(() => repo.cleanup());

/** Run a line in `sh`, as a hookless agent's shell would, behind the shims or not. */
function sh(line: string, agent: boolean, stdin: "pipe" | "ignore" = "ignore") {
  const env = { ...process.env, ...shimEnv(repo.root), SGX_AGENT: agent ? "1" : "0", SGX_GUARD: "deny" };
  const r = Bun.spawnSync(["sh", "-c", line], { cwd: repo.root, env, stdin, stdout: "pipe", stderr: "pipe" });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}

test("under SGX_AGENT=1 a grep of indexed code is denied with the redirect; the real binary never runs", () => {
  const r = sh("grep -n login src/auth/login.ts", true);
  expect(r.code).toBe(2);
  expect(r.out).toBe("");
  expect(r.err).toContain("sgx guard: sgx indexes this code: use its search login");
  const log = readFileSync(join(repo.root, SHIM_LOG), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  expect(log.at(-1)).toMatchObject({ verb: "grep", command: "grep -n login src/auth/login.ts", action: "deny" });
});

test("allowed calls, pipe filters and the user's own shell run the real binary", () => {
  expect(sh("grep -c login src/auth/login.ts", false)).toMatchObject({ code: 0, out: "1\n" }); // SGX_AGENT unset: pass-through
  expect(sh("cat README.md", true)).toMatchObject({ code: 0 }); // a short document
  expect(sh("git log --oneline -1 >/dev/null; echo login | grep -c login", true)).toMatchObject({ code: 0, out: "1\n" }); // a filter over a pipe
  expect(sh("find src -name '*.orig' -exec rm {} \\;", true).code).toBe(0); // work
  expect(sh("ls /", true).code).toBe(0); // outside the repository
});

test("the harness's own processes run with the shims taken out", () => {
  const env = unshimmed({ ...shimEnv(repo.root, { PATH: "/usr/bin:/bin" }), HOME: "/h" });
  expect(env).toEqual({ PATH: "/usr/bin:/bin", HOME: "/h" });
});
