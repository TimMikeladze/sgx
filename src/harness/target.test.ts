import { expect, test } from "bun:test";
import { mergeConfig, workerTarget } from "./config.ts";
import { ENV_KEYS, envTarget, resolveAll, resolveTarget, stepTarget, targetOf } from "./target.ts";

const config = mergeConfig({
  agents: { worker: { provider: "fx" }, review: { provider: "claude", model: "opus" } },
  tiers: {
    deep: { provider: "claude", model: "opus", effort: "high", budgetUsd: 6 },
    standard: { kinds: { docs: { provider: "codex", model: "gpt-5.6-sol" } } },
  },
});

test("a target resolves field by field: role, then tier, then kind", () => {
  // The role chose the provider and the tier says nothing about it, so the role's survives.
  const standard = resolveTarget(config, { role: "worker", tier: "standard" });
  expect(standard.provider).toBe("fx");
  expect(standard.sources.provider).toBe("role");
  expect(standard.effort).toBe("medium");
  expect(standard.sources.effort).toBe("tier");

  // The deep tier names its own provider and model, and they beat the role's.
  const deep = resolveTarget(config, { role: "worker", tier: "deep" });
  expect([deep.provider, deep.model, deep.effort, deep.budgetUsd]).toEqual(["claude", "opus", "high", 6]);
  expect(deep.sources.provider).toBe("tier");

  // A kind is the exception inside a tier: the provider and model change, the effort does not.
  const docs = resolveTarget(config, { role: "worker", tier: "standard", kind: "docs" });
  expect([docs.provider, docs.model]).toEqual(["codex", "gpt-5.6-sol"]);
  expect(docs.sources.model).toBe("kind");
  expect(docs.effort).toBe("medium");
  expect(docs.sources.effort).toBe("tier");
});

test("the environment beats the config, a flow step beats the environment, and a flag beats all", () => {
  const env = { [ENV_KEYS.model]: "sonnet", [ENV_KEYS.budgetUsd]: "2" };
  expect(envTarget(env)).toEqual({ model: "sonnet", budgetUsd: 2 });

  const fromEnv = resolveTarget(config, { role: "worker", tier: "deep", env });
  expect(fromEnv.model).toBe("sonnet");
  expect(fromEnv.sources.model).toBe("env");
  // The provider the tier named is untouched: precedence is per field, not per layer.
  expect(fromEnv.provider).toBe("claude");

  const fromStep = resolveTarget(config, { role: "worker", tier: "deep", env, step: stepTarget({ stage: "work", model: "haiku" }) });
  expect(fromStep.model).toBe("haiku");

  const fromFlag = resolveTarget(config, { role: "worker", tier: "deep", env, step: { model: "haiku" }, flags: { model: "opus-4" } });
  expect(fromFlag.model).toBe("opus-4");
  expect(fromFlag.sources.model).toBe("flag");
});

test("an unconfigured field stays unset, so jev routes it by capability rather than a guess", () => {
  const plain = mergeConfig({});
  const target = resolveTarget(plain, { role: "worker", tier: "light", env: {} });
  expect(target.provider).toBeNull();
  expect(target.model).toBeNull();
  expect(target.sources.provider).toBe("default");
  // The tier still asks for an exact effort, which jev sends or rejects — never lowers.
  expect(target.effort).toBe("low");
  expect(targetOf(plain, { role: "worker", tier: "light", env: {} })).toEqual({ effort: "low" });
});

test("workerTarget is that resolution, and the agents table shows every role and every exception", () => {
  expect(workerTarget(config, "standard", "docs")).toEqual({ provider: "codex", model: "gpt-5.6-sol", effort: "medium" });

  const all = resolveAll(config, { kinds: ["code", "docs"], env: {} });
  expect(all.roles.map((r) => r.role)).toEqual(["plan", "review", "owner"]);
  expect(all.roles.find((r) => r.role === "review")?.target.model).toBe("opus");
  const docs = all.workers.find((w) => w.tier === "standard" && w.kind === "docs");
  expect(docs?.target.provider).toBe("codex");
});
