import { afterEach, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { main } from "../cli.ts";
import { openGraph, type Graph } from "../db/graph.ts";
import { claudeSlug } from "../improve/transcripts.ts";
import { pastedText } from "../claude/hook.ts";
import { copyFixture, fixtureWithHistory, type TempRepo } from "../../test/helpers/repo.ts";
import { forgetRecall, ingestRecall } from "./ingest.ts";
import { recall, renderRecall } from "./query.ts";
import { redact } from "./redact.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

const withGraph = async <T>(root: string, fn: (g: Graph) => Promise<T> | T): Promise<T> => {
  const g = openGraph(root);
  try {
    return await fn(g);
  } finally {
    g.close();
  }
};

const handleOf = (g: Graph, name: string): string => `@${g.stmt<{ handle: string }, [string]>("SELECT handle FROM symbols WHERE name = ?").get(name)!.handle.replace(/^@/, "")}`;

const PLAN =
  "Ranked by payoff. Per-question measurement: today the A/B is three heavy tasks on haiku. Run ten to fifteen varied tasks on sonnet, both arms, and record cost, turns and answer correctness. It also settles the show cost question.";

/** A Claude Code session: a prompt, a tool call whose output must not be indexed, and a reply. */
function session(root: string, handle: string, extra = ""): string {
  const at = (s: number) => new Date(Date.now() - 3_600_000 + s * 1000).toISOString();
  const line = (o: object) => JSON.stringify({ sessionId: "sess-1", ...o });
  return [
    line({ type: "user", timestamp: at(0), gitBranch: "main", message: { role: "user", content: "<system-reminder>noise</system-reminder>what should we measure next?" } }),
    line({ type: "assistant", timestamp: at(1), message: { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Read", input: { file_path: join(root, "src/auth/login.ts") } }, { type: "tool_use", id: "t2", name: "mcp__sgx__show", input: { handles: [handle] } }] } }),
    line({ type: "user", timestamp: at(2), message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "zebrafish ".repeat(50) }] } }),
    line({ type: "assistant", timestamp: at(3), message: { role: "assistant", content: [{ type: "text", text: PLAN + extra }] } }),
  ].join("\n");
}

async function withSession(extra = ""): Promise<{ repo: TempRepo; home: string; file: string }> {
  const repo = await copyFixture();
  cleanups.push(() => repo.cleanup());
  await main(["index", "--root", repo.root], () => {});
  const handle = await withGraph(repo.root, (g) => handleOf(g, "login"));
  const home = join(repo.root, "fake-home");
  const dir = join(home, ".claude", "projects", claudeSlug(repo.root));
  await mkdir(dir, { recursive: true });
  const file = join(dir, "sess-1.jsonl");
  await writeFile(file, session(repo.root, handle, extra), "utf8");
  return { repo, home, file };
}

test("a transcript turn is indexed with what it touched, never its tool output, and only once", async () => {
  const { repo, home } = await withSession();
  await withGraph(repo.root, async (g) => {
    const first = await ingestRecall(g, { home, skip: ["commits", "branches"] });
    expect(first.turns).toBe(1);
    const [hit] = recall(g, "haiku heavy tasks");
    expect(hit?.kind).toBe("turn");
    expect(hit?.session).toBe("sess-1");
    expect(hit?.links.map((l) => l.path)).toContain("src/auth/login.ts");
    expect(hit?.links.some((l) => l.handle === handleOf(g, "login") && !l.stale)).toBe(true);
    // The Read's result and the harness reminder are not what was said.
    expect(recall(g, "zebrafish")).toEqual([]);
    expect(recall(g, "noise")).toEqual([]);
    // Unchanged file: the cursor skips it.
    expect((await ingestRecall(g, { home, skip: ["commits", "branches"] })).turns).toBe(0);
    expect(renderRecall("haiku", [hit!])).toContain("session sess-1");
  });
});

test("secrets in a turn are redacted before they are stored", async () => {
  const { repo, home } = await withSession(" Connect with postgres://admin:hunter2secret@db.example.com:5432 and key sk-ant-abcdefghijklmnopqrstuv.");
  await withGraph(repo.root, async (g) => {
    await ingestRecall(g, { home, skip: ["commits", "branches"] });
    const bodies = g.stmt<{ body: string }, []>("SELECT body FROM recall_fts").all().map((r) => r.body).join("\n");
    expect(bodies).not.toContain("hunter2secret");
    expect(bodies).not.toContain("sk-ant-abcdefghijklmnopqrstuv");
    expect(bodies).toContain("postgres://[redacted]@db.example.com");
  });
  expect(redact("Authorization: Bearer abcdef123456")).not.toContain("abcdef123456");
});

test("a pasted paragraph is traced to the session it came from; forgetting it removes it for good", async () => {
  const { repo, home, file } = await withSession();
  const prompt = `<pasted_content id="1">\n${PLAN}\n</pasted_content id="1">\nhow can sgx figure this out?`;
  expect(pastedText(prompt)).toBe(PLAN);
  expect(pastedText("fix the login bug")).toBe("");
  await withGraph(repo.root, async (g) => {
    await ingestRecall(g, { home, skip: ["commits", "branches"] });
    const [best] = recall(g, pastedText(prompt), { limit: 1 });
    expect(best?.session).toBe("sess-1");
    expect(best!.similarity).toBeGreaterThan(0.9);
    // The caller's own session is excluded.
    expect(recall(g, PLAN, { excludeSession: "sess-1" })).toEqual([]);

    expect(forgetRecall(g, { session: "sess-1" })).toBe(1);
    await writeFile(file, `${await Bun.file(file).text()}\n`, "utf8");
    await ingestRecall(g, { home, skip: ["commits", "branches"] });
    expect(recall(g, PLAN)).toEqual([]);
  });
});

test("a commit links the symbols its hunks touched, and goes stale when they change", async () => {
  const repo = await fixtureWithHistory();
  cleanups.push(() => repo.cleanup());
  const path = join(repo.root, "src/util/format.ts");
  await repo.write("src/util/format.ts", (await Bun.file(path).text()).replace(/return [^\n]*/, "return name.trim().toUpperCase();"));
  await repo.commit("formatter shouts kiwi names", "2026-01-07T10:00:00Z");
  await repo.git("checkout", "-q", "-b", "feat/mango-export");
  await repo.write("src/core/a.ts", `// mango\n${await Bun.file(join(repo.root, "src/core/a.ts")).text()}`);
  await repo.commit("mango export for ping");
  await repo.git("checkout", "-q", "main");
  await main(["index", "--root", repo.root], () => {});

  await withGraph(repo.root, async (g) => {
    const got = await ingestRecall(g, { home: join(repo.root, "no-home"), skip: ["turns"] });
    expect(got.commits).toBeGreaterThan(0);
    const [hit] = recall(g, "kiwi", { kind: "commit" });
    expect(hit?.excerpt).toContain("formatter shouts kiwi names");
    expect(hit?.links.some((l) => l.handle === handleOf(g, "formatName") && !l.stale)).toBe(true);
    // An unmerged branch is in-flight work; main itself is not a branch hit.
    const [branch] = recall(g, "mango", { kind: "branch" });
    expect(branch?.ref).toBe("feat/mango-export");
    expect(branch?.links.map((l) => l.path)).toContain("src/core/a.ts");
  });

  await repo.write("src/util/format.ts", (await Bun.file(path).text()).replace("toUpperCase", "toLowerCase"));
  await main(["index", "--root", repo.root], () => {});
  await withGraph(repo.root, (g) => {
    const [hit] = recall(g, "kiwi", { kind: "commit" });
    expect(hit?.links.find((l) => l.handle === handleOf(g, "formatName"))?.stale).toBe(true);
  });
});

test("a multi-line query renders a one-line header", () => {
  expect(renderRecall("first line\n\n  second\tline", []).split("\n")).toEqual([`recall "first line second line" · nothing said or committed matches`]);
});
