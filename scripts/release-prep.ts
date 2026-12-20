// Runs from `bun run release` twice. With --check, before bumpp prompts: fails if nothing is written
// for the next version, so a refused release leaves package.json alone. Without it, after bumpp has
// written the new version and before it commits: stamps the changelog with the version, then
// rebuilds the site, which prints the version.

const MISSING = "CHANGELOG.md has no \"## Unreleased\" section: write what changed first";

// Passes when there is an Unreleased section, or the newest section is a version other than the
// current one (written ahead under its number).
export function checkChangelog(text: string, current: string): void {
  if (/^## Unreleased$/m.test(text)) return;
  const newest = text.match(/^## (\S+)$/m)?.[1];
  if (newest && newest !== current) return;
  throw new Error(MISSING);
}

export function stampChangelog(text: string, version: string): string {
  if (new RegExp(`^## ${version.replaceAll(".", "\\.")}$`, "m").test(text)) return text;
  if (!/^## Unreleased$/m.test(text)) {
    throw new Error(`CHANGELOG.md has no "## Unreleased" or "## ${version}" section: write what changed first`);
  }
  return text.replace(/^## Unreleased$/m, `## ${version}`);
}

if (import.meta.main) {
  const { version } = await Bun.file("package.json").json();
  const changelog = await Bun.file("CHANGELOG.md").text();
  if (process.argv.includes("--check")) {
    try {
      checkChangelog(changelog, version);
    } catch (error) {
      console.error((error as Error).message);
      process.exit(1);
    }
    process.exit(0);
  }
  await Bun.write("CHANGELOG.md", stampChangelog(changelog, version));
  const site = Bun.spawnSync(["bun", "run", "site"], { stdout: "inherit", stderr: "inherit" });
  if (site.exitCode !== 0) process.exit(site.exitCode ?? 1);
}
