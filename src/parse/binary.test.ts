import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FIXTURE_MINI } from "../../test/helpers/repo.ts";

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
