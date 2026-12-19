import { afterEach, beforeEach, expect, test } from "bun:test";
import { readFileSync, symlinkSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { copyFixture, type TempRepo } from "../../test/helpers/repo.ts";
import { openGraph, type Graph } from "../db/graph.ts";
import { indexRepo } from "../index/indexer.ts";
import { touchBrief } from "./brief.ts";
import { promptContext } from "./context.ts";
import { explore, renderFeature } from "./feature.ts";
import { handleHook } from "./hook.ts";
import { readNotes, writeNote } from "./notes.ts";
import { readBatch, renderBatch } from "./read.ts";

let repo: TempRepo;
let g: Graph;
beforeEach(async () => {
  repo = await copyFixture();
  g = openGraph(repo.root);
  await indexRepo(g);
});
afterEach(async () => {
  g.close();
  await repo.cleanup();
});
const login = "src/auth/login.ts";
const store = "src/auth/store.ts";
const source = (path: string) => readFileSync(join(repo.root, path), "utf8");

test("a single ordered batch returns files, symbols, classes, ranges and precise dependencies", () => {
  const handle = g.stmt<{ handle: string }>("SELECT handle FROM symbols WHERE name='validate'").get()!.handle;
  const r = readBatch(g, [login + "#login", store, "SessionStore", login + ":6-7", handle, login + "#login", "missing.ts"]);
  expect(r.readings).toHaveLength(5);
  expect(r.readings[0]!.text).toContain("store.set(session)");
  expect(r.readings[0]!.text).not.toContain("export const logout");
  expect(r.readings[0]!.related).toContain("src/util/format.ts#formatName");
  expect(r.readings[1]!.text).toBe(source(store));
  expect(r.readings[2]!.text).toContain("this.sessions.clear()");
  expect(r.readings[3]!.text).toBe(source(login).split("\n").slice(5,7).join("\n") + "\n");
  expect(r.readings[4]!.symbol).toBe("validate");
  expect(r.issues[0]!.target).toBe("missing.ts");
  expect(r.truncated).toBe(false);
});

test("even a long line with emoji and CRLF can be continued exactly, and small targets fit", async () => {
  const raw = "// " + "🦜".repeat(700) + "\r\nexport const ok = true;\r\n";
  await repo.write("long.ts", raw);
  await indexRepo(g);
  let next: string | undefined = "long.ts";
  let text = "";
  for (let i = 0; i < 10 && next; i++) {
    const b = readBatch(g, i ? [next] : [next, login + ":1-2"], 500);
    expect(renderBatch(b).length).toBeLessThanOrEqual(500);
    if (!i) expect(b.readings[1]?.text).toContain("import");
    const r = b.readings[0]!;
    text += r.text;
    next = r.next;
  }
  expect(text).toBe(raw);
  const tiny = readBatch(g, Array.from({length: 24}, (_, i) => "unavailable/" + i + ".ts"), 500);
  expect(renderBatch(tiny).length).toBeLessThanOrEqual(500);
  expect(() => readBatch(g, [login], 0)).toThrow("budget");
});

test("missing, ambiguous, stale, unindexed and escaping targets cannot silently return a different definition", async () => {
  await repo.write("another.ts", "export function login() {}");
  await indexRepo(g);
  expect(readBatch(g, ["login"]).issues[0]!.reason).toContain("ambiguous");
  await repo.write(login, "// moved\n" + source(login));
  const batch = readBatch(g, [login + "#login", login, login + ":9-2", "../outside.ts", ".git/config"]);
  expect(batch.readings).toHaveLength(1);
  expect(batch.readings[0]!.stale).toBe(true);
  expect(batch.readings[0]!.text).toStartWith("// moved");
  expect(batch.issues).toHaveLength(4);
  unlinkSync(join(repo.root, login));
  symlinkSync(import.meta.path, join(repo.root, login));
  expect(readBatch(g, [login, "validate"]).readings).toEqual([]);
});

test("explore collects feature code, related files, tests and anchored notes under budget", async () => {
  await repo.write("src/orders/page.ts", 'import { login } from "../auth/login.ts";\nexport function ordersPage(user: any) { return login(user); }');
  await repo.write("src/billing/page.ts", 'export function billingPage() { return "orders page"; }');
  await repo.write("test/orders.test.ts", 'import { ordersPage } from "../src/orders/page.ts";\nordersPage({});');
  await indexRepo(g);
  writeNote(repo.root, g, { kind: "rule", title: "Check totals", anchors: ["src/orders/page.ts"] });
  const feature = await explore(g, "How does the orders page work?", { notes: readNotes(repo.root,g) });
  expect(feature.files[0]?.path).toBe("src/orders/page.ts");
  expect(feature.files.map(f => f.path)).toContain(login);
  expect(renderFeature(feature)).toContain("Check totals");
  expect(renderFeature(feature)).toContain("test/orders.test.ts");
  expect(renderFeature(feature)).toContain("return login(user)");
  for (const budget of [500, 1000, 2000]) {
    expect(renderFeature(await explore(g, "orders", { budget })).length).toBeLessThanOrEqual(budget);
  }
  const pack = await promptContext(g, "How does the orders page work?");
  expect(pack.paths).not.toContain("src/billing/page.ts");
  expect((await promptContext(g, "Why choose cat instead of sgx for the shell?")).text).toBe("");
});

test("a repeat reminder needs unchanged content, an unrestricted tool list and a whole-file request", async () => {
  const hook = (command: string, session_id = "r") => handleHook(g, { hook_event_name: "PreToolUse", tool_name: "Bash", session_id, tool_input: { command } });
  expect(await hook("cat " + login)).toBeNull();
  await repo.write(login, source(login).replace("long", "slow"));
  expect(await hook("cat " + login)).toBeNull();
  expect(await hook("cat " + login + " | head")).toBeNull();
  expect((await hook("cat " + login))?.hookSpecificOutput.additionalContext).toContain("unchanged");
  expect(await hook("cat " + login)).toBeNull();
  expect(await hook('rg "export const sessions"')).toBeNull();
  await repo.write("sgx.json", '{"mcpTools":["find"]}');
  expect(await hook("cat " + login, "off")).toBeNull();
  expect(await hook("cat " + login, "off")).toBeNull();
  const start = (await handleHook(g, { hook_event_name: "SessionStart", session_id: "off" }, { home: repo.root }))?.hookSpecificOutput.additionalContext;
  expect(start).toContain("sgx find");
  expect(start).not.toContain("sgx read");
});

test("multi-file local drafts stay out of an unrelated file read", () => {
  writeNote(repo.root, g, { kind: "rule", title: "Check totals", anchors: [login, store] });
  const n = readNotes(repo.root)[0]!;
  const draft = { ...n, file: ".sgx/v2/learn/draft-123.md" };
  expect(touchBrief(g, [draft], store, () => true).text).toBe("");
  expect(touchBrief(g, [n], store, () => true).text).toContain("Check totals");
});
