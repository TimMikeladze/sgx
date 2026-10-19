import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import { main } from "../cli.ts";
import { packContext } from "../context/pack.ts";
import { openGraph, type Graph } from "../db/graph.ts";
import { indexRepo } from "../index/indexer.ts";
import { copyFixture, fixtureWithHistory, type TempRepo } from "../../test/helpers/repo.ts";
import { ChangeCursor, changesSince, renderChanges, type ChangeEvent } from "./feed.ts";
import { dedupeBody, ledgerSavings, resetLedgers, SessionLedger } from "./ledger.ts";
import { addNote, editNote, listNotes, removeNote } from "./notes.ts";
import { showSymbols } from "./show.ts";
import { startWatcher } from "./watcher.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function open(repo?: TempRepo): Promise<{ repo: TempRepo; graph: Graph }> {
  const r = repo ?? (await fixtureWithHistory());
  const graph = openGraph(r.root);
  cleanups.push(async () => {
    graph.close();
    await r.cleanup();
  });
  await indexRepo(graph);
  return { repo: r, graph };
}

async function edit(repo: TempRepo, path: string, from: string, to: string): Promise<void> {
  const file = join(repo.root, path);
  const text = await Bun.file(file).text();
  expect(text).toContain(from);
  await Bun.write(file, text.replace(from, to));
}

function nextEvent(feed: { subscribe(fn: (e: ChangeEvent) => void): () => void }, ms = 8000): Promise<ChangeEvent> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      off();
      reject(new Error("no epoch event within timeout"));
    }, ms);
    const off = feed.subscribe((e) => {
      clearTimeout(timer);
      off();
      resolve(e);
    });
  });
}

test("an edit under watch bumps the epoch and the feed names the edited symbol", async () => {
  const { repo, graph } = await open();
  const before = graph.epoch();
  const watcher = startWatcher(graph);
  cleanups.push(() => watcher.stop());
  const seen = nextEvent(watcher.feed);
  await edit(repo, "src/auth/login.ts", "export function validate(user: User): boolean {", "export function validate(user: User, strict = false): boolean {");
  const event = await seen;
  expect(event.epoch).toBe(before + 1);
  expect(graph.epoch()).toBe(before + 1);
  expect(event.changed).toBe(1);
  const sig = event.changes.find((c) => c.kind === "signature");
  expect(sig?.qualname).toBe("validate");
  expect(sig?.path).toBe("src/auth/login.ts");
  expect(sig?.detail).toContain("strict");
  const rows = changesSince(graph, before);
  expect(rows.map((r) => r.qualname)).toContain("validate");
  expect(renderChanges(rows, before, graph.epoch())).toMatch(/^M sig\s+@\S+ .*strict.*  src\/auth\/login\.ts:\d+$/m);
  await watcher.idle();
});

test("a commit made while watching reaches the graph's history", async () => {
  const repo = await fixtureWithHistory();
  cleanups.push(() => repo.cleanup());
  const graph = openGraph(repo.root);
  cleanups.push(() => graph.close());
  await indexRepo(graph);
  const watcher = startWatcher(graph, { headPollMs: 50 });
  cleanups.push(() => watcher.stop());
  await repo.commit("an empty commit made under watch");
  const seen = graph.stmt<{ n: number }, []>("SELECT count(*) AS n FROM commits WHERE subject = 'an empty commit made under watch'");
  for (let i = 0; i < 100 && seen.get()!.n === 0; i++) await new Promise((r) => setTimeout(r, 30));
  await watcher.idle();
  expect(seen.get()!.n).toBe(1);
});

test("one debounced batch of edits is one epoch; a new and a deleted file are picked up; ignored files are not", async () => {
  const { repo, graph } = await open();
  const before = graph.epoch();
  const watcher = startWatcher(graph, { debounceMs: 60 });
  cleanups.push(() => watcher.stop());
  const seen = nextEvent(watcher.feed);
  await repo.write("node_modules/x/index.ts", "export const ignored = 1;\n");
  await edit(repo, "src/util/format.ts", "// note", "// note changed");
  await repo.write("src/util/extra.ts", "export function extraThing(): number {\n  return 1;\n}\n");
  await Bun.file(join(repo.root, "src/core/a.ts")).delete();
  const event = await seen;
  await watcher.idle();
  expect(graph.epoch()).toBe(event.epoch);
  expect(event.epoch).toBe(before + 1);
  expect(event.changes.some((c) => c.kind === "added" && c.detail.includes("extraThing"))).toBe(true);
  expect(event.changes.some((c) => c.kind === "removed" && c.path === "src/core/a.ts")).toBe(true);
  expect(graph.stmt<{ n: number }, []>("SELECT count(*) AS n FROM files WHERE path LIKE 'node_modules/%'").get()!.n).toBe(0);
});

test("the cursor returns only what is new since its last poll", async () => {
  const { repo, graph } = await open();
  const cursor = new ChangeCursor(graph);
  expect(cursor.poll().rows).toEqual([]);
  await edit(repo, "src/auth/login.ts", "return user.id > 0;", "return user.id > 1;");
  await indexRepo(graph);
  const first = cursor.poll();
  expect(first.rows.map((r) => r.qualname)).toEqual(["validate"]);
  expect(first.text).toContain("M body");
  expect(cursor.poll().rows).toEqual([]);
});

test("a second context request in the same session references an unchanged body, and resends a changed one marked", async () => {
  const { repo, graph } = await open();
  const ledger = new SessionLedger(graph, "s1");
  const first = packContext(graph, "login", { budget: 1500, ledger });
  const l3 = first.symbols.filter((s) => s.level === 3);
  expect(l3.length).toBeGreaterThan(0);
  expect(first.text).not.toContain("≡ unchanged since sent");
  expect(first.ledger).toEqual({ references: 0, savedBytes: 0 });

  const second = packContext(graph, "login", { budget: 1500, ledger });
  expect(second.text).toContain("≡ unchanged since sent (epoch");
  expect(second.ledger!.references).toBeGreaterThan(0);
  expect(second.ledger!.savedBytes).toBeGreaterThan(0);
  expect(second.tokens).toBeLessThan(first.tokens);
  expect(ledgerSavings(graph).bytes).toBe(second.ledger!.savedBytes);

  // another session still gets full bodies; --fresh bypasses
  expect(packContext(graph, "login", { budget: 1500, ledger: new SessionLedger(graph, "s2") }).text).toBe(first.text);
  expect(packContext(graph, "login", { budget: 1500, ledger, fresh: true }).text).toBe(first.text);

  // change one sent body: it is sent in full and marked
  await edit(repo, "src/auth/login.ts", "throw new Error(\"invalid user\");", "throw new Error(\"bad user\");");
  await indexRepo(graph);
  const third = packContext(graph, "login", { budget: 1500, ledger });
  expect(third.text).toContain("bad user");
  expect(third.text).toMatch(/changed since sent \(epoch \d+\)/);
});

test("show dedupes against the ledger; a reset row clears the session", async () => {
  const { graph } = await open();
  const ledger = new SessionLedger(graph, "s1");
  const a = showSymbols(graph, ["src/auth/login.ts#validate"], { ledger });
  expect(a.blocks[0]!.ledger).toBe("new");
  expect(a.blocks[0]!.text).toContain("user.id > 0");
  const b = showSymbols(graph, ["src/auth/login.ts#validate"], { ledger });
  expect(b.blocks[0]!.ledger).toBe("unchanged");
  expect(b.blocks[0]!.text).toMatch(/^@\S+ validate ≡ unchanged since sent \(epoch \d+\)$/);
  expect(b.blocks[0]!.tokens).toBeLessThan(a.blocks[0]!.tokens);
  expect(showSymbols(graph, ["src/auth/login.ts#validate"], { ledger, fresh: true }).blocks[0]!.ledger).toBe("new");
  // level 1 is never deduped
  expect(showSymbols(graph, ["src/auth/login.ts#validate"], { ledger, level: 1 }).blocks[0]!.ledger).toBeUndefined();

  resetLedgers(graph);
  expect(showSymbols(graph, ["src/auth/login.ts#validate"], { ledger }).blocks[0]!.ledger).toBe("new");
  expect(showSymbols(graph, ["nope"], { ledger }).errors[0]).toContain("no symbol matches");
});

test("a reset that happened before a new SessionLedger (a later CLI run) still clears the session", async () => {
  const { graph } = await open();
  const target = ["src/auth/login.ts#validate"];
  expect(showSymbols(graph, target, { ledger: new SessionLedger(graph, "s1") }).blocks[0]!.ledger).toBe("new");
  expect(showSymbols(graph, target, { ledger: new SessionLedger(graph, "s1") }).blocks[0]!.ledger).toBe("unchanged");
  resetLedgers(graph);
  expect(showSymbols(graph, target, { ledger: new SessionLedger(graph, "s1") }).blocks[0]!.ledger).toBe("new");
  expect(showSymbols(graph, target, { ledger: new SessionLedger(graph, "s1") }).blocks[0]!.ledger).toBe("unchanged");
  // a session first seen after the reset is not affected by it
  const late = new SessionLedger(graph, "s2");
  showSymbols(graph, target, { ledger: late });
  expect(showSymbols(graph, target, { ledger: new SessionLedger(graph, "s2") }).blocks[0]!.ledger).toBe("unchanged");
});

test("the cursor reports changes omitted from a burst over its limit", async () => {
  const { repo, graph } = await open();
  const cursor = new ChangeCursor(graph);
  await edit(repo, "src/auth/login.ts", "return user.id > 0;", "return user.id > 1;");
  await indexRepo(graph);
  const polled = cursor.poll(0);
  expect(polled.rows).toEqual([]);
  expect(polled.omitted).toBeGreaterThan(0);
  expect(polled.text).toContain("omitted");
});

test("dedupeBody keeps notes on a reference", async () => {
  const { graph } = await open();
  const ledger = new SessionLedger(graph, "s1");
  showSymbols(graph, ["src/auth/login.ts#validate"], { ledger });
  addNote(graph, "src/auth/login.ts#validate", "added after send");
  const b = showSymbols(graph, ["src/auth/login.ts#validate"], { ledger });
  expect(b.blocks[0]!.text).toContain("≡ unchanged");
  expect(b.blocks[0]!.text).toContain("note: added after send");
  expect(typeof dedupeBody).toBe("function");
});

test("a note becomes stale after its anchored symbol changes, and shows up in outline and context", async () => {
  const { repo, graph } = await open();
  const added = addNote(graph, "src/auth/login.ts#validate", "never call from the request path", "tim");
  if (!("note" in added)) throw new Error("note not added");
  expect(added.note.stale).toBe(false);
  expect(added.note.author).toBe("tim");
  expect(listNotes(graph)[0]!.stale).toBe(false);

  // an edit elsewhere in the file keeps it fresh
  await edit(repo, "src/auth/login.ts", "return session;", "return session; // ok");
  await indexRepo(graph);
  expect(listNotes(graph, added.note.handle)[0]!.stale).toBe(false);

  await edit(repo, "src/auth/login.ts", "return user.id > 0;", "return user.id > 5;");
  await indexRepo(graph);
  const [n] = listNotes(graph, added.note.handle);
  expect(n!.stale).toBe(true);
  expect(n!.orphaned).toBe(false);
  expect((await main(["outline", "src/auth/login.ts", "--root", repo.root], () => {}))).toBe(0);
  expect(packContext(graph, "validate", { budget: 1500 }).text).toContain("note ~stale: never call from the request path");

  // editing a reviewed stale note re-anchors it to the current body
  const edited = editNote(graph, added.note.id, "  still never call from the request path ");
  if (!("note" in edited)) throw new Error("note not edited");
  expect(edited.note.text).toBe("still never call from the request path");
  expect(edited.note.stale).toBe(false);
  expect(editNote(graph, added.note.id, " ")).toEqual({ empty: true });
  expect(editNote(graph, 9999, "x")).toEqual({ none: true });

  expect(removeNote(graph, added.note.id)).toBe(true);
  expect(removeNote(graph, added.note.id)).toBe(false);
});

test("a note whose symbol is gone is orphaned and stale; bad refs are reported", async () => {
  const { repo, graph } = await open();
  const r = addNote(graph, "src/auth/login.ts#logout", "x");
  if (!("note" in r)) throw new Error("note not added");
  await Bun.write(join(repo.root, "src/auth/login.ts"), "export const other = 1;\n");
  await indexRepo(graph);
  const [n] = listNotes(graph);
  expect(n!.orphaned).toBe(true);
  expect(n!.stale).toBe(true);
  expect(addNote(graph, "definitelyNotASymbol", "x")).toEqual({ none: true });
  expect(addNote(graph, "other", "   ")).toEqual({ empty: true });
});

test("cli: changes, note add/list/rm, show --session", async () => {
  const { repo, graph } = await open();
  const run = async (...args: string[]) => {
    const out: string[] = [];
    const code = await main([...args, "--root", repo.root], (t) => out.push(t));
    return { code, text: out.join("\n") };
  };
  const err = console.error;
  console.error = () => {};
  cleanups.push(() => void (console.error = err));

  expect((await run("changes", "--since", "0")).text).toMatch(/^no changes since epoch 0 · epoch \d+$/);
  const added = await run("note", "add", "src/auth/login.ts#validate", "retries", "twice", "--author", "tim");
  expect(added.code).toBe(0);
  expect(added.text).toMatch(/^#1 @\S+ validate {2}src\/auth\/login\.ts:\d+: retries twice$/);
  expect((await run("note", "list")).text).toBe(added.text);
  expect((await run("note", "list", "validate", "--json")).code).toBe(0);
  expect((await run("note", "add", "nope", "x")).code).toBe(1);
  expect((await run("note", "add")).code).toBe(2);
  expect((await run("note")).code).toBe(2);

  const before = graph.epoch();
  await edit(repo, "src/auth/login.ts", "return user.id > 0;", "return user.id > 9;");
  const list = await run("note", "list");
  expect(list.text).toContain("~stale");
  expect((await run("note", "list", "--stale")).text).toBe(list.text);
  const changes = await run("changes", "--since", String(before));
  expect(changes.text).toMatch(/^changes since epoch \d+ · 1 symbol change in 1 file · epoch \d+\nM body @\S+ validate {2}src\/auth\/login\.ts:\d+$/);
  expect((await run("changes", "--since", "x")).code).toBe(2);
  expect((await run("changes", "--since", "999999")).text).toMatch(/^no changes since epoch 999999 · epoch \d+ \(epoch 999999 is ahead of the graph/);

  const s1 = await run("show", "src/auth/login.ts#validate", "--session", "cli1");
  const s2 = await run("show", "src/auth/login.ts#validate", "--session", "cli1");
  expect(s1.text).toContain("user.id > 9");
  expect(s2.text).toContain("≡ unchanged since sent");
  expect((await run("show", "src/auth/login.ts#validate", "--session", "cli1", "--fresh")).text).toContain("user.id > 9");
  const c1 = await run("context", "login", "--budget", "1200", "--session", "cli2");
  const c2 = await run("context", "login", "--budget", "1200", "--session", "cli2");
  expect(c1.text).not.toContain("≡ unchanged");
  expect(c2.text).toContain("≡ unchanged");

  expect((await run("note", "add", "validate", "unattributed", "--author")).code).toBe(2);
  expect((await run("note", "rm", "#1")).text).toBe("removed note #1");
  expect((await run("note", "rm", "1")).code).toBe(1);
  expect((await run("note", "rm", "abc")).code).toBe(2);
});

test("a repo without git history still watches", async () => {
  const repo = await copyFixture();
  const { graph } = await open(repo);
  const watcher = startWatcher(graph);
  cleanups.push(() => watcher.stop());
  const seen = nextEvent(watcher.feed);
  await repo.write("src/util/format2.ts", "export const two = 2;\n");
  const e = await seen;
  expect(e.changes.some((c) => c.kind === "added")).toBe(true);
});

test("watch retains an edit across more than three transient batch failures", async () => {
  const { ParsePool, parseFiles } = await import("../parse/pool.ts");
  const { repo, graph } = await open();
  const pool = new ParsePool(0);
  let attempts = 0;
  pool.parse = async (requests) => {
    if (++attempts <= 3) throw new Error("transient parser failure");
    return parseFiles(requests);
  };
  const errors: unknown[] = [];
  const watcher = startWatcher(graph, { pool, debounceMs: 5, onError: (e) => errors.push(e) });
  cleanups.push(async () => { await watcher.stop(); pool.close(); });
  const event = nextEvent(watcher.feed);
  await edit(repo, "src/auth/login.ts", '"invalid user"', '"retry recovered"');
  expect((await event).epoch).toBeGreaterThan(1);
  expect(errors).toHaveLength(3);
  expect(attempts).toBe(4);
});

test("CLI feeds report omissions and flag-like note text survives --", async () => {
  const { repo, graph } = await open();
  await repo.write("new.ts", "export function first() {}\nexport function second() {}\n");
  await indexRepo(graph);
  const out: string[] = [];
  const run = (args: string[]) => main([...args, "--root", repo.root, "--no-refresh"], (s) => out.push(s));
  await run(["changes", "--since", "1", "--limit", "1"]);
  expect(out.pop()).toContain("older change omitted; sgx changes --since 1 --limit 2");
  await run(["changes", "--since", "1", "--limit", "1", "--json"]);
  expect(JSON.parse(out.pop()!).omitted).toBe(1);
  await main(["--root", repo.root, "note", "add", "first", "--", "--json", "--x"], (s) => out.push(s));
  expect(out.pop()).toContain("--json --x");
});

test("`watch --json` emits ready, then an epoch for an edit made on that signal", async () => {
  const { repo } = await open();
  const lines: string[] = [];
  const epoch = Promise.withResolvers<void>();
  const stop = Promise.withResolvers<void>();
  // An editor, a script or the end-to-end run writes the moment it sees `ready`, which is why the
  // command registers its filesystem hooks before announcing readiness. This exercises that path
  // but does not prove the ordering: the window it closes is wide enough to lose an edit on Linux's
  // recursive inotify and too narrow to observe on FSEvents, so the guarantee lives in the code.
  const out = (text: string) => {
    lines.push(text);
    if (text.includes('"event":"ready"')) {
      void Bun.file(join(repo.root, "src/auth/login.ts"))
        .text()
        .then((t) => Bun.write(join(repo.root, "src/auth/login.ts"), t.replace('"invalid user"', '"invalid user now"')));
    }
    if (text.includes('"event":"epoch"')) epoch.resolve();
  };
  const running = main(["watch", "--json", "--root", repo.root], out);
  cleanups.push(async () => {
    process.emit("SIGTERM");
    stop.resolve();
    await running;
  });
  const timer = setTimeout(() => epoch.reject(new Error(`no epoch after the ready signal:\n${lines.join("\n")}`)), 15_000);
  try {
    await epoch.promise;
  } finally {
    clearTimeout(timer);
  }
  expect(lines[0]).toContain('"event":"ready"');
  expect(lines.some((l) => l.includes('"event":"epoch"'))).toBe(true);
});
