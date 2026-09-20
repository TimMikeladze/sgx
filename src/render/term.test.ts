import { describe, expect, test } from "bun:test";
import { CYCLE_ART, FAN_ART, edgeGlyph, graphFrames, paint, spinner, treeLines, width } from "./term.ts";

describe("graph animation", () => {
  test("the walk spreads over a real graph, then drains", () => {
    const frames = graphFrames(CYCLE_ART);
    expect(frames[0]).toEqual(["◉╌╌○╌╌○", "┆     ┆", "○╌╌○╌╌○"]);
    // Every hop reached: the cycle is closed and nothing is left unvisited.
    expect(frames[3]).toEqual(["●━━●━━●", "┃     ┃", "●━━●━━◉"]);
    // Drained: only the root is left, and it is settled rather than the frontier.
    expect(frames.at(-1)).toEqual(["●╌╌○╌╌○", "┆     ┆", "○╌╌○╌╌○"]);
    for (const f of frames) for (const line of f) expect(width(line)).toBe(7);
  });

  test("both animations keep their shape on every frame", () => {
    for (const art of [CYCLE_ART, FAN_ART]) {
      const frames = graphFrames(art);
      for (const f of frames) expect(f.length).toBe(art.shape.length);
      // A frame differs from its neighbour, so the animation never looks stuck.
      for (let i = 1; i < frames.length; i++) expect(frames[i]).not.toEqual(frames[i - 1]!);
    }
  });

  test("fast work never flickers: nothing is drawn inside the grace period", async () => {
    const out: string[] = [];
    const s = spinner("indexing", { color: true, delayMs: 50, stream: { write: (t: string) => out.push(t), isTTY: true } });
    s.stop();
    expect(out).toEqual([]);
  });

  test("slow work draws frames and clears the line on stop", async () => {
    const out: string[] = [];
    const s = spinner("indexing", { color: true, delayMs: 5, stream: { write: (t: string) => out.push(t), isTTY: true } });
    await new Promise((r) => setTimeout(r, 120));
    s.stop();
    expect(out.length).toBeGreaterThan(1);
    expect(out[0]).toBe("\x1b[?25l");
    expect(out[1]).toContain("◉╌╌○╌╌○");
    expect(out[1]).toContain("indexing");
    // The block is wound back and cleared, and the cursor comes back.
    expect(out.at(-1)).toBe("\x1b[?25h");
    expect(out.at(-2)).toContain("\x1b[2A");
  });

  test("off a TTY the spinner writes nothing but its final line", () => {
    const out: string[] = [];
    const s = spinner("indexing", { color: false, stream: { write: (t: string) => out.push(t) } });
    s.label("still indexing");
    s.stop("done");
    expect(out).toEqual(["done\n"]);
  });
});

describe("edges and trees", () => {
  test("an inferred edge is dotted whatever its kind", () => {
    expect(edgeGlyph("call")).toBe("─▶");
    expect(edgeGlyph("imports")).toBe("⇢▶");
    expect(edgeGlyph("call", 0.6)).toBe("⋯▶");
  });

  test("nesting draws guides and closes the last child", () => {
    const lines = treeLines([
      { depth: 0, text: "a" },
      { depth: 1, text: "b" },
      { depth: 1, text: "c" },
      { depth: 0, text: "d" },
    ]);
    expect(lines).toEqual(["├─ a", "│  ├─ b", "│  └─ c", "└─ d"]);
  });

  test("a row's lead glyph is drawn into its branch", () => {
    expect(treeLines([{ depth: 0, text: "a", lead: edgeGlyph("calls") }, { depth: 0, text: "b" }])).toEqual(["├─▶ a", "└─ b"]);
  });

  test("colour off leaves the text untouched", () => {
    expect(paint(false).cyan("x")).toBe("x");
    expect(width(paint(true).cyan("x"))).toBe(1);
  });
});
