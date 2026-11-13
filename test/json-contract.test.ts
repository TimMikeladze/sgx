import { afterAll, beforeAll, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CONTRACT, contractRepo, fieldPaths, runJson, type ContractRepo } from "./helpers/json-contract.ts";

// docs/json.md is the contract callers such as dagr code against: every field it shows must still be
// in the output. Regenerate the examples with `bun run json-doc` after adding a field.
const doc = readFileSync(join(import.meta.dir, "..", "docs", "json.md"), "utf8");
const documented = (name: string): unknown => {
  const block = doc.slice(doc.indexOf(`<!-- json:${name} -->`), doc.indexOf(`<!-- /json:${name} -->`));
  const json = /```json\n([\s\S]*?)\n```/.exec(block)?.[1];
  if (!json) throw new Error(`docs/json.md has no example for ${name}`);
  return JSON.parse(json);
};

let repo: ContractRepo;
const outputs = new Map<string, unknown>();
beforeAll(async () => {
  repo = await contractRepo();
  // In order: the note written by `note` is part of what `review` sees.
  for (const c of CONTRACT) outputs.set(c.name, await runJson(repo.root, repo.home, c.args));
}, 120_000);
afterAll(async () => {
  await repo?.cleanup();
});

for (const c of CONTRACT) {
  test(`sgx ${c.args[0]} --json has every field docs/json.md shows`, () => {
    const have = fieldPaths(outputs.get(c.name));
    const missing = [...fieldPaths(documented(c.name))].filter((p) => !have.has(p));
    expect(missing).toEqual([]);
  });
}
