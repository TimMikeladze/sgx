/**
 * The only module that knows about ANSI, TTYs and box-drawing glyphs (docs/terminal-ui.md).
 * Colour is a capability: off, every helper returns plain text, so golden tests compare strings.
 * Animations go to stderr so stdout stays a clean pipe.
 */

export interface TermOptions {
  /** Force colour on or off, ignoring the environment. */
  color?: boolean;
  stream?: { write(s: string): unknown; isTTY?: boolean; columns?: number };
}

const env = (name: string): string | undefined => process.env[name];

/** True when it is safe and useful to emit colour on `stream` (stdout by default). */
export function color(stream: { isTTY?: boolean } = process.stdout): boolean {
  if (env("FORCE_COLOR")) return env("FORCE_COLOR") !== "0";
  if (env("NO_COLOR") !== undefined) return false;
  if (env("TERM") === "dumb") return false;
  return stream.isTTY === true;
}

const CODES = {
  dim: "2",
  bold: "1",
  red: "31",
  green: "32",
  yellow: "33",
  blue: "34",
  magenta: "35",
  cyan: "36",
  grey: "90",
} as const;

export type Ink = keyof typeof CODES;

/** A palette bound to one colour decision: `paint(true).cyan("x")` wraps, `paint(false)` does not. */
export function paint(on: boolean = color()): Record<Ink, (s: string) => string> {
  const make = (code: string) => (s: string) => (on && s ? `\x1b[${code}m${s}\x1b[0m` : s);
  return Object.fromEntries(Object.entries(CODES).map(([k, v]) => [k, make(v)])) as Record<Ink, (s: string) => string>;
}

/** Visible width: escape sequences take no columns. */
export function width(s: string): number {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping ANSI is the point.
  return s.replace(/\x1b\[[0-9;]*m/g, "").length;
}

// ---- loading ------------------------------------------------------------------------------------

/**
 * An animation is a small graph drawn twice: `shape` is what it looks like fully traversed, and
 * `stage` gives each of those cells its hop distance from the root. A frame lights every cell whose
 * hop is at or below the frontier and leaves the rest in their unvisited form, so the picture is a
 * breadth-first walk over a real structure rather than a spinning glyph.
 */
export interface GraphArt {
  shape: readonly string[];
  /** One digit per cell of `shape`, space where `shape` has none. */
  stage: readonly string[];
}

/** Unvisited forms: nodes hollow out, edges go dotted, junctions stay so the shape is readable. */
const IDLE: Record<string, string> = { "●": "○", "◉": "○", "━": "╌", "┃": "┆", "─": "╌", "│": "┆" };
const NODES = new Set(["●", "◉", "○"]);

/** A three-node cycle: two rows joined at both ends, which is what a dependency loop looks like. */
export const CYCLE_ART: GraphArt = {
  shape: ["●━━●━━●", "┃     ┃", "●━━●━━●"],
  stage: ["0111222", "1     3", "1222333"],
};

/** A fan-out: one root, a junction, and two branches of two — a call graph one level deep. */
export const FAN_ART: GraphArt = {
  shape: ["   ╭━●━━●", "●━━┫", "   ╰━●━━●"],
  stage: ["   222333", "0111", "   222333"],
};

const cell = (glyph: string, lit: boolean): string => (lit ? glyph : (IDLE[glyph] ?? glyph));

/** Every frame of one traversal of `art`: the frontier spreads to the leaves, then the graph empties. */
export function graphFrames(art: GraphArt = CYCLE_ART): string[][] {
  const depth = Math.max(
    ...art.stage.flatMap((row) => [...row].filter((c) => c !== " ").map(Number)),
  );
  const at = (frontier: number, head: boolean): string[] =>
    art.shape.map((row, r) =>
      [...row]
        .map((glyph, c) => {
          const digit = art.stage[r]?.[c];
          if (glyph === " " || digit === undefined || digit === " ") return glyph;
          const hop = Number(digit);
          if (hop > frontier) return cell(glyph, false);
          // The frontier itself is drawn open, so the eye follows where the walk has reached.
          if (head && hop === frontier && NODES.has(glyph)) return "◉";
          return cell(glyph, true);
        })
        .join(""),
    );
  const frames: string[][] = [];
  for (let f = 0; f <= depth; f++) frames.push(at(f, true));
  for (let f = depth - 1; f >= 0; f--) frames.push(at(f, false));
  return frames;
}

/** The default animation: the cycle, walked. */
export const SPINNER_FRAMES: readonly string[][] = graphFrames(CYCLE_ART);

/** For work with no natural end — a judge, a sync — the wider fan. */
export const PULSE_FRAMES: readonly string[][] = graphFrames(FAN_ART);

const FRAME_MS = 110;

export interface SpinnerOptions extends TermOptions {
  /** Animation frames, each one a block of lines. Defaults to the cycle. */
  frames?: readonly string[][];
  /** Quiet grace period before the first frame, so fast work never flickers. Default 120ms. */
  delayMs?: number;
}

export interface Spinner {
  /** Change the text beside the graph. */
  label(text: string): void;
  /** Clear the animation and stop. With `text`, leaves that final line on stderr. */
  stop(text?: string): void;
}

/**
 * A graph walking itself on stderr while the work runs: the label and elapsed time sit beside the
 * middle row. Off a TTY (CI, pipes) every call is a no-op except a final `stop(text)`, which prints
 * one plain line. Nothing is drawn at all until the work has proved slow.
 */
export function spinner(label: string, opts: SpinnerOptions = {}): Spinner {
  const stream = opts.stream ?? process.stderr;
  const live = (opts.color ?? (stream.isTTY === true && env("NO_COLOR") === undefined && env("TERM") !== "dumb")) && !env("SGX_NO_SPINNER");
  const ink = paint(live);
  const frames = opts.frames ?? SPINNER_FRAMES;
  const rows = Math.max(...frames.map((f) => f.length));
  const cols = Math.max(...frames.flatMap((f) => f.map((l) => l.length)));
  const t0 = Date.now();
  let text = label;
  let i = 0;
  let painted = false;
  let timer: ReturnType<typeof setInterval> | undefined;

  const draw = () => {
    const frame = frames[i++ % frames.length]!;
    const secs = (Date.now() - t0) / 1000;
    const middle = Math.floor(rows / 2);
    const body = Array.from({ length: rows }, (_, r) => {
      const art = ink.cyan((frame[r] ?? "").padEnd(cols));
      if (r !== middle) return art;
      const elapsed = secs < 1 ? "" : ` ${secs.toFixed(1)}s`;
      // A wrapped line would break the cursor arithmetic of the next redraw, so the label is cut.
      const room = Math.max(0, (stream.columns ?? 80) - cols - 2 - elapsed.length);
      const shown = text.length > room ? `${text.slice(0, Math.max(0, room - 1))}…` : text;
      return `${art}  ${shown}${ink.grey(elapsed)}`;
    });
    // Redraw in place: back to the top of the block, then one cleared line per row.
    const home = painted ? `\x1b[${rows - 1}A` : "";
    stream.write(`\r${home}${body.map((l) => `\x1b[2K${l}`).join("\n")}`);
    painted = true;
  };

  const clear = () => {
    if (!painted) return;
    stream.write(`\r\x1b[${rows - 1}A${Array.from({ length: rows }, () => "\x1b[2K").join("\n")}\r\x1b[${rows - 1}A`);
    painted = false;
  };

  // Nothing is drawn until the work has proved slow: a 40ms command must not flash a frame.
  let start: ReturnType<typeof setTimeout> | undefined = live
    ? setTimeout(() => {
        start = undefined;
        stream.write("\x1b[?25l");
        draw();
        timer = setInterval(draw, FRAME_MS);
        (timer as { unref?: () => void }).unref?.();
      }, opts.delayMs ?? 120)
    : undefined;
  (start as { unref?: () => void } | undefined)?.unref?.();

  return {
    label(next) {
      text = next;
    },
    stop(final) {
      if (start) clearTimeout(start);
      if (timer) clearInterval(timer);
      timer = undefined;
      if (painted) {
        clear();
        stream.write("\x1b[?25h");
      }
      if (final) stream.write(`${final}\n`);
    },
  };
}

/** Run `fn` under a spinner, stopping it however `fn` ends. */
export async function withSpinner<T>(label: string, fn: (s: Spinner) => Promise<T> | T, opts: SpinnerOptions = {}): Promise<T> {
  const s = spinner(label, opts);
  try {
    return await fn(s);
  } finally {
    s.stop();
  }
}

// ---- graph edges --------------------------------------------------------------------------------

/** The arrow for a graph edge kind; inferred edges (confidence < 1) get a dotted one. */
export function edgeGlyph(kind: string, confidence = 1): string {
  if (confidence < 1) return "⋯▶";
  // Kinds arrive both ways round the graph (`call` on an edge, `calls` on a caller row).
  switch (kind.replace(/s$/, "")) {
    case "call":
      return "─▶";
    case "import":
      return "⇢▶";
    case "extend":
    case "implement":
      return "─△";
    case "declare":
      return "─┬";
    default:
      return "──";
  }
}

export interface TreeItem {
  /** 0 for a top-level row; children are 1 deeper than their parent. */
  depth: number;
  text: string;
  /** An edge glyph drawn into the connector itself, so the branch reads as one line. */
  lead?: string;
}

/**
 * Box-drawing connectors for a pre-ordered list: `├─` while siblings remain at that depth, `└─` on
 * the last one, and `│` guides through the rows in between. Returns one line per item.
 */
export function treeLines(items: readonly TreeItem[], opts: { indent?: string; ink?: (s: string) => string } = {}): string[] {
  const indent = opts.indent ?? "";
  const dim = opts.ink ?? ((s: string) => s);
  const lastAt = new Map<number, number>();
  for (let i = 0; i < items.length; i++) {
    const d = items[i]!.depth;
    // The row is the last at its depth when no later row sits at the same depth before a shallower one.
    let last = true;
    for (let j = i + 1; j < items.length; j++) {
      const dj = items[j]!.depth;
      if (dj < d) break;
      if (dj === d) {
        last = false;
        break;
      }
    }
    if (last) lastAt.set(i, d);
  }
  const open: boolean[] = [];
  return items.map((item, i) => {
    const last = lastAt.get(i) === item.depth;
    const guides = Array.from({ length: Math.max(0, item.depth) }, (_, d) => (open[d] ? "│  " : "   ")).join("");
    open[item.depth] = !last;
    open.length = item.depth + 1;
    const branch = `${last ? "└" : "├"}${item.lead ?? "─"} `;
    return `${indent}${dim(`${guides}${branch}`)}${item.text}`;
  });
}
