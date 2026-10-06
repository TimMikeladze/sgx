import { expect, test } from "bun:test";
import tailwind from "bun-plugin-tailwind";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { adhocSign, cosmosGlCompat } from "../../scripts/build-plugins.ts";
import { copyFixture, FIXTURE_MINI } from "../../test/helpers/repo.ts";

const root = join(import.meta.dir, "..", "..");

/**
 * A freshly compiled binary is not always runnable the instant `Bun.build({ compile })`
 * resolves: spawning it immediately can yield a process that starts and then never speaks.
 * Probe with `--version` until it answers, so the tests below run a binary that is ready.
 */
async function awaitRunnable(outfile: string, deadlineMs = 30_000): Promise<void> {
  const deadline = Date.now() + deadlineMs;
  while (Date.now() < deadline) {
    const probe = Bun.spawn([outfile, "--version"], { stdout: "pipe", stderr: "pipe" });
    const settled = await Promise.race([
      Promise.all([new Response(probe.stdout).text(), probe.exited]),
      Bun.sleep(2000).then(() => null),
    ]);
    probe.kill();
    if (settled && settled[1] === 0 && settled[0].trim()) return;
    await Bun.sleep(250);
  }
  throw new Error(`compiled binary at ${outfile} never became runnable`);
}

// Compiles the CLI with the worker entrypoint (the same options as scripts/build.ts) and
// runs a parse through the pool from another directory: proves grammars and workers are embedded.
test("compiled binary parses through the worker pool", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sgx-bin-"));
  try {
    const outfile = join(dir, "sgx");
    const built = await Bun.build({
      entrypoints: [join(root, "src/cli.ts"), join(root, "src/parse/worker.ts")],
      compile: { outfile },
      plugins: [tailwind, cosmosGlCompat(root)],
    });
    expect(built.success).toBe(true);
    adhocSign(outfile);
    const proc = Bun.spawn([outfile, "parse", FIXTURE_MINI, "--pool", "--workers", "2", "--json", "--root", dir], { cwd: dir, stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    expect(err).toBe("");
    expect(code).toBe(0);
    const results = JSON.parse(out) as { path: string; status: string; symbols: unknown[] }[];
    const login = results.find((r) => r.path.endsWith("src/auth/login.ts"))!;
    expect(login.status).toBe("ok");
    expect(login.symbols.length).toBe(4);
    expect(results.find((r) => r.path.endsWith("greeter.go"))!.symbols.length).toBe(5);

    const samples = join(dir, "languages");
    await mkdir(samples);
    const sources: Record<string, string> = {
      "lib.rs": "pub struct User; pub fn make() -> User { User }\n",
      "User.cs": "public class User { public void Save() {} }\n",
      "User.java": "public class User { public void save() {} }\n",
      "user.php": "<?php class User { public function save(): void {} }\n",
      "user.rb": "class User\n def save() end\nend\n",
      "app.lua": "function run() return 1 end\n",
      "main.rkt": "#lang racket\n(struct user (name))\n",
      "config.json": '{"scripts":{"build":"bun run build"}}\n',
      "config.yaml": "jobs:\n  build:\n    steps: []\n",
      "README.md": "# Guide\n",
      "index.html": '<main id="app"></main>\n',
      "site.css": ".card { color: red; }\n",
    };
    await Promise.all(Object.entries(sources).map(([path, source]) => writeFile(join(samples, path), source)));
    const multi = Bun.spawn([outfile, "parse", samples, "--json", "--root", dir], { cwd: dir, stdout: "pipe", stderr: "pipe" });
    const [multiOut, multiErr, multiCode] = await Promise.all([new Response(multi.stdout).text(), new Response(multi.stderr).text(), multi.exited]);
    expect(multiErr).toBe("");
    expect(multiCode).toBe(0);
    const parsed = JSON.parse(multiOut) as { path: string; status: string; symbols: unknown[] }[];
    expect(parsed.map((r) => r.status)).toEqual(Array(12).fill("ok"));
    expect(parsed.every((r) => r.symbols.length > 1)).toBe(true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 120_000);

// The compiled binary embeds the UI: `ui` serves the app shell, its bundled assets and the API from one file.
test("compiled binary serves the embedded UI", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sgx-bin-"));
  const repo = await copyFixture();
  let proc: ReturnType<typeof Bun.spawn> | undefined;
  try {
    const outfile = join(dir, "sgx");
    const built = await Bun.build({
      entrypoints: [join(root, "src/cli.ts"), join(root, "src/parse/worker.ts")],
      compile: { outfile },
      plugins: [tailwind, cosmosGlCompat(root)],
    });
    expect(built.success).toBe(true);
    adhocSign(outfile);
    await awaitRunnable(outfile);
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
