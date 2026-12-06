/**
 * Reads the JSONL event streams `claude -p --output-format stream-json` and `codex exec --json` print,
 * and returns what the memory benchmark records about a run. Kept apart from memory-ab.ts so it can
 * be tested against recorded lines without starting an agent.
 */

export interface RunEvents {
  /** The final message. */
  answer: string;
  turns: number;
  /** Input tokens across the run, cache reads included. */
  inputTokens: number;
  outputTokens: number;
  /** Claude reports dollars; Codex doesn't, so it stays null. */
  costUsd: number | null;
  /** sgx MCP tool name to call count. */
  sgxCalls: Record<string, number>;
  /** Shell commands and file tools the agent ran. */
  toolCalls: number;
  /** Characters of hook output that reached the agent (Claude only: Codex doesn't print hook output). */
  hookChars: number;
  /** The note's text showed up in a hook's output or a tool result. */
  noteSeen: boolean;
}

const lines = (raw: string): Record<string, any>[] =>
  raw.split("\n").flatMap((l) => {
    if (!l.startsWith("{")) return [];
    try {
      return [JSON.parse(l)];
    } catch {
      return [];
    }
  });

/** `needle` is a slice of the note's title; a hook escapes `'` in JSON-in-JSON, so both forms count. */
const mentions = (text: string, needle: string): boolean => text.includes(needle) || text.includes(needle.replaceAll("'", "\\'"));

export function parseClaude(raw: string, needle: string): RunEvents {
  const out: RunEvents = { answer: "", turns: 0, inputTokens: 0, outputTokens: 0, costUsd: null, sgxCalls: {}, toolCalls: 0, hookChars: 0, noteSeen: false };
  for (const ev of lines(raw)) {
    if (ev.type === "assistant")
      for (const c of ev.message?.content ?? []) {
        if (c.type !== "tool_use") continue;
        out.toolCalls++;
        const name = String(c.name);
        if (name.startsWith("mcp__sgx")) {
          const tool = name.replace(/^mcp__sgx[^_]*__/, "");
          out.sgxCalls[tool] = (out.sgxCalls[tool] ?? 0) + 1;
        }
      }
    if (ev.type === "system" && /hook/.test(String(ev.subtype ?? ""))) {
      const text = JSON.stringify(ev);
      if (/additionalContext/.test(text)) out.hookChars += text.length;
      if (mentions(text, needle)) out.noteSeen = true;
    }
    if (ev.type === "user") for (const c of ev.message?.content ?? []) if (c.type === "tool_result" && mentions(JSON.stringify(c.content ?? ""), needle)) out.noteSeen = true;
    if (ev.type === "result") {
      out.answer = String(ev.result ?? "");
      out.turns = ev.num_turns ?? 0;
      out.costUsd = ev.total_cost_usd ?? null;
      const u = ev.usage ?? {};
      out.inputTokens = (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
      out.outputTokens = u.output_tokens ?? 0;
    }
  }
  return out;
}

/**
 * Codex's `input_tokens` already include `cached_input_tokens`. `codex exec --json` reports one
 * `turn.completed` per prompt, not per model call, so turns are counted as model steps: one per tool
 * call plus one for the final message. Parallel calls from one response count once each.
 */
export function parseCodex(raw: string, needle: string): RunEvents {
  const out: RunEvents = { answer: "", turns: 0, inputTokens: 0, outputTokens: 0, costUsd: null, sgxCalls: {}, toolCalls: 0, hookChars: 0, noteSeen: false };
  for (const ev of lines(raw)) {
    if (ev.type === "turn.completed") {
      out.inputTokens += ev.usage?.input_tokens ?? 0;
      out.outputTokens += ev.usage?.output_tokens ?? 0;
    }
    if (ev.type !== "item.completed") continue;
    const item = ev.item ?? {};
    if (item.type === "agent_message") out.answer = String(item.text ?? "");
    if (item.type === "command_execution" || item.type === "file_change" || item.type === "mcp_tool_call") out.toolCalls++;
    if (item.type === "mcp_tool_call" && item.server === "sgx") out.sgxCalls[item.tool] = (out.sgxCalls[item.tool] ?? 0) + 1;
    if ((item.type === "command_execution" || item.type === "mcp_tool_call") && mentions(JSON.stringify(item.aggregated_output ?? item.result ?? ""), needle)) out.noteSeen = true;
  }
  out.turns = out.toolCalls + (out.answer ? 1 : 0);
  return out;
}
