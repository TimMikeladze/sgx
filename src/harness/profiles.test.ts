import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../cli.ts";
import { configuredKeys, loadConfig, mergeConfig, workerTarget } from "./config.ts";
import { PROFILES, applyProfile, findProfile, profilesOf } from "./profiles.ts";
import { targetOf } from "./target.ts";

const repoDir = (): string => mkdtempSync(join(tmpdir(), "sgx-profiles-"));
const write = (root: string, settings: object): void => {
  mkdirSync(join(root, ".sgx"), { recursive: true });
  writeFileSync(join(root, ".sgx/harness.json"), JSON.stringify(settings));
};

test("a profile sets the cast for every tier and role, and clears an effort a CLI cannot serve", () => {
  const config = applyProfile(PROFILES.codex!, loadConfig(repoDir()));
  expect(workerTarget(config, "deep")).toEqual({ provider: "codex", effort: "xhigh" });
  expect(targetOf(config, { role: "review" })).toEqual({ provider: "codex" });

  // fx advertises no effort, so the tier's own is removed rather than approximated.
  const fx = applyProfile(PROFILES.fx!, loadConfig(repoDir()));
  expect(workerTarget(fx, "standard")).toEqual({ provider: "fx" });

  // A mixed profile is the point of the concept: a different provider per tier and role.
  const mixed = applyProfile(PROFILES.mixed!, loadConfig(repoDir()));
  expect(workerTarget(mixed, "light").provider).toBe("fx");
  expect(workerTarget(mixed, "deep").provider).toBe("codex");
  expect(targetOf(mixed, { role: "review" }).provider).toBe("codex");

  // `cheap` stays on claude and never asks for more than medium: sonnet routinely, opus when deep.
  const cheap = applyProfile(PROFILES.cheap!, loadConfig(repoDir()));
  expect(workerTarget(cheap, "light")).toEqual({ provider: "claude", model: "sonnet", effort: "low" });
  expect(workerTarget(cheap, "deep")).toEqual({ provider: "claude", model: "opus", effort: "medium" });
});

test("a repository's own agents and tiers beat the profile, field by field", () => {
  const root = repoDir();
  write(root, { agents: { review: { provider: "claude" } }, tiers: { deep: { model: "opus" } } });
  const config = applyProfile(PROFILES.codex!, loadConfig(root), configuredKeys(root));
  // The repository wrote these, so they win…
  expect(targetOf(config, { role: "review" }).provider).toBe("claude");
  expect(workerTarget(config, "deep").model).toBe("opus");
  // …but the fields it said nothing about still come from the profile.
  expect(workerTarget(config, "deep").provider).toBe("codex");
  expect(workerTarget(config, "light")).toEqual({ provider: "codex", effort: "low" });
});

test("a repository can declare its own profile, and a name it uses replaces a built-in", () => {
  const config = mergeConfig({
    profile: "house",
    profiles: {
      house: { description: "glm for the routine", tiers: { light: { provider: "glm", effort: null }, deep: { provider: "claude", effort: "high" } } },
      codex: { tiers: { deep: { provider: "codex", model: "gpt-6-astra" } } },
    },
  });
  const house = findProfile(config, "house")!;
  expect(workerTarget(applyProfile(house, config), "light")).toEqual({ provider: "glm" });
  expect(workerTarget(applyProfile(findProfile(config, "codex")!, config), "deep").model).toBe("gpt-6-astra");
  expect(profilesOf(config).claude).toEqual(PROFILES.claude!);
});

test("sgx build profiles lists the casts, and an unknown one is an error rather than a run", async () => {
  const root = repoDir();
  const out: string[] = [];
  const cwd = process.cwd();
  process.chdir(root);
  try {
    expect(await main(["build", "profiles", "--json"], (t) => out.push(t))).toBe(0);
    const listed = JSON.parse(out.join("")) as { active: string | null; profiles: { name: string }[] };
    expect(listed.profiles.map((p) => p.name)).toEqual(Object.keys(PROFILES));
    expect(listed.active).toBe(null);
    expect(await main(["build", "a thing", "--profile", "nope"], () => {})).toBe(2);
  } finally {
    process.chdir(cwd);
  }
});
