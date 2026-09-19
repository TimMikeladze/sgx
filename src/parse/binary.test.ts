import { expect, test } from "bun:test";
import tailwind from "bun-plugin-tailwind";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { copyFixture, FIXTURE_MINI } from "../../test/helpers/repo.ts";

const root = join(import.meta.dir, "..", "..");

// Compiles the CLI with the worker entrypoint (the same options as scripts/build.ts) and
// runs a parse through the pool from another directory: proves grammars and workers are embedded.
test("compiled binary parses through the worker pool", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cairn-bin-"));
  try {
    const outfile = join(dir, "cairn");
    const built = await Bun.build({
      entrypoints: [join(root, "src/cli.ts"), join(root, "src/parse/worker.ts")],
      compile: { outfile },
      plugins: [tailwind],
    });
    expect(built.success).toBe(true);
    const proc = Bun.spawn([outfile, "parse", FIXTURE_MINI, "--pool", "--workers", "2", "--json", "--root", dir], { cwd: dir, stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    expect(err).toBe("");
    expect(code).toBe(0);
    const results = JSON.parse(out) as { path: string; status: string; symbols: unknown[] }[];
    const login = results.find((r) => r.path.endsWith("src/auth/login.ts"))!;
    expect(login.status).toBe("ok");
    expect(login.symbols.length).toBe(4);
    expect(results.find((r) => r.path.endsWith("greeter.go"))!.symbols.length).toBe(5);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 120_000);

// The compiled binary embeds the UI: `ui` serves the app shell, its bundled assets and the API from one file.
test("compiled binary serves the embedded UI", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cairn-bin-"));
  const repo = await copyFixture();
  let proc: ReturnType<typeof Bun.spawn> | undefined;
  try {
    const outfile = join(dir, "cairn");
    const built = await Bun.build({
      entrypoints: [join(root, "src/cli.ts"), join(root, "src/parse/worker.ts")],
      compile: { outfile },
      plugins: [tailwind],
    });
    expect(built.success).toBe(true);
    proc = Bun.spawn([outfile, "ui", "--port", "0", "--root", repo.root], { cwd: dir, stdout: "pipe", stderr: "pipe" });
    const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader();
    let out = "";
    const deadline = Date.now() + 30_000;
    while (!/http:\/\/127\.0\.0\.1:\d+/.test(out) && Date.now() < deadline) {
      const r = await Promise.race([reader.read(), Bun.sleep(1000).then(() => null)]);
      if (r?.done) break;
      if (r) out += new TextDecoder().decode(r.value);
    }
    const url = out.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
    expect(url).toBeDefined();
    const stats = (await (await fetch(`${url}/api/stats`)).json()) as { files: number };
    expect(stats.files).toBeGreaterThan(5);
    const html = await (await fetch(`${url}/`)).text();
    const assets = [...html.matchAll(/(?:src|href)="([^"]+\.(?:js|css)[^"]*)"/g)].map((m) => m[1]!);
    expect(assets.length).toBeGreaterThanOrEqual(2);
    for (const a of assets) {
      const res = await fetch(new URL(a, `${url}/`));
      expect(res.status).toBe(200);
      expect((await res.text()).length).toBeGreaterThan(100);
    }
  } finally {
    proc?.kill();
    await proc?.exited;
    await repo.cleanup();
    await rm(dir, { recursive: true, force: true });
  }
}, 120_000);
