/**
 * Prove the npm package works without this checkout: pack it, install the tarball into an empty
 * directory under the system temp dir, and run each command against a scratch repository there.
 * `bun run pack-check`; CI runs it on every push. Exits 1 on the first failure.
 */
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { modelDir } from "../src/search/vectors.ts";

const checkout = join(import.meta.dir, "..");
const work = realpathSync(mkdtempSync(join(tmpdir(), "sgx-pack-")));
const keep = process.argv.includes("--keep");
const GIT = { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "Dev", GIT_AUTHOR_EMAIL: "dev@example.com", GIT_COMMITTER_NAME: "Dev", GIT_COMMITTER_EMAIL: "dev@example.com" };

function run(cmd: string[], cwd: string, env: Record<string, string> = {}): string {
  const r = Bun.spawnSync(cmd, { cwd, env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(`${cmd.join(" ")} exited ${r.exitCode}\n${r.stderr.toString()}${r.stdout.toString()}`);
  return r.stdout.toString();
}

function check(what: string, ok: boolean, detail = ""): void {
  if (!ok) throw new Error(`${what}${detail ? `: ${detail}` : ""}`);
  console.log(`ok  ${what}`);
}

try {
  run(["bun", "pm", "pack", "--destination", work, "--quiet"], checkout);
  const tarball = join(work, readFileSync(join(checkout, "package.json"), "utf8").match(/"name": "([^"]+)"/)![1]! + `-${JSON.parse(readFileSync(join(checkout, "package.json"), "utf8")).version}.tgz`);
  check("bun pm pack", Bun.file(tarball).size > 0, tarball);

  const install = join(work, "install");
  mkdirSync(install);
  writeFileSync(join(install, "package.json"), JSON.stringify({ name: "pack-check", private: true }));
  run(["bun", "add", tarball], install);
  const sgx = join(install, "node_modules", ".bin", "sgx");
  check("installed bin", Bun.file(sgx).size > 0);

  const repo = join(work, "repo");
  mkdirSync(join(repo, "src"), { recursive: true });
  mkdirSync(join(repo, "test"));
  writeFileSync(join(repo, "src", "store.ts"), "/** Sessions by token. */\nconst sessions = new Map<string, string>();\n\nexport function save(token: string, user: string): void {\n  sessions.set(token, user);\n}\n");
  writeFileSync(join(repo, "src", "login.ts"), 'import { save } from "./store.ts";\n\n/** Log a user in. */\nexport function login(user: string): string {\n  const token = `${user}-${Date.now()}`;\n  save(token, user);\n  return token;\n}\n');
  writeFileSync(join(repo, "test", "login.test.ts"), 'import { expect, test } from "bun:test";\nimport { login } from "../src/login.ts";\n\ntest("login returns a token", () => expect(login("ada")).toContain("ada"));\n');
  run(["git", "init", "-q", "-b", "main"], repo, GIT);
  run(["git", "add", "-A"], repo, GIT);
  run(["git", "commit", "-q", "-m", "initial"], repo, GIT);

  // PATH with only bun and the system tools, so no other sgx is found: init must then write
  // `bunx sgx.sh`, never a node_modules path.
  const home = join(work, "home");
  mkdirSync(home);
  // Under `bun run`, the running bun can be node_modules/bun/bin/bun.exe, so link it as `bun`.
  const bin = join(work, "bin");
  mkdirSync(bin);
  symlinkSync(process.execPath, join(bin, "bun"));
  // The embedding model is shared with this machine's cache, so only the first pack check downloads it.
  const env = { ...GIT, SGX_UPDATE_CHECK: "0", HOME: home, SGX_CONFIG_DIR: join(home, ".config", "sgx"), PATH: [bin, "/usr/bin", "/bin"].join(":"), SGX_MODEL_DIR: modelDir() };
  const sgxRun = (...args: string[]) => run([sgx, ...args], repo, env);

  sgxRun("init", "--claude");
  const settings = readFileSync(join(repo, ".claude", "settings.json"), "utf8");
  check("init --claude writes bunx sgx.sh", settings.includes('"bunx sgx.sh hook"') && !settings.includes("node_modules"), settings);
  check("init --claude adds the MCP server", JSON.parse(readFileSync(join(repo, ".mcp.json"), "utf8")).mcpServers.sgx.command === "bunx");
  const indexed = JSON.parse(sgxRun("index", "--json"));
  check("index", indexed.symbols > 0);
  check("read exact source", JSON.parse(sgxRun("read", "src/login.ts#login", "src/store.ts:1-2", "--json")).readings.length === 2);
  check("explore dependencies", sgxRun("explore", "login").includes("src/store.ts"));
  check("toggle off from a subdirectory", JSON.parse(run([sgx, "toggle", "--json"], join(repo, "src"), env)).enabled === false);
  check("toggle on", JSON.parse(sgxRun("toggle", "--json")).enabled === true);
  check("doctor", JSON.parse(sgxRun("doctor", "--json")).index.status === "current");
  check("trace", JSON.parse(sgxRun("trace", "login", "--json")).steps.some((s: { to: { qualname: string } }) => s.to.qualname === "save"));
  check("impact", JSON.parse(sgxRun("impact", "save", "--json")).steps.some((s: { from: { qualname: string } }) => s.from.qualname === "login"));
  check("across", JSON.parse(sgxRun("across", "login", "--repo", ".", "--json")).projects.length === 1);
  check("learn", JSON.parse(sgxRun("learn", "--dry-run", "--json")).dryRun);
  check("feedback", JSON.parse(sgxRun("feedback", "helpful", "src/login.ts", "sign in", "--json")).rating === "helpful");
  check("metrics", JSON.parse(sgxRun("metrics", "--json")).helpful === 1);
  // onnxruntime-node and the tokenizer come in as optional dependencies of the package.
  check("index embeds with the optional runtime", indexed.vectors?.current > 0, JSON.stringify(indexed));
  check("find", JSON.parse(sgxRun("find", "where is a session saved", "--json")).hits.some((h: { qualname: string }) => h.qualname));
  const context = sgxRun("context", "rename login to signIn everywhere", "--json");
  check("context", JSON.parse(context).sections.includes("named"), context);
  check("symbols", JSON.parse(sgxRun("symbols", "src/login.ts", "--json")).some((s: { qualname: string }) => s.qualname === "login"));
  check("ask", JSON.parse(sgxRun("ask", "how does login save a session", "--json")).symbols.length > 0);
  check("brief", JSON.parse(sgxRun("brief", "src/store.ts", "--json"))[0].callers.count === 1);
  sgxRun("note", "rule", "Tokens are unique per login", "--on", "src/login.ts#login");
  writeFileSync(join(repo, "src", "store.ts"), readFileSync(join(repo, "src", "store.ts"), "utf8").replace("sessions.set(token, user);", "if (!sessions.has(token)) sessions.set(token, user);"));
  check("review", JSON.parse(sgxRun("review", "--json")).symbols.some((s: { qualname: string }) => s.qualname === "save"));
  check("sessions", Array.isArray(JSON.parse(sgxRun("sessions", "--json"))));
  check("hook", run(["sh", "-c", `echo '{"hook_event_name":"SessionStart","session_id":"x"}' | ${sgx} hook`], repo, env) !== undefined);

  // The UI builds in-process; a page without Tailwind's utilities means the build lost the plugin.
  const ui = Bun.spawn([sgx, "ui", "--port", "4899"], { cwd: repo, env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe" });
  try {
    let url = "";
    const reader = ui.stdout.getReader();
    for (let text = ""; !url; ) {
      const { value, done } = await reader.read();
      if (done) throw new Error("sgx ui exited before listening");
      text += new TextDecoder().decode(value);
      url = /listening on (http\S+)/.exec(text)?.[1] ?? "";
    }
    const html = await (await fetch(url)).text();
    const css = /href="([^"]+\.css)"/.exec(html)?.[1];
    const js = /src="([^"]+\.js)"/.exec(html)?.[1];
    check("ui serves the page", !!css && !!js, html.slice(0, 300));
    check("ui CSS has Tailwind utilities", (await (await fetch(new URL(css!, url))).text()).includes(".flex{display:flex}"));
    check("ui serves the script", (await fetch(new URL(js!, url))).ok);
    check("ui API answers", (await fetch(new URL("/api/notes", url))).ok);
  } finally {
    ui.kill();
  }

  // MCP over stdio: initialize, then list the tools.
  const mcp = Bun.spawn([sgx, "mcp"], { cwd: repo, env: { ...process.env, ...env }, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  try {
    const send = (msg: object) => mcp.stdin.write(`${JSON.stringify(msg)}\n`);
    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "pack-check", version: "0" } } });
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    await mcp.stdin.flush();
    const reader = mcp.stdout.getReader();
    let text = "";
    const deadline = Date.now() + 20_000;
    while (!/"id":2/.test(text) && Date.now() < deadline) {
      const { value, done } = await reader.read();
      if (done) break;
      text += new TextDecoder().decode(value);
    }
    const list = text.split("\n").filter(Boolean).map((l) => JSON.parse(l)).find((m) => m.id === 2);
    check("mcp lists its tools", ["find", "read", "explore"].every(name => list?.result?.tools?.some((t: { name: string }) => t.name === name)), text.slice(0, 300));
  } finally {
    mcp.kill();
  }

  // bunx straight from the tarball, in a directory with no install.
  const bare = join(work, "bare");
  mkdirSync(bare);
  check("bunx from the tarball", run(["bunx", "--package", tarball, "sgx", "--version"], bare).trim() === JSON.parse(readFileSync(join(checkout, "package.json"), "utf8")).version);
  console.log(`pack check passed in ${work}`);
} catch (e) {
  console.error(`pack check failed: ${(e as Error).message}`);
  process.exitCode = 1;
} finally {
  if (!keep) rmSync(work, { recursive: true, force: true });
}
