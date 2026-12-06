/**
 * Capture the web UI screenshots the landing page shows, into site/screens/.
 *
 *   bun scripts/site-screens.ts
 *
 * Builds the JSON contract fixture (the mini repository with history, a Claude Code session in a
 * stand-in home directory and an uncommitted change), adds a few notes so the screens have
 * something to show, starts `sgx ui` on it and screenshots each route with headless Chrome at
 * 1440x900 in the dark and the light theme, driving Chrome over the DevTools protocol so each shot waits until the page has loaded.
 * `CHROME` names the browser binary; the default is Chrome's macOS app path.
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { contractRepo } from "../test/helpers/json-contract.ts";
import { project } from "./process.ts";

const CHROME = process.env.CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
/** Text the UI shows while a route is still loading; a shot waits until none of it is on the page. */
const LOADING = ["Reading the index", "Running ask", "Diffing against", "Looking through", "Reconnecting", "Loading"];
/** How long one step (Chrome starting, the UI listening, a DevTools call) may take before the run fails. */
const STEP_MS = 30_000;
const CLI = join(project, "src", "cli.ts");
const OUT = join(project, "site", "screens");

/** Each screen is shot once per theme, as `<name>-dark.jpg` and `<name>-light.jpg`. */
export const THEMES = ["dark", "light"] as const;

/** Route for each screenshot; the file name, before the theme, is the key. */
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
  let ui: Bun.Subprocess<"ignore", "pipe", "inherit"> | undefined;
  let chrome: Bun.Subprocess<"ignore", "ignore", "pipe"> | undefined;
  try {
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
    ui = Bun.spawn(["bun", CLI, "ui"], { cwd: repo.root, env, stdin: "ignore", stdout: "pipe", stderr: "inherit" });
    const origin = await withTimeout(firstMatch(ui.stdout, /listening on (http:\/\/\S+)/, "sgx ui exited before it listened"), "sgx ui to listen");

    mkdirSync(OUT, { recursive: true });
    const profile = join(repo.home, "chrome");
    chrome = Bun.spawn([CHROME, "--headless=new", "--hide-scrollbars", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "about:blank"], { stdin: "ignore", stdout: "ignore", stderr: "pipe" });
    const port = await withTimeout(firstMatch(chrome.stderr, /DevTools listening on ws:\/\/[^:]+:(\d+)\//, "chrome exited before listening"), "Chrome to listen");
    const target = (await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: "PUT" })).json()) as { webSocketDebuggerUrl: string };
    const page = await cdp(target.webSocketDebuggerUrl);
    await page("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    // The UI follows the system theme when nothing is stored, so the emulated colour scheme picks it.
    for (const theme of THEMES) {
      await page("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: theme }] });
      for (const [name, route] of Object.entries(SCREENS)) {
        const file = `${name}-${theme}.jpg`;
        await page("Page.navigate", { url: `${origin}/${route}` });
        await settle(page, file);
        const shot = (await page("Page.captureScreenshot", { format: "jpeg", quality: 80 })) as { data: string };
        await Bun.write(join(OUT, file), Buffer.from(shot.data, "base64"));
        console.log(`site/screens/${file}`);
      }
    }
  } finally {
    // Both must be gone before the profile and the repository under them are deleted.
    chrome?.kill();
    ui?.kill();
    await Promise.all([chrome?.exited, ui?.exited]);
    await repo.cleanup().catch((e) => console.error(`cleanup: ${e}`));
  }
}

type Send = (method: string, params?: object) => Promise<unknown>;

/**
 * Read a stream until `pattern` matches and return its first group, then keep reading in the
 * background so the process never blocks on a full pipe.
 */
async function firstMatch(stream: ReadableStream<Uint8Array>, pattern: RegExp, ended: string): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let seen = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) throw new Error(`${ended}:\n${seen}`);
    seen += decoder.decode(value, { stream: true });
    const hit = seen.match(pattern)?.[1];
    if (hit) {
      void (async () => {
        while (!(await reader.read()).done);
      })().catch(() => {});
      return hit;
    }
  }
}

function withTimeout<T>(work: Promise<T>, what: string, ms = STEP_MS): Promise<T> {
  let timer: Timer | undefined;
  const late = new Promise<never>((_, fail) => (timer = setTimeout(() => fail(new Error(`timed out after ${ms} ms waiting for ${what}`)), ms)));
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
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
  // A crashed Chrome closes the socket: fail every call still waiting instead of hanging on it.
  ws.onclose = () => {
    for (const settle of waiting.values()) settle({ error: { message: "DevTools connection closed" } });
    waiting.clear();
  };
  return (method, params = {}) =>
    withTimeout(
      new Promise((ok, fail) => {
        const n = ++id;
        waiting.set(n, (m) => (m.error ? fail(new Error(`${method}: ${m.error.message}`)) : ok(m.result)));
        ws.send(JSON.stringify({ id: n, method, params }));
      }),
      method,
    );
}

/** Wait until the page shows no loading text and its text stops changing, then a little longer for layout. */
async function settle(page: Send, name: string): Promise<void> {
  let last = "";
  let stable = 0;
  for (let i = 0; i < 100 && stable < 3; i++) {
    await Bun.sleep(200);
    const r = (await page("Runtime.evaluate", { expression: "document.body ? document.body.innerText : ''", returnByValue: true })) as { result: { value: string } };
    const text = r.result.value;
    // A line that starts with a loading message, so "Loading" in a note title doesn't count.
    const loading = !text || text.split("\n").some((line) => LOADING.some((l) => line.trim().startsWith(l)));
    stable = !loading && text === last ? stable + 1 : 0;
    last = text;
  }
  if (stable < 3) throw new Error(`site/screens/${name}: the page was still loading after 20 s; nothing was written`);
  await Bun.sleep(400);
}
