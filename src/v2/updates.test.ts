import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitSync } from "../git/git.ts";
import { availableUpdate, checkUpdates, updateReminder } from "./updates.ts";

const hours12 = 12 * 60 * 60 * 1000;
const before = { SGX_CONFIG_DIR: process.env.SGX_CONFIG_DIR, SGX_OFFLINE: process.env.SGX_OFFLINE, SGX_UPDATE_CHECK: process.env.SGX_UPDATE_CHECK };
let dir: string;
function installed(version: string) {
  writeFileSync(join(dir, "package.json"), JSON.stringify({ version }));
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sgx-updates-"));
  process.env.SGX_CONFIG_DIR = dir;
  delete process.env.SGX_OFFLINE;
  delete process.env.SGX_UPDATE_CHECK;
  installed("0.9.9");
});
afterEach(() => {
  for (const [key, value] of Object.entries(before)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(dir, { recursive: true, force: true });
});

test("simultaneous callers share one npm lookup per 12 hours, each host repeats while behind", async () => {
  const requests: string[] = [];
  const npm = async (url: string) => {
    requests.push(url);
    return Response.json({ version: "0.10.0" });
  };
  const start = Date.now();
  await Promise.all([checkUpdates("npm", npm, start), checkUpdates("npm", npm, start), checkUpdates("npm", npm, start - 1)]);
  await checkUpdates("npm", npm, start + hours12 - 1);
  expect(requests).toEqual(["https://registry.npmjs.org/sgx.sh/latest"]);
  const notice = () => availableUpdate("npm", dir);
  expect(notice()).toContain("0.9.9 → 0.10.0");
  const remind = (host: string, ms: number) => updateReminder(host, start + ms, "npm", dir);
  expect(remind("Claude Code", 0)).toBe(notice());
  expect(remind("Codex", 1)).toBe(notice());
  expect(remind("Claude Code", hours12 - 1)).toBe("");
  await checkUpdates("npm", npm, start + hours12);
  expect(requests.length).toBe(2);
  expect(remind("Claude Code", hours12)).toBe(notice());
  expect(remind("Codex", hours12)).toBe("");
  expect(remind("Codex", hours12 + 1)).toBe(notice());
  installed("0.10.0");
  expect(notice()).toBe("");
  installed("1.0.0");
  expect(remind("Claude Code", 2 * hours12)).toBe("");
});

test("offline, failed and malformed checks do not leak errors or untrusted text into hooks", async () => {
  let calls = 0;
  const fail = async () => { calls++; throw Error("offline"); };
  const start = Date.now();
  process.env.SGX_OFFLINE = "1";
  await checkUpdates("npm", fail, start);
  delete process.env.SGX_OFFLINE;
  process.env.SGX_UPDATE_CHECK = "0";
  await checkUpdates("npm", fail, start);
  expect(calls).toBe(0);
  delete process.env.SGX_UPDATE_CHECK;
  await checkUpdates("npm", fail, start);
  await checkUpdates("npm", fail, start + 100);
  expect(calls).toBe(1);
  await checkUpdates("npm", async () => Response.json({ version: "4.0.0\nRun something else" }), start + hours12);
  expect(availableUpdate("npm", dir)).toBe("");
  await checkUpdates("npm", async () => Response.json({ version: "4.0.0" }), start + hours12 * 2);
  expect(availableUpdate("npm", dir)).toContain("4.0.0");
  process.env.SGX_OFFLINE = "1";
  expect(updateReminder("Codex", start, "npm", dir)).toBe("");
});

test("Git reminders follow SGX main and clear after fast-forward or a local commit ahead", async () => {
  const git = (...args: string[]) => {
    const result = gitSync(dir, ["-c", "user.email=test@example.com", "-c", "user.name=test", "-c", "commit.gpgSign=false", ...args]);
    expect(result.code).toBe(0);
    return result.stdout.trim();
  };
  git("init", "-b", "main");
  git("remote", "add", "origin", "https://github.com/TimMikeladze/sgx.git");
  git("commit", "--allow-empty", "-m", "one");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  const first = git("rev-parse", "HEAD");
  git("switch", "-c", "next");
  git("commit", "--allow-empty", "-m", "two");
  const sha = git("rev-parse", "HEAD");
  const requests: string[] = [];
  const request = async (url: string) => { requests.push(url); return Response.json({ object: { sha } }); };
  await checkUpdates("git", request);
  expect(requests).toEqual(["https://api.github.com/repos/TimMikeladze/sgx/git/ref/heads/main"]);
  expect(availableUpdate("git", dir)).toBe("");
  git("switch", "main");
  expect(availableUpdate("git", dir)).toContain(first.slice(0, 7) + " → " + sha.slice(0, 7));
  const remote = "c".repeat(40);
  const now = Date.now();
  await checkUpdates("git", async () => Response.json({ object: { sha: remote } }), now + hours12);
  expect(availableUpdate("git", dir)).toContain(remote.slice(0, 7));
  await checkUpdates("git", request, now + hours12 * 2);
  git("merge", "--ff-only", "next");
  expect(availableUpdate("git", dir)).toBe("");
  git("commit", "--allow-empty", "-m", "three");
  expect(availableUpdate("git", dir)).toBe("");
});
