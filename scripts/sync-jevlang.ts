/**
 * Refresh vendor/jevlang from the sibling JevLang checkout (`bun run sync:jevlang`).
 *
 * sgx depends on `jevlang`, which lives in a private repository beside this one. CI has no
 * checkout of it and no token, so the package is vendored: `package.json` points at
 * vendor/jevlang and this script is the only way it changes. The commit it came from is written
 * to vendor/jevlang/SOURCE so a diff between the two trees is never a mystery.
 */
import { existsSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const source = resolve(root, process.argv[2] ?? "../jev-lang/packages/jevlang");
const target = join(root, "vendor", "jevlang");
if (!existsSync(join(source, "package.json"))) {
  console.error(`sync-jevlang: no package at ${source}`);
  process.exit(1);
}
const rsync = Bun.spawnSync(["rsync", "-a", "--delete", "--exclude", "node_modules", "--exclude", "test", "--exclude", "examples", "--exclude", "package-lock.json", "--exclude", "SOURCE", `${source}/`, `${target}/`]);
if (rsync.exitCode !== 0) {
  console.error(rsync.stderr.toString());
  process.exit(rsync.exitCode);
}
const head = Bun.spawnSync(["git", "-C", source, "rev-parse", "HEAD"]).stdout.toString().trim() || "unknown";
const version = (JSON.parse(await Bun.file(join(source, "package.json")).text()) as { version?: string }).version ?? "unknown";
writeFileSync(join(target, "SOURCE"), `jevlang ${version} from ${source.replace(root, ".")} at ${head}\nsynced ${new Date().toISOString().slice(0, 10)} by scripts/sync-jevlang.ts\n`);
console.log(`vendor/jevlang ← jevlang ${version} @ ${head.slice(0, 7)}`);
