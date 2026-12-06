// Runs from `bun run release` after bumpp has written the new version and before it commits.
// Stamps the changelog with the version, then rebuilds the site, which prints the version.

export function stampChangelog(text: string, version: string): string {
  if (new RegExp(`^## ${version.replaceAll(".", "\\.")}$`, "m").test(text)) return text;
  if (!/^## Unreleased$/m.test(text)) {
    throw new Error(`CHANGELOG.md has no "## Unreleased" or "## ${version}" section: write what changed first`);
  }
  return text.replace(/^## Unreleased$/m, `## ${version}`);
}

if (import.meta.main) {
  const { version } = await Bun.file("package.json").json();
  await Bun.write("CHANGELOG.md", stampChangelog(await Bun.file("CHANGELOG.md").text(), version));
  const site = Bun.spawnSync(["bun", "run", "site"], { stdout: "inherit", stderr: "inherit" });
  if (site.exitCode !== 0) process.exit(site.exitCode ?? 1);
}
