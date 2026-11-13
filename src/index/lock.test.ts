import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fixtureWithHistory, type TempRepo } from "../../test/helpers/repo.ts";
import { IndexBusyError, withIndexLock } from "./lock.ts";

const CLI = join(import.meta.dir, "..", "cli.ts");
const repos: TempRepo[] = [];
afterEach(async () => {
  while (repos.length) await repos.pop()!.cleanup();
});

test("commands started together on a cold checkout all answer, with the same answer", async () => {
  const repo = await fixtureWithHistory();
  repos.push(repo);
  const runs = await Promise.all(
    Array.from({ length: 6 }, (_, i) => {
      const proc = Bun.spawn(["bun", CLI, ...(i % 2 ? ["symbols", "src/auth/login.ts"] : ["brief", "src/auth/login.ts"]), "--json"], { cwd: repo.root, stdout: "pipe", stderr: "pipe" });
      return Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    }),
  );
  for (const [code, , stderr] of runs) expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
  expect(new Set(runs.filter((_, i) => i % 2 === 0).map((r) => r[1])).size).toBe(1);
  expect(new Set(runs.filter((_, i) => i % 2 === 1).map((r) => r[1])).size).toBe(1);
  expect(existsSync(join(repo.root, ".sgx", "index.lock"))).toBe(false);
}, 60_000);

test("a lock left by a dead process is taken over; a live one makes a no-wait caller give up", async () => {
  const repo = await fixtureWithHistory();
  repos.push(repo);
  mkdirSync(join(repo.root, ".sgx"), { recursive: true });
  const lock = join(repo.root, ".sgx", "index.lock");
  // Spawn and reap a process so its pid is known to be gone.
  const dead = Bun.spawn(["true"]);
  await dead.exited;
  writeFileSync(lock, String(dead.pid));
  expect(await withIndexLock(repo.root, async () => "ran", 2000)).toBe("ran");
  expect(existsSync(lock)).toBe(false);

  writeFileSync(lock, String(process.ppid));
  await expect(withIndexLock(repo.root, async () => "ran", 0)).rejects.toBeInstanceOf(IndexBusyError);
});
