/**
 * The narrator: the second model (docs/superpowers/plans/2026-09-21-second-model-proposal.md). jev
 * answers fixed-shape questions; the narrator writes text — a sentence about a concept or a
 * directory — that the source does not state. It is a separate seam from `Judge` on purpose: its
 * jobs share nothing with `judge(subjects, vocabulary)`.
 *
 * Every entry point runs the same gate, in order: config → offline → cache → call → store with
 * model, date and source hash (see summaries.ts). The model is explicit and never changes silently:
 * Claude Haiku 4.5, thinking off (Haiku 4.5 has no effort control; both transports disable
 * thinking so the two cost the same tokens). Tests replay `.sgx/narrator.json` and never call out.
 */
import Anthropic from "@anthropic-ai/sdk";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SGX_DIR } from "../db/graph.ts";
import { loadConfig, type NarratorConfig } from "../index/config.ts";
import { isOffline } from "./enrich.ts";

export const NARRATOR_MODEL = "claude-haiku-4-5-20251001";
/** Stated with the model wherever it is recorded, so a change of either is visible. */
export const NARRATOR_EFFORT = "thinking off";
/** List prices for Claude Haiku 4.5, USD per token: $1 / MTok input, $5 / MTok output. */
export const USD_PER_NARRATOR_INPUT = 1 / 1_000_000;
export const USD_PER_NARRATOR_OUTPUT = 5 / 1_000_000;
export const NARRATOR_FIXTURE = "narrator.json";

export interface NarrateRequest {
  /** Key for the fixture and the recorder, with the source hash: `summary:concept:auth:<hash>`. */
  key: string;
  system: string;
  prompt: string;
  maxTokens: number;
}

export interface NarrateResult {
  text: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  usd: number;
}

export interface Narrator {
  readonly kind: "anthropic" | "claude-cli" | "fixture";
  readonly model: string;
  narrate(req: NarrateRequest): Promise<NarrateResult>;
}

export const priced = (inputTokens: number, outputTokens: number): number => inputTokens * USD_PER_NARRATOR_INPUT + outputTokens * USD_PER_NARRATOR_OUTPUT;

/** The default transport: the Messages API through the official SDK, `$ANTHROPIC_API_KEY`. */
export class AnthropicNarrator implements Narrator {
  readonly kind = "anthropic" as const;
  readonly model = NARRATOR_MODEL;
  private readonly client: Anthropic;

  constructor(opts: { apiKey?: string; fetch?: typeof fetch } = {}) {
    this.client = new Anthropic({ apiKey: opts.apiKey ?? process.env.ANTHROPIC_API_KEY, maxRetries: 2, ...(opts.fetch ? { fetch: opts.fetch } : {}) });
  }

  async narrate(req: NarrateRequest): Promise<NarrateResult> {
    const r = await this.client.messages.create({
      model: this.model,
      max_tokens: req.maxTokens,
      temperature: 0,
      system: req.system,
      messages: [{ role: "user", content: req.prompt }],
    });
    const text = r.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("").trim();
    return { text, model: r.model, inputTokens: r.usage.input_tokens, outputTokens: r.usage.output_tokens, usd: priced(r.usage.input_tokens, r.usage.output_tokens) };
  }
}

/**
 * The local `claude` CLI in print mode, for a machine with a Claude login and no API key. Opt-in
 * (`"narrator": { "provider": "claude-cli" }`), stripped to one bare turn: no tools, no settings,
 * no MCP servers, no skills, no session file, thinking off. Its usage is list-priced like the API's.
 */
export class ClaudeCliNarrator implements Narrator {
  readonly kind = "claude-cli" as const;
  readonly model = NARRATOR_MODEL;

  constructor(private readonly bin = "claude") {}

  async narrate(req: NarrateRequest): Promise<NarrateResult> {
    const args = [
      this.bin, "-p", "--model", this.model, "--system-prompt", req.system, "--tools", "", "--setting-sources", "",
      "--strict-mcp-config", "--disable-slash-commands", "--no-session-persistence", "--output-format", "json",
    ];
    const proc = Bun.spawn(args, { cwd: tmpdir(), stdin: new Blob([req.prompt]), stdout: "pipe", stderr: "pipe", env: { ...process.env, MAX_THINKING_TOKENS: "0" } });
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    let json: { result?: string; is_error?: boolean; usage?: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number }; modelUsage?: Record<string, unknown> };
    try {
      json = JSON.parse(out);
    } catch {
      throw new Error(`claude exited ${code}: ${(err || out).slice(0, 300)}`);
    }
    if (json.is_error || typeof json.result !== "string") throw new Error(`claude: ${String(json.result ?? "no result").slice(0, 300)}`);
    const u = json.usage ?? {};
    const inputTokens = (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
    const outputTokens = u.output_tokens ?? 0;
    return { text: json.result.trim(), model: Object.keys(json.modelUsage ?? {})[0] ?? this.model, inputTokens, outputTokens, usd: priced(inputTokens, outputTokens) };
  }
}

/**
 * Recorded texts replayed by key: `$SGX_NARRATOR_FIXTURE`, else `<root>/.sgx/narrator.json`. Keys
 * carry the source hash, so a subject whose members changed is not in the recording; it goes to
 * `live` when there is one, and fails otherwise — never to an old text under a new hash.
 */
export class FixtureNarrator implements Narrator {
  readonly kind = "fixture" as const;
  readonly model: string;
  private readonly texts: Map<string, string>;

  constructor(
    file: string,
    private readonly live?: Narrator,
  ) {
    const raw = JSON.parse(readFileSync(file, "utf8")) as { model?: unknown; texts?: unknown };
    this.model = typeof raw.model === "string" ? raw.model : "fixture";
    const texts = typeof raw.texts === "object" && raw.texts !== null ? (raw.texts as Record<string, unknown>) : {};
    this.texts = new Map(Object.entries(texts).filter((e): e is [string, string] => typeof e[1] === "string"));
  }

  async narrate(req: NarrateRequest): Promise<NarrateResult> {
    const text = this.texts.get(req.key);
    if (text === undefined) {
      if (this.live) return this.live.narrate(req);
      throw new Error(`'${req.key}' is not in the recorded narrator texts`);
    }
    return { text, model: this.model, inputTokens: 0, outputTokens: 0, usd: 0 };
  }
}

export const narratorFixturePath = (root: string): string => process.env.SGX_NARRATOR_FIXTURE || join(root, SGX_DIR, NARRATOR_FIXTURE);

/** Wraps a live narrator and writes every answer to a fixture file, so a real run can be replayed. */
export class RecordingNarrator implements Narrator {
  readonly kind: Narrator["kind"];
  readonly model: string;
  private readonly texts: Record<string, string> = {};

  constructor(
    private readonly inner: Narrator,
    private readonly file: string,
  ) {
    this.kind = inner.kind;
    this.model = inner.model;
    if (existsSync(file)) Object.assign(this.texts, (JSON.parse(readFileSync(file, "utf8")) as { texts?: Record<string, string> }).texts ?? {});
  }

  async narrate(req: NarrateRequest): Promise<NarrateResult> {
    const r = await this.inner.narrate(req);
    this.texts[req.key] = r.text;
    writeFileSync(this.file, `${JSON.stringify({ model: r.model, texts: this.texts }, null, 2)}\n`);
    return r;
  }
}

/** Why the narrator will or will not run. Every "no" is named so the command and the tests agree. */
export type NarratorGate = { run: true; narrator: Narrator } | { run: false; reason: "off" | "offline" | "no-provider" };

/**
 * Config, then offline, then a transport. A recorded fixture wins over the network (as recorded
 * judgements do) for the keys it holds, and the live transport answers the rest; the Anthropic
 * transport needs `$ANTHROPIC_API_KEY`; the CLI transport is used only when the config names it.
 */
export function narratorGate(root: string, opts: { config?: NarratorConfig } = {}): NarratorGate {
  const config = opts.config ?? loadConfig(root).narrator;
  if (config.summaries === "off") return { run: false, reason: "off" };
  if (isOffline()) return { run: false, reason: "offline" };
  const live = config.provider === "claude-cli" ? new ClaudeCliNarrator() : process.env.ANTHROPIC_API_KEY?.trim() ? new AnthropicNarrator() : undefined;
  const fixture = narratorFixturePath(root);
  if (existsSync(fixture)) return { run: true, narrator: new FixtureNarrator(fixture, live) };
  return live ? { run: true, narrator: live } : { run: false, reason: "no-provider" };
}
