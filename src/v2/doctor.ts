/** Inspect host settings and the existing index without starting an agent, migrating or fetching a model. */
import { constants, Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import pkg from "../../package.json" with { type: "json" };
import { graphPath } from "../db/graph.ts";
import { SCHEMA_VERSION } from "../db/migrations.ts";
import { EXTRACTOR_VERSION } from "../index/indexer.ts";
import { SEARCH_VERSION } from "../search/index.ts";
import { MODEL, MODEL_ID, modelDir, vectorsEnabled } from "../search/vectors.ts";
import { availableUpdate } from "./updates.ts";
import { runtimeStatus } from "./runtime.ts";
import { alive, readDaemon } from "./daemon.ts";
import { enabledFor, readEnabled } from "./enabled.ts";
import { CODEX_SKILL_DIR, COMMAND_FILE, MCP_ID } from "./init.ts";
import { MCP_TOOLS, offeredTools } from "./tools.ts";

const EVENTS = ["SessionStart", "UserPromptSubmit", "PreToolUse"] as const;
const expected = { schema: SCHEMA_VERSION, extractor: Number(EXTRACTOR_VERSION), search: Number(SEARCH_VERSION) };

export function inspectIndex(root: string) {
  const path = graphPath(root);
  if (!existsSync(path)) return { status: "missing" as const, expected };
  let db: Database | undefined;
  try {
    // Immutable mode avoids creating journal files on a closed index. A live writer's WAL must be read too.
    const live = existsSync(path + "-wal") && statSync(path + "-wal").size > 0;
    if (live && !existsSync(path + "-shm")) return { status: "unavailable" as const, expected };
    // Linux SQLite builds can disable URI parsing by default. Otherwise the file: URL is a literal path.
    db = live
      ? new Database(path, { readonly: true })
      : new Database(pathToFileURL(path).href + "?immutable=1", constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_URI);
    const get = db.query<{ value: string }, [string]>("SELECT value FROM meta WHERE key=?");
    const meta = (key: string) => get.get(key)?.value;
    const schema = Number(meta("schema_version") ?? 0);
    const extractor = Number(meta("extractor") ?? 0);
    const search = Number(meta("search_version") ?? 0);
    const epoch = Number(meta("epoch") ?? 0);
    const last = Number(JSON.parse(meta("last_index") ?? "null")?.ts);
    const lastIndex = Number.isFinite(last) && last > 0 && last <= 8.64e15 ? last : null;
    const pending = meta("seed_pending") === "1";
    const versions = { schema, extractor, search, epoch, lastIndex, pending, expected };
    if (schema !== expected.schema) return { ...versions, status: schema > expected.schema ? "newer" as const : "outdated" as const };
    let files = 0;
    let changed = 0;
    for (const file of db.query<{ path: string; size: number; mtime_ms: number }, []>("SELECT path, size, mtime_ms FROM files").iterate()) {
      files++;
      try {
        if (file.path.split(/[\\/]/).includes("..")) {
          changed++;
          continue;
        }
        const stat = statSync(join(root, file.path));
        if (!stat.isFile() || stat.size !== file.size || stat.mtimeMs !== file.mtime_ms) changed++;
      } catch {
        changed++;
      }
    }
    const stale = changed > 0 || !epoch || pending || search !== expected.search || extractor !== expected.extractor;
    return { ...versions, files, changed, status: stale ? "stale" as const : "current" as const };
  } catch {
    return { status: "unavailable" as const, expected };
  } finally {
    db?.close();
  }
}

function inspectModel(root: string, dir: string) {
  const model = { id: MODEL_ID, enabled: vectorsEnabled(root) };
  if (!model.enabled) return { ...model, status: "disabled" };
  for (const [file, hash] of Object.entries(MODEL.files)) {
    const path = join(dir, file);
    if (!existsSync(path)) return { ...model, status: "missing" };
    try {
      if (statSync(path).size > MODEL.bytes * 2 || createHash("sha256").update(readFileSync(path)).digest("hex") !== hash) return { ...model, status: "invalid" };
    } catch {
      return { ...model, status: "unreadable" };
    }
  }
  return { ...model, status: "cached" };
}

type Config = Record<string, any>;
const object = (value: unknown): value is Config => !!value && typeof value === "object" && !Array.isArray(value);

function wiring(configs: Config[], codex: boolean) {
  const mcp = configs.some((config) => {
    const entry = (codex ? config.mcp_servers : config.mcpServers)?.[MCP_ID];
    return entry?.enabled !== false && !entry?.disabled && typeof entry?.command === "string" &&
      Array.isArray(entry.args) && entry.args.every((arg: unknown) => typeof arg === "string") && entry.args.includes("mcp") &&
      /(?:^|[\s/\\])(?:sgx(?:\.sh)?|cli\.ts)(?:\s|$)/.test([entry.command, ...entry.args].join(" "));
  });
  const hooks = EVENTS.filter((event) => configs.some((config) => {
    const list = config.hooks?.[event];
    return !config.disableAllHooks && config.features?.hooks !== false && Array.isArray(list) && list.some((item) =>
      Array.isArray(item?.hooks) && item.hooks.some((hook: Config) =>
        typeof hook?.command === "string" && /(?:^|[\s/'"])(?:sgx(?:\.sh)?|cli\.ts)['"]?\s+hook\s*$/.test(hook.command)));
  }));
  return { mcp, hooks };
}

export function doctor(root: string, home = homedir()) {
  const errors: string[] = [];
  const recommendations: string[] = [];
  // Return fixed file labels. Parse errors and command strings can contain credentials.
  function config(path: string, label: string): Config {
    try {
      const source = readFileSync(path, "utf8");
      const data = path.endsWith(".toml") ? Bun.TOML.parse(source) : JSON.parse(source);
      if (object(data) && (!("hooks" in data) || object(data.hooks)) &&
          EVENTS.every((event) => data.hooks?.[event] === undefined || Array.isArray(data.hooks[event])) &&
          ["mcpServers", "mcp_servers"].every((key) => data[key] === undefined || object(data[key]))) return data;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return {};
    }
    errors.push(label);
    return {};
  }
  const customHome = home !== homedir();
  const claudeDir = (!customHome && process.env.CLAUDE_CONFIG_DIR) || join(home, ".claude");
  const codexDir = (!customHome && process.env.CODEX_HOME) || join(home, ".codex");
  const claude = config(!customHome && process.env.CLAUDE_CONFIG_DIR ? join(claudeDir, ".claude.json") : join(home, ".claude.json"), "~/.claude.json");
  const codex = config(join(codexDir, "config.toml"), "~/.codex/config.toml");
  const local = config(join(root, "sgx.json"), "sgx.json");
  const validTool = (tool: unknown) => (MCP_TOOLS as readonly unknown[]).includes(tool);
  if (local.mcpTools !== undefined && (!Array.isArray(local.mcpTools) || !local.mcpTools.every(validTool))) errors.push("sgx.json (mcpTools)");
  if (process.env.SGX_MCP_TOOLS && !process.env.SGX_MCP_TOOLS.split(",").every((tool) => validTool(tool.trim()))) errors.push("SGX_MCP_TOOLS");
  const scope = readEnabled();
  const { list, error } = scope;
  if (error) errors.push("sgx config.json");
  const enabled = enabledFor(root, scope);
  const enabledMode = error ? "invalid" : list === null ? "all" : "list";
  // /sgx in Claude Code, $sgx in Codex: sgx init writes it for the repository, sgx init --global for the user.
  const commandFiles = {
    claude: [join(claudeDir, "commands", "sgx.md"), join(root, COMMAND_FILE)],
    codex: [join(home, CODEX_SKILL_DIR, "SKILL.md"), join(root, CODEX_SKILL_DIR, "SKILL.md")],
  };
  function host(client: "claude" | "codex", globalConfigs: Config[], projectConfigs: Config[]) {
    const global = wiring(globalConfigs, client === "codex");
    const project = wiring(projectConfigs, client === "codex");
    const sources = [...globalConfigs, ...projectConfigs];
    if (sources.some((s) => s.disableAllHooks === true || s.features?.hooks === false)) {
      recommendations.push(`Check disabled hooks in ${client} settings.`);
    }
    if (sources.some((s) => {
      const entry = (client === "codex" ? s.mcp_servers : s.mcpServers)?.[MCP_ID];
      return entry !== undefined && (entry?.enabled === false || entry?.disabled === true);
    })) recommendations.push(`Check the disabled sgx MCP entry in ${client} settings.`);
    const missing = EVENTS.filter((event) => !global.hooks.includes(event) && !project.hooks.includes(event));
    const mcp = project.mcp || global.mcp;
    if (!mcp || missing.length) recommendations.push(`For ${client}, review sgx init --${client} --dry-run (missing ${[...(!mcp ? ["MCP"] : []), ...missing].join(", ")}).`);
    if ((global.mcp && project.mcp) || global.hooks.some((event) => project.hooks.includes(event))) recommendations.push(`Check for duplicate ${client} entries across global and project settings.`);
    const tools = enabled ? offeredTools(root, process.env, client) : [];
    if (enabled && !tools.length) recommendations.push(`Check SGX_MCP_TOOLS and sgx.json if you expect tools for ${client}.`);
    const command = commandFiles[client].some((f) => existsSync(f));
    if (!command) recommendations.push(`Run sgx init --global${client === "codex" ? " --codex" : ""} (or sgx init --${client} here) to add ${client === "codex" ? "$sgx to Codex" : "/sgx to Claude Code"}.`);
    return { client, global, project, missing, mcp, tools, command };
  }
  const hosts = [
    host("claude", [claude, config(join(claudeDir, "settings.json"), "~/.claude/settings.json")], [
      claude.projects?.[root] ?? {},
      ...[".claude/settings.json", ".claude/settings.local.json", ".mcp.json"].map((file) => config(join(root, file), file)),
    ]),
    host("codex", [codex, config(join(codexDir, "hooks.json"), "~/.codex/hooks.json")], [
      config(join(root, ".codex/config.toml"), ".codex/config.toml"),
      config(join(root, ".codex/hooks.json"), ".codex/hooks.json"),
    ]),
  ];
  if (hosts[1]!.project.mcp || hosts[1]!.project.hooks.length) recommendations.push("Verify project trust in Codex and hook approval in /hooks.");
  if (errors.length) recommendations.unshift(`Check unreadable or invalid settings in ${errors.join(", ")}.`);
  if (!enabled && !error) recommendations.unshift("Run sgx enable . to allow hooks and MCP for this project.");
  const index = inspectIndex(root);
  const model = inspectModel(root, customHome ? join(home, ".cache/sgx/models", MODEL.repo) : modelDir());
  if (index.status === "newer") recommendations.push("Update sgx to match the newer index schema.");
  else if (index.status === "unavailable") recommendations.push("Check index permissions and retry when the writer is idle.");
  else if (index.status !== "current" || model.status === "missing") recommendations.push("Run sgx index to refresh the index. With vectors enabled it may download the model.");
  if (model.status === "unreadable" || model.status === "invalid") recommendations.push("Check your model cache or set SGX_MODEL_DIR to a valid model directory.");
  const runtime = runtimeStatus(root);
  const update = availableUpdate();
  if (update) runtime.warnings.push(update);
  const d = readDaemon();
  const daemon = d && alive(d.pid) ? { pid: d.pid, port: d.port, build: d.build } : null;
  return { version: pkg.version, enabled, enabledMode, hosts, errors, model, index, runtime, daemon, recommendations };
}

export function renderDoctor(d: ReturnType<typeof doctor>): string {
  const i = d.index;
  const scope = (s: ReturnType<typeof wiring>) => `MCP ${s.mcp ? "present" : "missing"}, hooks ${s.hooks.join(", ") || "none"}`;
  return [
    `sgx ${d.version} · ${d.enabled ? "enabled" : "disabled"} (${d.enabledMode})`,
    ...d.runtime.warnings.map(warning => "Warning · " + warning),
    `MCP · ${d.runtime.managed} managed · ${d.runtime.older.length} older${d.runtime.older.length ? " (PIDs " + d.runtime.older.join(", ") + ")" : ""}`,
    d.daemon ? `Daemon · pid ${d.daemon.pid} · http://127.0.0.1:${d.daemon.port} · build ${d.daemon.build}` : "Daemon · not running; the next sgx mcp or sgx ui starts it",
    ...d.hosts.flatMap((h) => [
      `${h.client === "claude" ? "Claude Code" : "Codex"} · tools offered by sgx mcp: ${h.tools.join(", ") || "none"} · ${h.client === "claude" ? "/sgx" : "$sgx"} ${h.command ? "installed" : "missing"}`,
      `  global   ${scope(h.global)}`,
      `  project  ${scope(h.project)}`,
    ]),
    "schema" in i ? `Index ${i.status} · schema ${i.schema ?? "?"}/${i.expected.schema} · search ${i.search ?? "?"}/${i.expected.search} · extractor ${i.extractor ?? "?"}/${i.expected.extractor}` : `Index ${i.status}`,
    ...("files" in i ? [`  ${i.changed} of ${i.files} indexed files changed or missing · last update ${i.lastIndex ? new Date(i.lastIndex).toISOString() : "unknown"}`] : []),
    `Model ${d.model.id} · ${d.model.status}`,
    ...d.recommendations,
  ].join("\n");
}
