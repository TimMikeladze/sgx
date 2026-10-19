import { afterEach, expect, test } from "bun:test";
import { chmod, copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// `mod/bin/sgx`, the plugin's launcher, run from a throwaway checkout layout.
const LAUNCHER = resolve(import.meta.dir, "../../mod/bin/sgx");

const cleanups: string[] = [];
afterEach(async () => {
  while (cleanups.length) await rm(cleanups.pop()!, { recursive: true, force: true });
});

async function layout() {
  const root = await mkdtemp(join(tmpdir(), "sgx-launcher-"));
  cleanups.push(root);
  await mkdir(join(root, "mod", "bin"), { recursive: true });
  await mkdir(join(root, "home"), { recursive: true });
  await copyFile(LAUNCHER, join(root, "mod", "bin", "sgx"));
  await chmod(join(root, "mod", "bin", "sgx"), 0o755);
  return root;
}

async function script(path: string, out: string) {
  await writeFile(path, `#!/bin/sh\necho ${out} "$@"\n`);
  await chmod(path, 0o755);
}

function run(root: string, ...args: string[]) {
  const proc = Bun.spawnSync(["sh", join(root, "mod", "bin", "sgx"), ...args], {
    env: { PATH: "/usr/bin:/bin", SGX_HOME: join(root, "home") },
  });
  return { code: proc.exitCode, out: proc.stdout.toString().trim(), err: proc.stderr.toString() };
}

test("launcher runs the recorded sgx with its arguments", async () => {
  const root = await layout();
  await script(join(root, "recorded"), "recorded");
  await writeFile(join(root, "home", "plugin-command"), `'${join(root, "recorded")}'\n`);
  expect(run(root, "hook", "pre-tool", "--plugin")).toEqual({ code: 0, out: "recorded hook pre-tool --plugin", err: "" });
});

test("launcher falls through a recorded sgx that is gone to the checkout's build", async () => {
  const root = await layout();
  await writeFile(join(root, "home", "plugin-command"), `'${join(root, "dist", "sgx")}'\n`);
  await mkdir(join(root, "dist"));
  await script(join(root, "dist", "sgx"), "dist");
  expect(run(root, "hook", "pre-tool").out).toBe("dist hook pre-tool");
});

test("launcher with no sgx left: hooks exit 0 silently, other commands fail with a hint", async () => {
  const root = await layout();
  await writeFile(join(root, "home", "plugin-command"), `'${join(root, "dist", "sgx")}'\n`);
  expect(run(root, "hook", "pre-tool", "--plugin")).toEqual({ code: 0, out: "", err: "" });
  const other = run(root, "search", "x");
  expect(other.code).toBe(127);
  expect(other.err).toContain("sgx init --global");
});
