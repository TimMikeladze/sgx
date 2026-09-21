/**
 * Screenshots of the app a run is building, with the console errors each page logged
 * (docs/ui-runs.md). playwright-core is optional and not a dependency: without it, or without node,
 * a capture is skipped with a note rather than failing anything.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import script from "./capture.mjs" with { type: "text" };

export interface Viewport {
  name: string;
  width: number;
  height: number;
}

export const VIEWPORTS: Viewport[] = [
  { name: "desktop", width: 1440, height: 900 },
  { name: "phone", width: 390, height: 844 },
];

export interface Shot {
  t: number;
  url: string;
  viewport: string;
  /** The PNG's name inside the shots directory; null when the page did not load. */
  file: string | null;
  ok: boolean;
  error?: string;
  title?: string;
  consoleErrors: string[];
}

export type CaptureResult = { shots: Shot[] } | { skipped: string };

/** Where playwright-core can be imported from: the target repository first, then sgx's own tree. */
export function resolvePlaywright(from: string[]): string | null {
  for (const dir of from) {
    try {
      return Bun.resolveSync("playwright-core", dir);
    } catch {}
  }
  return null;
}

export const SHOTS_INDEX = "index.jsonl";

export function readShots(dir: string): Shot[] {
  const file = join(dir, SHOTS_INDEX);
  if (!existsSync(file)) return [];
  const out: Shot[] = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line) as Shot);
    } catch {}
  }
  return out;
}

export async function capture(opts: { url: string; outDir: string; root?: string; viewports?: Viewport[]; timeoutMs?: number }): Promise<CaptureResult> {
  const playwright = resolvePlaywright([opts.root ?? process.cwd(), import.meta.dir, process.cwd()]);
  if (!playwright) return { skipped: "playwright-core is not installed; `bun add -d playwright-core` to take screenshots" };
  const node = Bun.which("node");
  if (!node) return { skipped: "node is not on PATH; the screenshot driver runs under node" };
  mkdirSync(opts.outDir, { recursive: true });
  const t = Date.now();
  const viewports = opts.viewports ?? VIEWPORTS;
  const pages = viewports.map((v) => ({ id: v.name, url: opts.url, viewport: [v.width, v.height], fullPage: false, screenshot: join(opts.outDir, `${t}-${v.name}.png`) }));
  const driver = join(tmpdir(), `sgx-capture-${process.pid}.mjs`);
  writeFileSync(driver, script);
  const proc = Bun.spawn([node, driver], { stdin: new TextEncoder().encode(JSON.stringify({ playwright, pages, timeoutMs: opts.timeoutMs ?? 30000 })), stdout: "pipe", stderr: "pipe" });
  const out = await new Response(proc.stdout).text();
  await proc.exited;
  let parsed: { results?: { id: string; ok: boolean; error?: string; title?: string; consoleErrors?: string[] }[]; error?: string };
  try {
    parsed = JSON.parse(out);
  } catch {
    return { skipped: `the screenshot driver failed: ${(await new Response(proc.stderr).text()).trim().split("\n")[0] ?? "no output"}` };
  }
  if (parsed.error) return { skipped: `the screenshot driver failed: ${parsed.error.split("\n")[0]}` };
  const shots: Shot[] = (parsed.results ?? []).map((r) => ({
    t,
    url: opts.url,
    viewport: r.id,
    file: r.ok ? `${t}-${r.id}.png` : null,
    ok: r.ok,
    ...(r.error ? { error: r.error } : {}),
    ...(r.title ? { title: r.title } : {}),
    consoleErrors: r.consoleErrors ?? [],
  }));
  try {
    appendFileSync(join(opts.outDir, SHOTS_INDEX), shots.map((s) => `${JSON.stringify(s)}\n`).join(""));
  } catch {}
  return { shots };
}
