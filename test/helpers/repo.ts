import { cp, mkdtemp, rm, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gitOk } from "../../src/git/git.ts";

export const FIXTURE_MINI = join(import.meta.dir, "..", "fixtures", "mini");

/** Environment that isolates git from the machine's config. */
export const GIT_ENV: Record<string, string> = {
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "Test Author",
  GIT_AUTHOR_EMAIL: "author@example.com",
  GIT_COMMITTER_NAME: "Test Author",
  GIT_COMMITTER_EMAIL: "author@example.com",
};

export interface TempRepo {
  root: string;
  /** Run git in the repo with the isolated env. */
  git(...args: string[]): Promise<string>;
  /** Write a file (creating directories), relative to the root. */
  write(path: string, content: string): Promise<void>;
  /** Stage everything and commit; `date` (ISO) sets author and committer time. */
  commit(message: string, date?: string): Promise<void>;
  cleanup(): Promise<void>;
}

/** An empty temp directory initialised as a git repo on branch `main`. */
export async function makeTempRepo(prefix = "cairn-test-"): Promise<TempRepo> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  const repo: TempRepo = {
    root,
    git: (...args) => gitOk(root, ["-c", "commit.gpgsign=false", ...args], { env: GIT_ENV }),
    async write(path, content) {
      const full = join(root, path);
      await mkdir(dirname(full), { recursive: true });
      await writeFile(full, content);
    },
    async commit(message, date) {
      await repo.git("add", "-A");
      const env = date ? { ...GIT_ENV, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : GIT_ENV;
      await gitOk(root, ["-c", "commit.gpgsign=false", "commit", "--allow-empty", "-q", "-m", message], { env });
    },
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
  await repo.git("init", "-q", "-b", "main");
  return repo;
}

/** Copy of the mini fixture in a temp dir. Returns the repo (no commits yet). */
export async function copyFixture(name = "mini"): Promise<TempRepo> {
  const repo = await makeTempRepo(`cairn-${name}-`);
  await cp(join(import.meta.dir, "..", "fixtures", name), repo.root, { recursive: true });
  return repo;
}

/**
 * Copy of the mini fixture with a multi-commit history: an initial commit of
 * everything, then edits that make src/auth/login.ts and src/auth/store.ts
 * co-change repeatedly (>= 3 shared commits).
 */
export async function fixtureWithHistory(): Promise<TempRepo> {
  const repo = await copyFixture();
  await repo.commit("initial import", "2026-01-01T10:00:00Z");
  for (let i = 1; i <= 3; i++) {
    await repo.write("src/auth/login.ts", `// touch ${i}\n${await Bun.file(join(repo.root, "src/auth/login.ts")).text()}`);
    await repo.write("src/auth/store.ts", `// touch ${i}\n${await Bun.file(join(repo.root, "src/auth/store.ts")).text()}`);
    await repo.commit(`auth tweak ${i}`, `2026-01-0${i + 1}T10:00:00Z`);
  }
  await repo.write("src/util/format.ts", `// note\n${await Bun.file(join(repo.root, "src/util/format.ts")).text()}`);
  await repo.commit("format note", "2026-01-06T10:00:00Z");
  return repo;
}
