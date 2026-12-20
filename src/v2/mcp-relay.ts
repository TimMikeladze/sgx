/**
 * `sgx mcp`: the stdio end hosts launch. Passes each JSON-RPC line to the sgx daemon's `/mcp` and
 * writes the answers back (docs/v2/shared-mcp.md). Loads no index and no model. When no daemon can
 * be started it serves from this process, and moves back once one answers.
 */
import { ensureDaemon, findDaemon, type DaemonInfo } from "./daemon.ts";
import { publishRuntime, tryBuild } from "./runtime.ts";

type Id = string | number;
interface Msg {
  jsonrpc: "2.0";
  id?: Id | null;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: unknown;
}

interface Local {
  send: (m: Msg) => Promise<void>;
  stop: () => void;
}

export interface RelayIO {
  input: NodeJS.ReadableStream;
  write: (line: string) => void;
}

const RETRY_MS = 15_000;
const HEARTBEAT_MS = 30_000;
const INIT_ID = "sgx-relay-init";

function sseMessages(text: string): Msg[] {
  return text.split("\n").filter((l) => l.startsWith("data:")).map((l) => JSON.parse(l.slice(5).trim()) as Msg);
}

export async function relay(
  root: string,
  io: RelayIO = { input: process.stdin, write: (l) => void process.stdout.write(l) },
  env: Record<string, string | undefined> = process.env,
): Promise<void> {
  const session = env.CLAUDE_CODE_SESSION_ID ?? env.CODEX_THREAD_ID ?? "";
  const tools = env.SGX_MCP_TOOLS ?? "";
  let daemon: DaemonInfo | null = null;
  let client = "";
  let protocol = "";
  let init: Msg | undefined;
  let build = "";
  let listed = false;
  let local: Local | null = null;
  let localBuild = "";
  let closed = false;
  const inflight = new Map<Id, AbortController>();

  // Concurrent callers share one start, so a relay never launches two daemons.
  let starting: Promise<DaemonInfo | null> | null = null;
  const ensure = (timeoutMs: number) => (starting ??= ensureDaemon(root, { timeoutMs }).finally(() => (starting = null)));
  const write = (m: Msg) => {
    if (!closed) io.write(JSON.stringify(m) + "\n");
  };
  const fail = (id: Id | null | undefined, message: string) => {
    if (id !== undefined && id !== null) write({ jsonrpc: "2.0", id, error: { code: -32603, message } });
  };
  const seeBuild = (b: string | null | undefined) => {
    if (!b) return;
    // The daemon loaded new code: a client that caches tools should ask again.
    if (build && b !== build && listed) write({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
    build = b;
  };
  const headers = (): Record<string, string> => ({
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "x-sgx-root": encodeURI(root),
    ...(client ? { "x-sgx-client": encodeURIComponent(client) } : {}),
    ...(session ? { "x-sgx-session": session } : {}),
    ...(tools ? { "x-sgx-tools": tools } : {}),
    ...(protocol ? { "mcp-protocol-version": protocol } : {}),
  });
  const heard = (m: Msg, asked: Msg) => {
    if (asked.method === "initialize" && m.result && typeof m.result.protocolVersion === "string") protocol = m.result.protocolVersion;
    write(m);
  };

  const startLocal = async (): Promise<Local> => {
    const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
    const { enabledFor } = await import("./enabled.ts");
    const mcp = await import("./mcp.ts");
    const [a, b] = InMemoryTransport.createLinkedPair();
    let stop!: () => void;
    const until = new Promise<void>((r) => (stop = r));
    const done = enabledFor(root)
      ? mcp.serveV2Mcp(root, a, until)
      : (async () => {
          const s = mcp.idleServer();
          await s.connect(a);
          await until;
          await s.close();
        })();
    done.catch(() => {});
    let handshake: ((m: Msg) => void) | undefined;
    b.onmessage = (m) => {
      const msg = m as Msg;
      if (msg.id === INIT_ID) return handshake?.(msg);
      write(msg);
    };
    await b.start();
    localBuild = tryBuild()?.id ?? "";
    // A client that initialized against the daemon is already past its handshake: replay it here.
    if (init?.id !== undefined && init.id !== null && protocol) {
      const answered = new Promise<Msg>((r) => (handshake = r));
      await b.send({ ...init, id: INIT_ID } as never);
      await answered;
      await b.send({ jsonrpc: "2.0", method: "notifications/initialized" } as never);
    }
    return { send: (m) => b.send(m as never), stop };
  };

  const http = async (msg: Msg, signal: AbortSignal): Promise<boolean> => {
    const deadline = Date.now() + RETRY_MS;
    for (;;) {
      daemon ??= await ensure(Math.max(1000, deadline - Date.now()));
      if (daemon) {
        try {
          const res = await fetch(`http://127.0.0.1:${daemon.port}/mcp`, { method: "POST", headers: headers(), body: JSON.stringify(msg), signal });
          seeBuild(res.headers.get("x-sgx-build"));
          if (res.status === 202) return true;
          const text = await res.text();
          let out: Msg[];
          try {
            out = (res.headers.get("content-type") ?? "").includes("text/event-stream") ? sseMessages(text) : [JSON.parse(text)].flat();
          } catch {
            fail(msg.id, `sgx daemon answered ${res.status}: ${text.slice(0, 200)}`);
            return true;
          }
          for (const m of out) heard(m, msg);
          return true;
        } catch {
          if (signal.aborted) return true;
          daemon = null;
        }
      }
      if (Date.now() >= deadline) return false;
      await Bun.sleep(200);
    }
  };

  const handle = async (msg: Msg) => {
    if (msg.method === "initialize") {
      init = msg;
      const info = msg.params?.clientInfo as { name?: string } | undefined;
      client = info?.name ?? "";
    }
    if (msg.method === "tools/list") listed = true;
    if (msg.method === "notifications/cancelled") inflight.get(msg.params?.requestId as Id)?.abort();
    if (local) return local.send(msg);
    const ctrl = new AbortController();
    const id = msg.id ?? undefined;
    if (id !== undefined) inflight.set(id, ctrl);
    try {
      if (await http(msg, ctrl.signal)) return;
      // No daemon answered: serve from this process until one does.
      local ??= await startLocal();
      await local.send(msg);
    } catch (e) {
      fail(msg.id, `sgx: ${(e as Error).message}`);
    } finally {
      if (id !== undefined) inflight.delete(id);
    }
  };

  const heartbeat = async () => {
    if (local) {
      const d = await ensure(5000);
      if (!d || !local) return;
      daemon = d;
      const old = local;
      local = null;
      seeBuild(d.build);
      if (listed) write({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
      // Calls already sent to the local server still answer through it.
      setTimeout(() => old.stop(), 60_000).unref();
    } else {
      daemon = (await findDaemon()) ?? (await ensure(5000));
      seeBuild(daemon?.build);
    }
    publishRuntime(root, { build: local ? localBuild : build, warning: "" });
  };
  const timer = setInterval(() => void heartbeat().catch(() => {}), HEARTBEAT_MS);
  timer.unref();
  void heartbeat().catch(() => {});

  await new Promise<void>((resolve) => {
    let buf = "";
    io.input.on("data", (chunk: Buffer | string) => {
      buf += chunk.toString();
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let msg: Msg | Msg[];
        try {
          msg = JSON.parse(line);
        } catch {
          write({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
          continue;
        }
        for (const m of [msg].flat()) void handle(m);
      }
    });
    io.input.once("end", resolve);
    io.input.once("close", resolve);
  });
  closed = true;
  clearInterval(timer);
  for (const c of inflight.values()) c.abort();
  (local as Local | null)?.stop();
  publishRuntime(root, null);
}
