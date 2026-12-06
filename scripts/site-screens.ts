/**
 * Capture the web UI screenshots the landing page shows, into site/screens/.
 *
 *   bun scripts/site-screens.ts
 *
 * Builds the JSON contract fixture (the mini repository with history, a Claude Code session in a
 * stand-in home directory and an uncommitted change), adds a few notes so the screens have
 * something to show, starts `sgx ui` on it and screenshots each route with headless Chrome at
 * 1440x900, driving Chrome over the DevTools protocol so each shot waits until the page has loaded.
 * `CHROME` names the browser binary; the default is Chrome's macOS app path.
 */
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { contractRepo } from "../test/helpers/json-contract.ts";
import { project } from "./process.ts";

const CHROME = process.env.CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
/** Text the UI shows while a route is still loading; a shot waits until none of it is on the page. */
const LOADING = ["Reading the index", "Running ask", "Diffing against", "Looking through", "Reconnecting", "Loading"];
const CLI = join(project, "src", "cli.ts");
const OUT = join(project, "site", "screens");

/** Route for each screenshot; the file name is the key. */
export const SCREENS: Record<string, string> = {
  project: "#/",
  code: `#/x/${encodeURIComponent("file:src/auth/login.ts")}`,
  memory: "#/memory",
  agents: "#/agents/c0ffee00-0000-4000-8000-000000000000",
  review: "#/review",
  ask: `#/ask?q=${encodeURIComponent("how does login store sessions")}`,
};

if (import.meta.main) {
  const repo = await contractRepo();
  // The stand-in home has no model cache; point at the real one so nothing downloads.
  const env = { ...process.env, HOME: repo.home, SGX_MODEL_DIR: process.env.SGX_MODEL_DIR ?? join(process.env.XDG_CACHE_HOME ?? join(process.env.HOME!, ".cache"), "sgx", "models") };
  const sgx = async (...args: string[]) => {
    const p = Bun.spawn(["bun", CLI, ...args], { cwd: repo.root, env, stdout: "ignore", stderr: "inherit" });
    if ((await p.exited) !== 0) throw new Error(`sgx ${args.join(" ")} failed`);
  };
  await sgx("note", "rule", "login rejects a user with no password", "--on", "src/auth/login.ts#validate", "--body", "An empty password once matched a missing hash. Keep the check before the store is read.");
  await sgx("note", "gotcha", "store.clear drops every session", "--on", "src/auth/store.ts", "--body", "logout clears all sessions, not one. Pass the token.");
  await sgx("note", "concept", "What src/auth is for", "--on", "src/auth", "--body", "Login, logout and the session store. Every session is created in login and removed in logout.", "--status", "accepted");
  await sgx("note", "concept", "What src/util is for", "--on", "src/util", "--body", "Formatting helpers shared by auth and the UI.", "--status", "accepted");
  await sgx("note", "concept", "What src/ui is for", "--on", "src/ui", "--body", "React components; Button renders a formatted label.", "--status", "accepted");
  await sgx("index");

  // `sgx ui` takes the next free port from 4827 and prints it.
  const ui = Bun.spawn(["bun", CLI, "ui"], { cwd: repo.root, env, stdout: "pipe", stderr: "inherit" });
  const reader = ui.stdout.getReader();
  let seen = "";
  let origin = "";
  while (!origin) {
    const { value, done } = await reader.read();
    if (done) throw new Error("sgx ui exited before it listened");
    seen += new TextDecoder().decode(value);
    origin = seen.match(/listening on (http:\/\/\S+)/)?.[1] ?? "";
  }

  mkdirSync(OUT, { recursive: true });
  const profile = join(repo.home, "chrome");
  const chrome = Bun.spawn([CHROME, "--headless=new", "--hide-scrollbars", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "about:blank"], { stdout: "ignore", stderr: "pipe" });
  try {
    const port = await devtoolsPort(chrome.stderr);
    const target = (await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: "PUT" })).json()) as { webSocketDebuggerUrl: string };
    const page = await cdp(target.webSocketDebuggerUrl);
    await page("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    for (const [name, route] of Object.entries(SCREENS)) {
      await page("Page.navigate", { url: `${origin}/${route}` });
      await settle(page);
      const shot = (await page("Page.captureScreenshot", { format: "jpeg", quality: 80 })) as { data: string };
      await Bun.write(join(OUT, `${name}.jpg`), Buffer.from(shot.data, "base64"));
      console.log(`site/screens/${name}.jpg`);
    }
  } finally {
    chrome.kill();
    ui.kill();
    await repo.cleanup();
  }
}

type Send = (method: string, params?: object) => Promise<unknown>;

/** Chrome prints `DevTools listening on ws://127.0.0.1:<port>/...` on stderr once it is ready. */
async function devtoolsPort(stderr: ReadableStream<Uint8Array>): Promise<string> {
  let seen = "";
  for await (const chunk of stderr) {
    seen += new TextDecoder().decode(chunk);
    const port = seen.match(/DevTools listening on ws:\/\/[^:]+:(\d+)\//)?.[1];
    if (port) return port;
  }
  throw new Error(`chrome exited before listening:\n${seen}`);
}

/** One DevTools connection: send a method, get its result. */
async function cdp(url: string): Promise<Send> {
  const ws = new WebSocket(url);
  await new Promise((ok, fail) => ((ws.onopen = ok), (ws.onerror = fail)));
  let id = 0;
  const waiting = new Map<number, (m: { result?: unknown; error?: { message: string } }) => void>();
  ws.onmessage = (e) => {
    const m = JSON.parse(String(e.data));
    waiting.get(m.id)?.(m);
    waiting.delete(m.id);
  };
  return (method, params = {}) =>
    new Promise((ok, fail) => {
      const n = ++id;
      waiting.set(n, (m) => (m.error ? fail(new Error(`${method}: ${m.error.message}`)) : ok(m.result)));
      ws.send(JSON.stringify({ id: n, method, params }));
    });
}

/** Wait until the page shows no loading text and its text stops changing, then a little longer for layout. */
async function settle(page: Send): Promise<void> {
  let last = "";
  let stable = 0;
  for (let i = 0; i < 100 && stable < 3; i++) {
    await Bun.sleep(200);
    const r = (await page("Runtime.evaluate", { expression: "document.body ? document.body.innerText : ''", returnByValue: true })) as { result: { value: string } };
    const text = r.result.value;
    const loading = !text || LOADING.some((l) => text.includes(l));
    stable = !loading && text === last ? stable + 1 : 0;
    last = text;
  }
  await Bun.sleep(400);
}
