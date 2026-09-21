import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { forgetFxTrust, NO_EFFORT, TIER_EFFORT } from "./worker.ts";

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const scratch = () => {
  const dir = mkdtempSync(join(tmpdir(), "sgx-worker-"));
  dirs.push(dir);
  return dir;
};

test("a provider with no effort levels is not sent one", () => {
  // jev's fx adapter refuses an exact effort rather than approximating it, so the tier reaches it
  // as the tier alone. Sending one would fail the run before the worker started.
  expect(NO_EFFORT.has("fx")).toBe(true);
  expect(TIER_EFFORT.deep).toBe("high");
});

test("the trust granted to a throwaway worktree is taken back, and nobody else's is touched", () => {
  const dir = scratch();
  const settings = join(dir, "settings.json");
  const mine = "/tmp/sgx-fix-abc";
  writeFileSync(
    settings,
    JSON.stringify({
      workspaces: {
        [mine]: { enabledMcpjsonServers: ["sgx"] },
        "/home/me/project": { enabledMcpjsonServers: ["sgx", "other"] },
        "/home/me/other": { enabledMcpjsonServers: ["sgx"], disabledMcpjsonServers: ["x"] },
      },
    }),
  );

  expect(forgetFxTrust(mine, settings)).toBe(true);
  const after = JSON.parse(readFileSync(settings, "utf8")) as { workspaces: Record<string, unknown> };
  expect(Object.keys(after.workspaces).sort()).toEqual(["/home/me/other", "/home/me/project"]);
  // A second pass has nothing left to do, and a missing file is not an error.
  expect(forgetFxTrust(mine, settings)).toBe(false);
  expect(forgetFxTrust(mine, join(dir, "nothing.json"))).toBe(false);
});
