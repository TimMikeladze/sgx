import { afterEach, describe, expect, test } from "bun:test";
import { utimesSync } from "node:fs";
import { join } from "node:path";
import { openGraph, type Graph } from "../db/graph.ts";
import { indexRepo } from "../index/indexer.ts";
import { copyFixture, fixtureWithHistory, type TempRepo } from "../../test/helpers/repo.ts";
import { durationPhrases, expandQuery } from "../search/expand.ts";
import { editing, historySection, promptContext, searchable, staleFiles } from "./context.ts";
import { find } from "./find.ts";
import { askHint, handleHook, sessionGuidance } from "./hook.ts";
import { promptBrief } from "./brief.ts";
import { overlap, relatedWords } from "./ask.ts";
import { words } from "./text.ts";
import type { SessionView } from "./sessions.ts";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function indexed(repo?: TempRepo): Promise<{ repo: TempRepo; graph: Graph }> {
  repo ??= await copyFixture();
  cleanups.push(repo.cleanup);
  const graph = openGraph(repo.root);
  cleanups.push(async () => graph.close());
  await indexRepo(graph);
  return { repo, graph };
}

/** A function long enough to be indexed in windows, with the word that matters near its end. */
const LONG = [
  "export function settle(queue: number[]): number {",
  ...Array.from({ length: 34 }, (_, i) => `  const step${i} = queue.length + ${i};`),
  "  // drain the backlog through the turnstile before anything else",
  "  const turnstile = queue.shift() ?? 0;",
  "  return turnstile;",
  "}",
  "",
].join("\n");

describe("search rows for long bodies", () => {
  test("a long function is also searched by windows of its body, and a window's match is credited to the function", async () => {
    const repo = await copyFixture();
    await repo.write("src/core/queue.ts", LONG);
    const { graph } = await indexed(repo);
    const keys = graph.stmt<{ key: string }, []>("SELECT key FROM search_docs WHERE path = 'src/core/queue.ts'").all().map((r) => r.key);
    expect(keys.some((k) => k.includes("#"))).toBe(true);
    const r = await find(graph, "drain the backlog through the turnstile");
    expect(r.hits[0]?.qualname).toBe("settle");
    expect(r.hits.filter((h) => h.qualname === "settle")).toHaveLength(1);
    expect(r.hits[0]!.excerpt.some((e) => e.text.includes("turnstile"))).toBe(true);
  });
});

describe("query expansion", () => {
  test("durations become the numbers code writes, and descriptions gain code's words", () => {
    expect(durationPhrases("it forgets after two days")).toEqual(expect.arrayContaining(["86 400 000", "86400000", "172 800 000", "86 400"]));
    expect(durationPhrases("time out after 30 seconds")).toEqual(expect.arrayContaining(["30 000", "30000"]));
    expect(durationPhrases("no duration here")).toEqual([]);
    expect(expandQuery("where is the cap on how many notes go out", ["cap", "notes"])).toEqual(expect.arrayContaining(["max", "limit"]));
    expect(expandQuery("what stops two commands from running at the same time", [])).toContain("lock");
    expect(expandQuery("rename the button", [])).toEqual([]);
    expect(expandQuery("why do I have to sign in again", [])).toEqual(expect.arrayContaining(["recent", "fresh"]));
    expect(expandQuery("who is allowed to delete a project", [])).toEqual(expect.arrayContaining(["role", "permission", "remove"]));
  });

  test("a note in the code's words matches a request in a person's words", () => {
    const note = { title: "Account changes need a recent sign-in", body: "Password and email changes check it, measured from the session's creation." };
    const prompt = "why do I have to log in again to change my email";
    const q = words(prompt);
    expect(overlap(q, note.title, note.body)).toBeLessThan(0.5);
    expect(overlap(q, note.title, note.body, relatedWords(prompt, q))).toBeGreaterThanOrEqual(0.5);
  });
});

describe("prompt context", () => {
  test("code the request names comes with its definition and every use", async () => {
    const { graph } = await indexed();
    const p = await promptContext(graph, "Where is formatName used, and what does it return?");
    expect(p.sections).toContain("named");
    expect(p.text).toContain("formatName: function at src/util/format.ts:2");
    expect(p.text).toContain("src/auth/login.ts:18 in login");
    expect(p.text).toContain("src/ui/Button.tsx:9 in Button");
    expect(p.paths).toContain("src/util/format.ts");
  });

  test("a rename gets every line with the old name and whether the new one is taken", async () => {
    const { graph } = await indexed();
    const p = await promptContext(graph, "Rename formatName to formatPerson everywhere it's used");
    expect(p.sections).toEqual(["named", "rename"]);
    expect(p.text).toContain("formatName: function at src/util/format.ts:2");
    expect(p.text).toMatch(/src\/auth\/login\.ts\n {4}\d+ {2}import/);
    expect(p.text).toContain("formatPerson: appears nowhere yet");
    expect(p.text).toMatch(/perl -pi -e 's\/\\bformatName\\b\/formatPerson\/g' src\/auth\/login\.ts /);
    expect((await promptContext(graph, "Rename formatName to login")).text).toMatch(/login: already appears in .*src\/auth\/login\.ts/);
    // A plain word is code when the request renames it.
    expect((await promptContext(graph, "rename login to signIn everywhere")).sections).toEqual(["named", "rename"]);
  });

  test("a change request is told apart from a question", () => {
    expect(editing("Make it remember for seven days instead. The existing tests must still pass.")).toBe(true);
    expect(editing("Fix it and make sure the tests pass")).toBe(true);
    expect(editing("Where does sgx keep track of shown notes? Name the file.")).toBe(false);
    expect(editing("how does review pick a base")).toBe(false);
  });

  test("quoted values and file names the index doesn't have are left out of the search", async () => {
    const { graph } = await indexed();
    const q = searchable(graph, '`sgx note "Don\'t retry store.set"` writes notes/don-t-retry.md, not src/auth/login.ts. Where is "invalid user" thrown?');
    expect(q).not.toContain("retry");
    expect(q).toContain("src/auth/login.ts");
    expect(q).toContain('"invalid user"');
  });

  test("a request about the session gets the code that matches; one with nothing to find gets nothing", async () => {
    const { graph } = await indexed();
    const p = await promptContext(graph, "where is the user session stored after a successful login");
    expect(p.text).toContain("src/auth/");
    expect(p.keys.length).toBeGreaterThan(0);
    for (const none of ["continue", "run the tests and commit", "thanks, that looks good", "fix the lint errors"]) expect((await promptContext(graph, none)).text).toBe("");
  });

  test("a question about sgx itself gets no code in a repository with no sgx code", async () => {
    // The fixture has an sgx.json, which is config, not sgx code.
    const { graph } = await indexed();
    expect((await promptContext(graph, "where is the user session stored after a successful login")).text).toContain("src/auth/");
    expect((await promptContext(graph, "how does sgx learn which user session stored a login")).text).toBe("");
  });

  test("starting the app gets nothing; a whole-project review gets a pointer, not random files", async () => {
    const { graph } = await indexed();
    for (const run of ["start app", "start the dev server on a free port"]) expect((await promptContext(graph, run)).text).toBe("");
    const review = await promptContext(graph, "do a security review of the login session code, are we ready for production?");
    expect(review.sections).toEqual(["broad"]);
    expect(review.text).toContain("sgx areas");
    expect(review.text).not.toContain("src/auth/");
    // Without the review wording the same words find the code.
    expect((await promptContext(graph, "where is the login session code")).text).toContain("src/auth/");
  });

  test("symbols the session was shown aren't sent again, and the budget is kept", async () => {
    const { graph } = await indexed();
    const first = await promptContext(graph, "Rename formatName to formatPerson");
    const again = await promptContext(graph, "Rename formatName to formatPerson", { shown: (k) => first.keys.includes(k) });
    expect(again.text).not.toContain("formatName: function");
    expect((await promptContext(graph, "where is the user session stored after a successful login", { budget: 400 })).text.length).toBeLessThanOrEqual(400);
  });

  test("a history question gets the commits whose message and files match it", async () => {
    const repo = await fixtureWithHistory();
    const { graph } = await indexed(repo);
    expect(historySection(graph, "which commit added the format note?")[0]).toContain("format note");
    expect((await promptContext(graph, "run the tests and commit")).sections).not.toContain("history");
  });

  test("a file edited since the index pass is reported stale", async () => {
    const { repo, graph } = await indexed();
    expect(staleFiles(graph, ["src/util/format.ts"])).toEqual([]);
    await repo.write("src/util/format.ts", "// moved\n" + (await Bun.file(join(repo.root, "src/util/format.ts")).text()));
    utimesSync(join(repo.root, "src/util/format.ts"), new Date(), new Date(Date.now() + 5000));
    expect(staleFiles(graph, ["src/util/format.ts"])).toEqual(["src/util/format.ts"]);
  });
});

describe("prompt hook", () => {
  test("UserPromptSubmit adds the pack once per session, with line numbers from the file as it is now", async () => {
    const { repo, graph } = await indexed();
    const home = join(repo.root, ".home");
    const ask = (session: string) => handleHook(graph, { hook_event_name: "UserPromptSubmit", session_id: session, prompt: "Rename formatName to formatPerson" }, { home });
    const first = await ask("s1");
    expect(first?.hookSpecificOutput.additionalContext).toContain("formatName: function at src/util/format.ts:2");
    // Shown once: the same session asking again gets nothing new about formatName.
    expect((await ask("s1"))?.hookSpecificOutput.additionalContext ?? "").not.toContain("formatName: function");
    // An edit since the index pass moves the definition; a new session is shown the new line.
    await repo.write("src/util/format.ts", "// one\n// two\n" + (await Bun.file(join(repo.root, "src/util/format.ts")).text()));
    utimesSync(join(repo.root, "src/util/format.ts"), new Date(), new Date(Date.now() + 5000));
    expect((await ask("s2"))?.hookSpecificOutput.additionalContext).toContain("formatName: function at src/util/format.ts:4");
  });

  test("SGX_PROMPT_CONTEXT=0 turns it off", async () => {
    const { graph } = await indexed();
    process.env.SGX_PROMPT_CONTEXT = "0";
    try {
      const out = await handleHook(graph, { hook_event_name: "UserPromptSubmit", session_id: "s3", prompt: "Rename formatName to formatPerson" });
      expect(out?.hookSpecificOutput.additionalContext ?? "").not.toContain("formatName");
    } finally {
      delete process.env.SGX_PROMPT_CONTEXT;
    }
  });
});

describe("steering agents to sgx", () => {
  test("a label no path or symbol holds drops the guessed matches and points at sgx ask", async () => {
    const { repo, graph } = await indexed();
    const p = await promptContext(graph, "can we delete everything in the login session code that isn't v2?");
    expect(p.sections).toEqual(["unplaced"]);
    expect(p.text).toContain('sgx ask "v2"');
    expect(p.paths).toEqual([]);
    // Once a path holds it, v2 is code and the usual matching runs.
    await repo.write("src/v2/session.ts", "export function storeSession() { return 1; }\n");
    await indexRepo(graph);
    expect((await promptContext(graph, "can we delete everything that isn't v2?")).sections).not.toContain("unplaced");
  });

  test("a grep the index can't place gets the sgx ask hint once per session; a grep for a symbol doesn't", async () => {
    const { graph } = await indexed();
    const grep = (command: string, session_id = "g") => handleHook(graph, { hook_event_name: "PreToolUse", tool_name: "Bash", session_id, tool_input: { command } });
    expect(await grep("rg -n formatName src")).toBeNull();
    expect((await grep("grep -rni v2 src"))?.hookSpecificOutput.additionalContext).toBe(askHint("v2"));
    expect(await grep("grep -rni v3 src")).toBeNull();
    expect(sessionGuidance(["ask", "find"])).toContain("sgx ask");
    expect(sessionGuidance([])).toBe("");
  });

  test("a past session with the same request shows how it ended, not the request again", () => {
    const prompt = "can we delete everything that isn't v2? I think v2 covers everything now";
    const past = { id: "0eec0602-aaaa", agent: "claude", ended: Date.now() - 8 * 60_000, intent: prompt, outcome: "I couldn't find a v2 in shoebox. Asked which surface v2 means.", events: [], edited: [] } as unknown as SessionView;
    const { text } = promptBrief(null as never, [], [past], prompt, "now", () => true);
    expect(text).toContain("session 0eec0602");
    expect(text).toContain("Asked which surface v2 means");
    expect(text).not.toContain("unverified excerpt");
  });
});
