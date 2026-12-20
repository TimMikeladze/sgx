import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { mkdirSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { copyFixture } from "../../test/helpers/repo.ts";
import { inTempDir, linkedWorktree, projectId, projectRoot, readProjects, rememberProject } from "./projects.ts";
import { publishRuntime } from "./runtime.ts";
import { serveV2 } from "./server.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function freshConfig(): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "sgx-config-"));
  const before = process.env.SGX_CONFIG_DIR;
  process.env.SGX_CONFIG_DIR = dir;
  cleanups.push(async () => {
    process.env.SGX_CONFIG_DIR = before;
    await rm(dir, { recursive: true, force: true });
  });
}

test("the project list keeps the last opened first and drops repositories that are gone", async () => {
  await freshConfig();
  const a = await mkdtemp(join(tmpdir(), "sgx-a-"));
  const b = await mkdtemp(join(tmpdir(), "sgx-b-"));
  cleanups.push(() => rm(a, { recursive: true, force: true }));
  rememberProject(a, 1);
  rememberProject(b, 2);
  rememberProject(a, 3);
  expect(readProjects().map((p) => p.root)).toEqual([a, b]);
  await rm(b, { recursive: true, force: true });
  expect(readProjects().map((p) => p.root)).toEqual([a]);
});

test("a typed path opens its git repository's top level; anything else is refused", async () => {
  const repo = await copyFixture();
  cleanups.push(repo.cleanup);
  const root = realpathSync(repo.root);
  mkdirSync(join(repo.root, "src", "deep"), { recursive: true });
  expect(projectRoot(join(repo.root, "src", "deep"))).toBe(root);
  expect(projectRoot("src", repo.root)).toBe(root);
  const plain = await mkdtemp(join(tmpdir(), "sgx-plain-"));
  cleanups.push(() => rm(plain, { recursive: true, force: true }));
  expect(() => projectRoot(plain)).toThrow("is not in a git repository");
  expect(() => projectRoot(join(plain, "missing"))).toThrow("is not a directory");
});

test("temp checkouts and linked worktrees are recognised as scratch", async () => {
  const repo = await copyFixture();
  cleanups.push(repo.cleanup);
  const root = realpathSync(repo.root);
  expect(inTempDir(root)).toBe(true);
  expect(inTempDir(join(homedir(), "workspace", "repo"))).toBe(false);
  expect(linkedWorktree(root)).toBe(false);
  await repo.commit("initial");
  const wt = `${root}-wt`;
  cleanups.push(() => rm(wt, { recursive: true, force: true }));
  await repo.git("worktree", "add", "-q", "--detach", wt);
  expect(linkedWorktree(wt)).toBe(true);
});

test("one server answers for several projects, chosen by ?p=", async () => {
  await freshConfig();
  const a = await copyFixture();
  const b = await copyFixture();
  cleanups.push(a.cleanup, b.cleanup);
  const rootA = realpathSync(a.root);
  const ui = await serveV2(rootA, 0);
  cleanups.push(() => ui.stop());

  const list = (await (await fetch(`${ui.url}/api/projects`)).json()) as { home: string; projects: { id: string; root: string; open: boolean }[] };
  expect(list.home).toBe(projectId(rootA));
  publishRuntime(rootA, { build: "previous", warning: "SGX replacement failed" });
  const health = async () => await (await fetch(`${ui.url}/api/health`)).json() as { warnings: string[] };
  expect((await health()).warnings).toContain("SGX replacement failed");
  publishRuntime(rootA, null);
  expect((await health()).warnings).not.toContain("SGX replacement failed");
  expect(list.projects.map((p) => [p.root, p.open])).toEqual([[rootA, true]]);

  const added = await fetch(`${ui.url}/api/projects`, { method: "POST", body: JSON.stringify({ path: join(b.root, "src") }) });
  const { id } = (await added.json()) as { id: string };
  expect(id).toBe(projectId(realpathSync(b.root)));
  expect((await fetch(`${ui.url}/api/projects`, { method: "POST", body: JSON.stringify({ path: tmpdir() }) })).status).toBe(400);

  // The second project's notes are its own: write one there and read it back through ?p=.
  mkdirSync(join(b.root, ".sgx", "notes"), { recursive: true });
  await Bun.write(join(b.root, ".sgx", "notes", "only-in-b.md"), "---\nkind: rule\ntitle: Only in b\nstatus: accepted\nanchors: []\n---\n\nBody.\n");
  const notesB = (await (await fetch(`${ui.url}/api/notes?p=${id}`)).json()) as { slug: string }[];
  const notesA = (await (await fetch(`${ui.url}/api/notes`)).json()) as { slug: string }[];
  expect(notesB.map((n) => n.slug)).toContain("only-in-b");
  expect(notesA.map((n) => n.slug)).not.toContain("only-in-b");
  expect((await fetch(`${ui.url}/api/notes?p=nope`)).status).toBe(404);
  const after = (await (await fetch(`${ui.url}/api/projects`)).json()) as { projects: { id: string; open: boolean }[] };
  expect(after.projects.find((p) => p.id === id)?.open).toBe(true);
}, 60_000);
