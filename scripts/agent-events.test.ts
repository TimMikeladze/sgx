import { expect, test } from "bun:test";
import { join } from "node:path";
import { parseClaude, parseCodex } from "./agent-events.ts";

// Lines recorded from one separator run of each agent (scripts/memory-ab.ts), trimmed to the events the parser reads.
const fixture = (name: string) => Bun.file(join(import.meta.dir, "..", "test", "fixtures", "agent-events", name)).text();
const needle = "Session tokens are split on '-' by the billing gateway".slice(0, 30);

test("codex: sgx MCP calls, the note in a tool result, tokens and no dollar cost", async () => {
  const ev = parseCodex(await fixture("codex.jsonl"), needle);
  expect(ev.sgxCalls).toEqual({ brief: 1 });
  expect(ev.noteSeen).toBe(true);
  expect(ev.inputTokens).toBe(199038);
  expect(ev.outputTokens).toBe(926);
  expect(ev.costUsd).toBeNull();
  expect(ev.answer).toContain("ada.1-short");
  // Model steps: each tool call, then the final message.
  expect(ev.turns).toBe(ev.toolCalls + 1);
});

test("claude: the note read from a shell result, the final message and cost", async () => {
  const ev = parseClaude(await fixture("claude.jsonl"), needle);
  expect(ev.sgxCalls).toEqual({});
  expect(ev.noteSeen).toBe(true);
  expect(ev.toolCalls).toBe(1);
  expect(ev.costUsd).toBeCloseTo(0.032628);
  expect(ev.inputTokens).toBe(8 + 5415 + 32520);
  expect(ev.answer.length).toBeGreaterThan(0);
});

test("a stream with no events and stray text parses to an empty run", () => {
  const ev = parseCodex("Reading additional input from stdin...\nnot json\n", needle);
  expect(ev).toMatchObject({ answer: "", inputTokens: 0, toolCalls: 0, noteSeen: false });
});
