import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { main } from "../cli.ts";
import { fixtureWithHistory, GIT_ENV, type TempRepo } from "../../test/helpers/repo.ts";
import { McpSession } from "./session.ts";
import { AGENT_HIDDEN, ALWAYS_LOADED, INSTRUCTIONS } from "./instructions.ts";
import { createMcpServer, renderSchemaCost, schemaCost } from "./server.ts";
import { autoEnabled, recover } from "./recover.ts";

const TOOL_NAMES = ["changes", "check", "context", "docs", "edit", "find", "flavors", "git", "impact", "lookup_candidates", "lookup_materialize", "mindmap", "note", "outline", "pr", "recall", "search", "show", "status", "verify_edit", "where"];

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function connectStdio(repo: TempRepo): Promise<Client> {
  const client = new Client({ name: "test", version: "0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(import.meta.dir, "..", "cli.ts"), "mcp", "--root", repo.root],
    env: { ...process.env, ...GIT_ENV } as Record<string, string>,
    stderr: "pipe",
  });
  await client.connect(transport);
  cleanups.push(() => client.close());
  return client;
}

async function connectInMemory(repo: TempRepo, name = "test"): Promise<{ client: Client; session: McpSession }> {
  const session = new McpSession(repo.root);
  const server = createMcpServer(session);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name, version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  cleanups.push(async () => {
    await client.close();
    await server.close();
    await session.close();
    await repo.cleanup();
  });
  return { client, session };
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}): Promise<{ text: string; isError: boolean }> {
  const res = (await client.callTool({ name, arguments: args })) as { content: { type: string; text: string }[]; isError?: boolean };
  return { text: res.content.map((c) => c.text).join(""), isError: res.isError === true };
}

test("over stdio: initialize, tools/list returns the registered tools, tools/call returns spec-format text", async () => {
  const repo = await fixtureWithHistory();
  cleanups.push(() => repo.cleanup());
  const client = await connectStdio(repo);
  expect(client.getServerVersion()?.name).toBe("sgx");
  // initialize carries the instructions the client puts in the agent's system prompt; without them the tools go unused.
  expect(client.getInstructions()).toBe(INSTRUCTIONS);
  for (const name of ["where", "outline", "show", "context", "impact"]) expect(client.getInstructions()).toContain(name);

  const { tools } = await client.listTools();
  expect(tools.map((t) => t.name).sort()).toEqual(TOOL_NAMES);
  for (const t of tools) expect(t.description!.length).toBeGreaterThan(10);
  // The tools an agent needs before its first search ask a deferring client to load them up front.
  const marked = tools.filter((t) => t._meta?.["anthropic/alwaysLoad"] === true).map((t) => t.name).sort();
  expect(marked).toEqual([...ALWAYS_LOADED].filter((n) => TOOL_NAMES.includes(n)).sort());
  expect(marked).toContain("search");
  expect(tools.find((t) => t.name === "note")?._meta).toBeUndefined();
  // Schema noise no client reads is not sent: it is paid for on every tool, every session.
  for (const t of tools) {
    expect(t.inputSchema).not.toHaveProperty("$schema");
    expect(t).not.toHaveProperty("execution");
  }

  const found = await call(client, "find", { query: "login" });
  expect(found.isError).toBe(false);
  expect(found.text).toMatch(/^@\w+ +fn +login\(user: User, opts: LoginOpts = \{\}\): Session +src\/auth\/login\.ts:17$/m);
  expect(found.text).toContain("src/auth/login.ts:");
  expect(found.text).toMatch(/\n· epoch \d+$/);

  const out = await call(client, "outline", { path: "src/auth/login.ts" });
  expect(out.text).toContain("src/auth/login.ts ·");
  expect(out.text).toMatch(/\n· epoch \d+$/);
});

test("tools: show dedupes through the ledger, context, impact, check, note, changes", async () => {
  const repo = await fixtureWithHistory();
  const { client } = await connectInMemory(repo);
  const handle = /^(@\w+) +fn +login\(/m.exec((await call(client, "find", { query: "login" })).text)![1]!;

  const first = await call(client, "show", { handles: [handle] });
  expect(first.text).toContain("export function login(user: User, opts: LoginOpts = {}): Session {");
  const second = await call(client, "show", { handles: [handle] });
  expect(second.text).toMatch(new RegExp(`^${handle} login ≡ unchanged since sent \\(epoch \\d+\\)`));
  expect(second.text).not.toContain("throw new Error");
  const fresh = await call(client, "show", { handles: [handle], fresh: true });
  expect(fresh.text).toContain("throw new Error");
  const missing = await call(client, "show", { handles: ["@nope0"] });
  expect(missing.isError).toBe(true);
  expect(missing.text).toContain("no symbol matches");
  const part = await call(client, "show", { handles: [handle], around: "invalid user", fresh: true });
  expect(part.text).toMatch(/^\S+ fn login .* · \d+ of \d+ lines/);
  expect(part.text).toMatch(/\n\d+\| +throw new Error\("invalid user"\);/);
  expect((await call(client, "show", { handles: [handle], range: "late" })).isError).toBe(true);

  const hits = await call(client, "search", { query: "invalid user" });
  expect(hits.text).toContain(`${handle} fn login`);
  expect((await call(client, "search", { query: "/(/" })).isError).toBe(true);

  const ctx = await call(client, "context", { task: "fix login retries", budget: 1500 });
  expect(ctx.text).toMatch(/^context · ~[\d,]+\/1,500 tok/);

  const imp = await call(client, "impact", { target: handle });
  expect(imp.text).toMatch(/\d+ callers? in \d+ files?/);
  // No target is not an error: it means the working diff (docs/routing.md).
  expect((await call(client, "impact", {})).text).toContain("no changed symbols");
  expect((await call(client, "impact", { diff: true })).text).toContain("no changed symbols");

  expect((await call(client, "check", { scope: "diff" })).text).toMatch(/^check ok/);
  expect((await call(client, "check", { scope: "all" })).text).toContain("dead-export");

  const note = await call(client, "note", { handle, text: "retries twice" });
  expect(note.text).toMatch(new RegExp(`^#\\d+ ${handle} login`));
  expect((await call(client, "outline", { path: "src/auth/login.ts" })).text).toContain("note: retries twice");
  expect((await call(client, "note", { handle: "@nope0", text: "x" })).isError).toBe(true);

  expect((await call(client, "changes")).text).toMatch(/^no changes since epoch \d+ · epoch \d+/);
  expect((await call(client, "flavors", { evidence: false })).text).toContain("no flavors detected");
});

test("edit writes by handle, and a later show sends the new body rather than a reference", async () => {
  const repo = await fixtureWithHistory();
  const { client } = await connectInMemory(repo);
  const handle = /^(@\w+) +fn +login\(/m.exec((await call(client, "find", { query: "login" })).text)![1]!;
  expect((await call(client, "show", { handles: [handle] })).text).toContain("invalid user");

  const r = await call(client, "edit", { handle, old: "invalid user", new: "unknown user" });
  expect(r.isError).toBe(false);
  expect(r.text).toContain('+    throw new Error("unknown user");');
  expect(await Bun.file(join(repo.root, "src/auth/login.ts")).text()).toContain("unknown user");
  const again = await call(client, "show", { handles: [handle] });
  expect(again.text).not.toContain("unchanged since sent");
  expect(again.text).toContain("unknown user");

  const bad = await call(client, "edit", { handle, old: "user", new: "x" });
  expect(bad.isError).toBe(true);
  expect(bad.text).toMatch(/appears \d+ times/);
});

test("SGX_EDIT=0 leaves edit out of tools/list", async () => {
  const prev = process.env.SGX_EDIT;
  process.env.SGX_EDIT = "0";
  try {
    const cost = await schemaCost();
    expect(cost.tools.map((t) => t.name)).not.toContain("edit");
  } finally {
    if (prev === undefined) delete process.env.SGX_EDIT;
    else process.env.SGX_EDIT = prev;
  }
});

test("changes reports an edit made after the session started, then only what is newer", async () => {
  const repo = await fixtureWithHistory();
  const { client } = await connectInMemory(repo);
  await call(client, "changes");
  const file = join(repo.root, "src/auth/login.ts");
  await Bun.write(file, (await Bun.file(file).text()).replace("opts: LoginOpts = {}", "opts: LoginOpts = {}, extra = 1"));
  // The watcher picks the edit up; the tool waits for it to settle.
  let text = "";
  for (let i = 0; i < 40 && !text.includes("M sig"); i++) {
    text = (await call(client, "changes")).text;
    if (!text.includes("M sig")) await Bun.sleep(100);
  }
  expect(text).toMatch(/M sig +@\w+ login\(user: User, opts: LoginOpts = \{\}\): Session → login\(user: User, opts: LoginOpts = \{\}, extra = 1\): Session/);
  expect((await call(client, "changes")).text).toContain("no changes since");
});

test("schema cost: every tool, sizes measured on the real tools/list, CLI prints them", async () => {
  const cost = await schemaCost();
  expect(cost.tools.map((t) => t.name).sort()).toEqual(TOOL_NAMES);
  expect(cost.bytes).toBeGreaterThan(500);
  // ~2k tok a session. `search` earns its ~250 bytes by replacing grep (docs/token-budget.md P2);
  // `edit` its ~400 (~100 tok a session) by replacing heredoc edits, whose output p50 was ~426 tok
  // an edit at ~5x the price of input (P3). The four tools marked `anthropic/alwaysLoad` carry ~38
  // bytes each so a deferring client has them before the first search; the rest load on first use.
  // `verify_edit` (2026-09-22) is the 21st tool: ~100 bytes, no arguments, for one verdict on an edit.
  // `mindmap` (2026-10-05, docs/companion.md) is the 22nd: ~870 bytes, always loaded, because the map
  // the user watches only stays current if the agent can write it without a ToolSearch first.
  expect(cost.bytes).toBeLessThan(7650);
  expect(cost.tokens).toBe(Math.ceil(cost.tokens));
  expect(renderSchemaCost(cost)).toContain("tok (est.)");
  const out: string[] = [];
  expect(await main(["mcp", "--schema-cost"], (t) => out.push(t))).toBe(0);
  expect(out[0]).toMatch(/^sgx mcp schema · 21 tools · [\d,]+ bytes · ~[\d,]+ tok \(est\.\)/);
  const json: string[] = [];
  await main(["mcp", "--schema-cost", "--json"], (t) => json.push(t));
  expect(JSON.parse(json[0]!).tools).toHaveLength(TOOL_NAMES.length);
});

test("no tool dead-ends: where falls back to names, outline suggests near misses, status reports freshness", async () => {
  const repo = await fixtureWithHistory();
  const { client } = await connectInMemory(repo);

  // The fixture has no semantic layer, which used to be an error telling the agent to run `sgx enrich`.
  const w = await call(client, "where", { query: "login" });
  expect(w.isError).toBe(false);
  expect(w.text).toContain("no semantic layer here");
  expect(w.text).toMatch(/@\w+ +fn +login\(/);
  // A question nothing in the repository matches is still an honest failure.
  expect((await call(client, "where", { query: "kubernetes sidecar injection" })).isError).toBe(true);

  const many = await call(client, "outline", { paths: ["src/auth/login.ts", "src/auth/nope.ts"] });
  expect(many.isError).toBe(false);
  expect(many.text).toContain("src/auth/login.ts ·");
  expect(many.text).toContain("did you mean");
  expect((await call(client, "outline", { paths: ["does/not/exist.ts"] })).isError).toBe(true);

  const st = await call(client, "status", {});
  expect(st.text).toMatch(/^epoch \d+/);
  expect(st.text).toContain("`where` falls back to name search");
  const sized = await call(client, "status", { paths: ["src/auth"] });
  expect(sized.text).toMatch(/src\/auth\/login\.ts +\d+ lines +\d+ sym +~\d/);
  expect(sized.text).toContain("reading them all ~");
});

test("auto mode repairs a failed call and records it apart from an error", async () => {
  const repo = await fixtureWithHistory();
  const { client, session } = await connectInMemory(repo);

  // A reference that no longer resolves is answered by name rather than refused.
  const stale = await call(client, "show", { handles: ["src/auth/gone.ts#login"] });
  expect(stale.isError).toBe(false);
  expect(stale.text).toContain("does not resolve — by name instead");
  expect(stale.text).toMatch(/@\w+ +fn +login\(/);

  // A path that matched nothing comes back with the paths that did.
  const near = await call(client, "docs", { target: "src/auth/nope.ts" });
  expect(near.isError).toBe(false);

  // A question with no answer anywhere is still an error: auto mode invents nothing.
  const gone = await call(client, "show", { handles: ["@zzzzz"] });
  expect(gone.isError).toBe(true);

  // Telemetry is off in tests, so the outcome mapping is asserted on the repair itself: a repaired
  // call reports which repair answered, which is what makes it `recovered` rather than `error`.
  const repaired = await recover(session, { text: "no symbol matches 'src/auth/gone.ts#login'", isError: true });
  expect(repaired.repair).toBe("by-name");
  expect(repaired.output.isError).toBeUndefined();
  const unrepaired = await recover(session, { text: "no symbol matches '@zzzzz'", isError: true });
  expect(unrepaired.repair).toBeUndefined();
  expect(unrepaired.output.isError).toBe(true);
});

test("SGX_AUTO=0 turns the repairs off", () => {
  expect(autoEnabled({ SGX_AUTO: "0" })).toBe(false);
  expect(autoEnabled({})).toBe(true);
});

test("a coding agent is not sent the tools it never calls; they still answer, and other clients see them", async () => {
  const { client } = await connectInMemory(await fixtureWithHistory(), "claude-code");
  const listed = (await client.listTools()).tools.map((t) => t.name);
  for (const name of AGENT_HIDDEN) expect(listed).not.toContain(name);
  expect(listed).toContain("search");
  // Jev calls `lookup_*` without listing; a hidden tool is only unlisted.
  expect((await call(client, "flavors")).isError).toBe(false);
  const other = await connectInMemory(await fixtureWithHistory(), "jev");
  expect((await other.client.listTools()).tools.map((t) => t.name)).toContain("lookup_candidates");
});

test("recall takes a since duration and rejects a malformed one", async () => {
  const { client } = await connectInMemory(await fixtureWithHistory());
  expect((await call(client, "recall", { query: "login", since: "2w" })).isError).toBe(false);
  const bad = await call(client, "recall", { query: "login", since: "yesterday" });
  expect(bad.isError).toBe(true);
  expect(bad.text).toContain("30m, 12h, 14d or 2w");
});

test("mindmap tool: agents build the map, cannot freeze it, read the inbox once, and edits under a frozen topic are refused", async () => {
  const { client, session } = await connectInMemory(await fixtureWithHistory());
  const add = await call(client, "mindmap", { action: "add", label: "Auth", symbols: ["login"], note: "sessions" });
  expect(add.isError).toBe(false);
  expect((await call(client, "mindmap", { action: "view" })).text).toContain("Auth [n1]: sessions (1 anchor)");
  expect((await call(client, "mindmap", { action: "add", label: "Ghost", symbols: ["nope"] })).text).toContain("no symbol matches");
  expect((await call(client, "mindmap", { action: "freeze", node: "Auth" })).isError).toBe(true); // the user's control

  // The user freezes it from the page; the agent's edit of a symbol in that file is refused.
  const { graph } = await session.ready();
  const { openRepoMap } = await import("../map/scope.ts");
  openRepoMap(graph).update("Auth", { flags: ["frozen"] }, { by: "human" });
  const handle = graph.db.query<{ handle: string }, []>("SELECT handle FROM symbols WHERE name = 'validate'").get()!.handle;
  const edit = await call(client, "edit", { handle, old: "return false", new: "return true" });
  expect(edit.isError).toBe(true);
  expect(edit.text).toContain('"Auth" is frozen');

  openRepoMap(graph).post("answer", "Use Redis", "n1");
  expect((await call(client, "mindmap", { action: "inbox" })).text).toContain("[answer n1] Use Redis");
  expect((await call(client, "mindmap", { action: "inbox" })).text).toStartWith("nothing from the user");
});
