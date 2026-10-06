/**
 * The `sgx` Claude Code plugin's command hooks (docs/plugin.md). The plugin (`mod/`) ships every hook
 * sgx can want, statically, each running `sgx hook <sub> --plugin`; this file decides per call
 * whether the hook applies here and with which mode flags, as `mergeSettings` decides per file.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../index/config.ts";
import { sgxHome } from "../workspace/registry.ts";
import { HOOKS, shellQuote, type HookSpec, type WiringMode } from "./init.ts";

/** What `init --global` chose, for hooks that cannot carry it in their command line. */
export interface PluginSettings {
  wiring?: WiringMode;
  syncSources?: boolean;
}

/** The hook sub a spec runs as under the plugin: its `hook <sub>`, or `source-sync`. */
const subOf = (spec: HookSpec) => (spec.args ? "source-sync" : spec.sub);

/** `mod/hooks/hooks.json`: the mod's function hooks plus one command hook per spec. A test keeps the file equal to this. */
export function pluginHooksJson(): unknown {
  const hooks: Record<string, unknown[]> = {};
  for (const spec of HOOKS) {
    (hooks[spec.event] ??= []).push({
      ...(spec.matcher ? { matcher: spec.matcher } : {}),
      hooks: [{ type: "command", command: `"\${CLAUDE_PLUGIN_ROOT}/bin/sgx" hook ${subOf(spec)} --plugin` }],
    });
  }
  return { modules: ["./register.tsx"], hooks };
}

export function readPluginSettings(home = sgxHome()): PluginSettings {
  try {
    const raw = JSON.parse(readFileSync(join(home, "plugin.json"), "utf8"));
    return typeof raw === "object" && raw ? raw : {};
  } catch {
    return {};
  }
}

/** Record the mode and the sgx to run, for the plugin's hooks and its launcher (`mod/bin/sgx`). */
export function writePluginSettings(home: string, settings: PluginSettings, self: { command: string; args: string[] }): void {
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, "plugin.json"), `${JSON.stringify(settings, null, 2)}\n`);
  writeFileSync(join(home, "plugin-command"), `${[self.command, ...self.args].map(shellQuote).join(" ")}\n`);
}

/** The repository runs this hook from its own settings (`sgx init --claude`), so the plugin's twin stays out. */
export function repoWires(root: string, sub: string): boolean {
  const marker = sub === "source-sync" ? "source sync --stale" : `hook ${sub}`;
  return ["settings.json", "settings.local.json"].some((name) => {
    const path = join(root, ".claude", name);
    if (!existsSync(path)) return false;
    try {
      return readFileSync(path, "utf8").split("\n").some((line) => line.includes(marker) && /sgx|cli\.ts/.test(line) && !line.includes("--plugin"));
    } catch {
      return false;
    }
  });
}

/**
 * Whether the plugin's `sub` hook runs in `root`, and with which mode: `null` to stay silent. The mode
 * is the repository's own (`.sgx` config `wiring`), else the global one, else push.
 */
export function pluginPlan(root: string, sub: string, settings: PluginSettings = readPluginSettings()): { auto: boolean; transparent: boolean } | null {
  const spec = HOOKS.find((s) => subOf(s) === sub);
  if (!spec || repoWires(root, sub)) return null;
  const mode: WiringMode = (existsSync(join(root, ".sgx")) ? loadConfig(root).wiring : undefined) ?? settings.wiring ?? "push";
  if (spec.optional && !settings.syncSources) return null;
  if (spec.mcpOnly && mode !== "classic") return null;
  if (spec.guard && mode === "push") return null;
  const modal = !!spec.modal;
  return { auto: mode === "auto" && modal, transparent: (mode === "transparent" || mode === "push") && modal && sub !== "prompt" };
}
