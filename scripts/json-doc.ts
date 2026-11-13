/**
 * Fill the example blocks in docs/json.md with each command's `--json` output against the contract
 * fixture (test/helpers/json-contract.ts). Arrays are cut to their first two items; the fixture's
 * temporary paths are replaced with /work/app and /home/dev. `bun run json-doc` after a shape changes.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CONTRACT, contractRepo, runJson } from "../test/helpers/json-contract.ts";

const DOC = join(import.meta.dir, "..", "docs", "json.md");
const checkout = join(import.meta.dir, "..");

const trim = (v: unknown): unknown => (Array.isArray(v) ? v.slice(0, 2).map(trim) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, trim(x)])) : v);

const repo = await contractRepo();
let doc = readFileSync(DOC, "utf8");
try {
  for (const c of CONTRACT) {
    const value = await runJson(repo.root, repo.home, c.args);
    const text = JSON.stringify(trim(value), null, 2)
      .replaceAll(repo.root, "/work/app")
      .replaceAll(repo.root.replace(/^\/private/, ""), "/work/app")
      .replaceAll(repo.home, "/home/dev")
      .replaceAll(process.execPath, "bun")
      .replaceAll(checkout, "/path/to/sgx")
      .replaceAll(/-private-var-folders-[\w-]+-T-sgx-mini-\w+/g, "-work-app");
    const open = `<!-- json:${c.name} -->`;
    const close = `<!-- /json:${c.name} -->`;
    const a = doc.indexOf(open);
    const b = doc.indexOf(close);
    if (a < 0 || b < a) throw new Error(`docs/json.md has no ${open} … ${close} block`);
    const command = `sgx ${c.args.map((x) => (/\s/.test(x) ? `"${x}"` : x)).join(" ")} --json`;
    doc = `${doc.slice(0, a + open.length)}\n\`\`\`sh\n${command}\n\`\`\`\n\n\`\`\`json\n${text}\n\`\`\`\n${doc.slice(b)}`;
  }
  writeFileSync(DOC, doc);
  console.log(`wrote ${CONTRACT.length} examples to docs/json.md`);
} finally {
  await repo.cleanup();
}
