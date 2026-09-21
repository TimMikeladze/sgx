/**
 * `bun-app`: one line of brief to a working, typed Bun + Vite app, with no questions asked.
 *
 * The prompt this replaces was three hundred words of stack rules, file layout, design bar and
 * "verify it yourself", pasted into an agent that then improvises the scaffold, forgets half the
 * standards by the third file, and reports success it has not seen. Every one of those parts has a
 * better home here:
 *
 * - the **stack rules** are a scaffold that is written, not generated — no worker, no tokens, and
 *   the same files every time (`jev-ship`'s recipes idea, made deterministic);
 * - the **file layout** is the task graph, so each task owns its files and the graph schedules them;
 * - the **standards** are sliced per task, so the server task is not sent the design bar and the
 *   style task is not sent the validation rules;
 * - "**verify it yourself**" is the orchestrator's checks — `tsc --noEmit`, `bun test`,
 *   `bun run build` — which the worker cannot claim its way past;
 * - "**ask at most one question**" is `human: "none"` plus `sgx-owner`, which answers engineering
 *   details and escalates only what is a person's.
 *
 * The type-safety rule is enforced the same way: the schema is Drizzle's, the row types are
 * inferred from it, the API contract is one shared module both sides import, and `typecheck` is a
 * check the orchestrator runs rather than an instruction the worker may forget.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { runCommand } from "../checks.ts";
import { definePlugin, type RunContext } from "../plugin.ts";
import type { Stage, TaskSpec } from "../types.ts";

/** The rules every task gets, kept to the few that change what the code looks like. */
export const HOUSE_RULES = [
  "Stack, exactly: Bun (runtime, package manager, test runner), Bun.serve for the server, Drizzle ORM over `bun:sqlite` for data, Vite for dev and build, and plain HTML, CSS and TypeScript modules in the browser.",
  "No React, no Tailwind, no component or CSS framework, no state library, no second database. Before adding any dependency, write the twenty lines that make it unnecessary.",
  "Maximum type safety: TypeScript everywhere, `strict` on, no `any`, no `as` assertions, no non-null `!`. Infer types rather than writing them twice — Drizzle's `InferSelectModel`/`InferInsertModel` for rows, and one shared module for the API contract both sides import.",
  "Keep the whole app under about 600 lines. Comments explain why, never what.",
].join("\n");

/** The rules a task gets on top of the house ones, by what it is building. */
export const SLICES: Record<string, string> = {
  db: [
    "`src/db/schema.ts` is the single source of truth: Drizzle tables with real column types, not-null where it matters, and defaults for anything the client should not send.",
    "Export the row types from the schema (`InferSelectModel`, `InferInsertModel`); never hand-write a shape that the schema already describes.",
    "`src/db/client.ts` opens the database through `drizzle(new Database(...))` and exports one typed handle. Migrations are `drizzle-kit` against `drizzle.config.ts`.",
  ].join("\n"),
  server: [
    "Declare routes with `Bun.serve({ routes })` rather than matching URLs by hand.",
    "Every query goes through the Drizzle handle: no string SQL, no `any` escaping a query's result type.",
    "Parse and validate every request body before it reaches the database, and return the typed shape `src/shared/api.ts` declares — the browser imports that same module, so a contract change is a type error rather than a runtime surprise.",
    "Answer with the right status codes, and handle the failure path of everything you call.",
  ].join("\n"),
  ui: [
    "Browser code is TypeScript modules: `src/main.ts` wires events and renders, `src/ui.ts` holds small pure helpers that take data and return DOM nodes.",
    "Fetches are typed against `src/shared/api.ts` and their failure path is handled; never put user data through `innerHTML`.",
    "Every action gives feedback within 100ms, and real empty, loading and error states exist — a spinner is not a state.",
    "Keyboard reachable end to end, with a visible `:focus-visible` ring. Honour `prefers-reduced-motion`.",
  ].join("\n"),
  style: [
    "Pick a real aesthetic direction and commit to it: this must not read as a default template.",
    "Use the type and spacing scales already on `:root` and add to them rather than writing loose pixel values.",
    "Light and dark through `prefers-color-scheme`, both correct. One accent colour, used sparingly. Generous whitespace, one focal point per view.",
    "Works at 360px wide with no horizontal scrolling.",
  ].join("\n"),
  docs: ["Say what it is, how to run it, the schema it keeps and the decisions that were made. Short and decision-dense; no feature list a reader can see for themselves."].join("\n"),
};

/** The files the scaffold writes. A worker never generates these, so they never drift. */
export const SCAFFOLD: Record<string, (name: string) => string> = {
  "package.json": (name) =>
    `${JSON.stringify(
      {
        name,
        private: true,
        type: "module",
        scripts: {
          dev: "vite",
          build: "tsc --noEmit && vite build",
          start: "bun run src/server.ts",
          typecheck: "tsc --noEmit",
          "db:push": "drizzle-kit push",
          test: "bun test",
        },
        dependencies: { "drizzle-orm": "^0.44.0" },
        // `better-sqlite3` is drizzle-kit's own driver — the app itself talks to `bun:sqlite`, and
        // only the migration tool needs this one.
        devDependencies: { "@types/bun": "^1.3.0", "better-sqlite3": "^12.4.0", "drizzle-kit": "^0.31.0", typescript: "^5.9.0", vite: "^7.1.0" },
      },
      null,
      2,
    )}\n`,
  "tsconfig.json": () =>
    `${JSON.stringify(
      {
        compilerOptions: {
          target: "ESNext",
          module: "Preserve",
          moduleResolution: "bundler",
          lib: ["ESNext", "DOM", "DOM.Iterable"],
          types: ["bun"],
          strict: true,
          noUncheckedIndexedAccess: true,
          noImplicitOverride: true,
          noFallthroughCasesInSwitch: true,
          exactOptionalPropertyTypes: true,
          verbatimModuleSyntax: true,
          allowImportingTsExtensions: true,
          // Third-party declarations are not this project's contract: Drizzle's and Vite's own
          // `.d.ts` files disagree with each other about `ImportMeta`, and checking them says
          // nothing about the app. Everything under `src` is still checked strictly.
          skipLibCheck: true,
          noEmit: true,
        },
        include: ["src", "*.ts"],
      },
      null,
      2,
    )}\n`,
  "vite.config.ts": () =>
    `import { defineConfig } from "vite";

// The dev server proxies the API to Bun, so the browser talks to one origin in dev and in
// production alike — and a port that is already taken is stepped over, never killed.
export default defineConfig({
  server: { port: 5173, strictPort: false, proxy: { "/api": "http://localhost:3000" } },
  build: { outDir: "dist", emptyOutDir: true },
});
`,
  "drizzle.config.ts": () =>
    `import { defineConfig } from "drizzle-kit";

export default defineConfig({
  dialect: "sqlite",
  schema: "./src/db/schema.ts",
  out: "./drizzle",
  dbCredentials: { url: process.env.DATABASE_URL ?? "./data.db" },
});
`,
  "index.html": (name) =>
    `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${name}</title>
    <link rel="stylesheet" href="/src/style.css" />
  </head>
  <body>
    <main id="app"></main>
    <script type="module" src="/src/main.ts"></script>
  </body>
</html>
`,
  "src/db/client.ts": () =>
    `import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import * as schema from "./schema.ts";

/** One typed handle over the database. Every query in the app goes through it. */
export const db = drizzle(new Database(process.env.DATABASE_URL ?? "./data.db"), { schema });
`,
  "src/db/schema.ts": () =>
    `import { sqliteTable, text, integer } from "drizzle-orm/sqlite-core";
import type { InferSelectModel, InferInsertModel } from "drizzle-orm";

// The single source of truth for the app's data. Row types are inferred from it below, and the
// API contract in src/shared/api.ts is built from those — a column change is a type error.
export const items = sqliteTable("items", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  title: text("title").notNull(),
  createdAt: integer("created_at", { mode: "timestamp" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export type Item = InferSelectModel<typeof items>;
export type NewItem = InferInsertModel<typeof items>;
`,
  "src/shared/api.ts": () =>
    `import type { Item } from "../db/schema.ts";

/** The contract. The server returns these; the browser imports the same module to read them. */
export interface ApiRoutes {
  "GET /api/items": { response: Item[] };
  "POST /api/items": { body: { title: string }; response: Item };
}

export type Json<T> = T extends Date ? string : T extends object ? { [K in keyof T]: Json<T[K]> } : T;
`,
  "src/main.ts": () =>
    `// The browser entry. The interface task replaces this; it exists from the first commit so the
// build is green before anyone has written a line of it.
const app = document.querySelector<HTMLElement>("#app");
if (app) app.textContent = "";
`,
  "src/style.css": () =>
    `:root {
  color-scheme: light dark;
  /* The scales. Everything below uses these, and nothing uses a loose pixel value. */
  --space-1: 0.25rem;
  --space-2: 0.5rem;
  --space-3: 1rem;
  --space-4: 1.5rem;
  --space-5: 2.5rem;
  --text-sm: 0.875rem;
  --text-base: 1rem;
  --text-lg: 1.25rem;
  --text-xl: 1.875rem;
  --radius: 0.5rem;
  --bg: #fbfbfa;
  --surface: #ffffff;
  --ink: #16150f;
  --muted: #6b6a62;
  --line: #e6e4dd;
  --accent: #3b5bdb;
}

@media (prefers-color-scheme: dark) {
  :root {
    --bg: #14140f;
    --surface: #1c1c17;
    --ink: #f2f0e8;
    --muted: #9b998e;
    --line: #2c2b24;
    --accent: #91a7ff;
  }
}

* {
  box-sizing: border-box;
}

body {
  margin: 0;
  background: var(--bg);
  color: var(--ink);
  font: var(--text-base) / 1.5 ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif;
}

:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}

@media (prefers-reduced-motion: reduce) {
  * {
    animation-duration: 0.01ms !important;
    transition-duration: 0.01ms !important;
  }
}
`,
  "src/server.ts": () =>
    `/** The API, and the built app in production. Routes are declared, not matched by hand. */
const port = Number(process.env.PORT ?? 3000);

const server = Bun.serve({
  // A taken port is stepped over rather than fought over.
  port,
  development: process.env.NODE_ENV !== "production",
  routes: {
    "/api/health": () => Response.json({ ok: true }),
  },
  fetch() {
    return new Response("not found", { status: 404 });
  },
});

console.log(\`listening on \${server.url}\`);
`,
  ".gitignore": () => "node_modules\ndist\ndata.db*\n.sgx\n",
};

/**
 * Why the directory cannot be scaffolded, or null.
 *
 * The scaffold owns `package.json`: leaving someone else's in place means the app's dependencies,
 * scripts and `tsconfig` include are another project's, and no check it runs can pass. A run that
 * lands here was not started greenfield, so say that rather than interleaving two projects.
 */
export function scaffoldBlocker(dir: string): string | null {
  const manifest = join(dir, "package.json");
  if (!existsSync(manifest)) return null;
  let name = "";
  try {
    name = String((JSON.parse(readFileSync(manifest, "utf8")) as { name?: unknown }).name ?? "");
  } catch {
    name = "";
  }
  return `${name ? `'${name}'` : "another project"} already has a package.json here: bun-app scaffolds a new project and cannot share one. Run it from an empty directory, or with a greenfield config.`;
}

/** Write the scaffold into a directory. Existing files are left alone. */
export function writeScaffold(dir: string, name: string): string[] {
  const written: string[] = [];
  for (const [path, render] of Object.entries(SCAFFOLD)) {
    const full = join(dir, path);
    if (existsSync(full)) continue;
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, render(name));
    written.push(path);
  }
  return written;
}

/**
 * The scaffold as a stage: the same files every time, and an install, with no worker involved.
 *
 * This is `jev-ship`'s recipe argument at its strongest. Scaffolding is identical work for a given
 * stack, and a model that improvises it each run is paying tokens for a new chance to go wrong —
 * and improvising a Drizzle setup is exactly where a model invents a driver that does not exist.
 */
export const scaffoldStage: Stage = {
  name: "scaffold",
  async run(ctx, options) {
    const name = typeof options.name === "string" ? options.name : appName(ctx.task.brief.split("\n")[0]!.replace(SCAFFOLD_BRIEF, ""));
    // A greenfield worktree started empty, so a package.json in it is this run's own scaffold — a
    // retry finds the previous attempt's, and blocking on it would stop the run on itself.
    const blocker = ctx.config.greenfield ? null : scaffoldBlocker(ctx.dir);
    if (blocker) return { status: "stop", reason: blocker, decision: "ask-owner" };
    const written = writeScaffold(ctx.dir, name);
    ctx.log("scaffold", { files: written.length });
    if (options.install === false || written.length === 0) return { status: "ok", reason: written.length ? `${written.length} files written` : "already scaffolded" };
    const install = await runCommand(ctx.dir, "bun install", 300);
    if (!install.passed) return { status: "retry", reason: `bun install failed: ${install.detail.split("\n").at(-1) ?? ""}` };
    return { status: "ok", reason: `${written.length} files written, dependencies installed` };
  },
};

/** The scaffold task's brief, before the app's own. The stage strips it to name the app. */
const SCAFFOLD_BRIEF = "Scaffold a typed Bun + Vite + Drizzle app for: ";

/** A directory-safe name from the brief: the first few words, hyphenated. */
export function appName(brief: string): string {
  const slug = brief
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .split("-")
    .slice(0, 3)
    .join("-");
  return slug || "app";
}

const task = (spec: TaskSpec & { slice?: keyof typeof SLICES }): TaskSpec => {
  const { slice, ...rest } = spec;
  return { ...rest, brief: [rest.brief, "", HOUSE_RULES, ...(slice ? ["", SLICES[slice]!] : [])].join("\n") };
};

/**
 * The whole app as six tasks, from one line — the file layout the prompt always implied, with the
 * dependencies made explicit so the harness can schedule them. The schema comes first because
 * everything downstream infers its types from it.
 */
export function appTasks(brief: string): TaskSpec[] {
  return [
    task({
      id: "scaffold",
      title: "scaffold the project",
      kind: "setup",
      brief: `${SCAFFOLD_BRIEF}${brief}`,
      files: ["package.json", "tsconfig.json", "vite.config.ts", "drizzle.config.ts", "index.html", "src/style.css", "src/server.ts", "src/db/client.ts", "src/db/schema.ts", "src/shared/api.ts"],
      // Named, because `setup` is no check's kind: with only the optional drift check left, nothing
      // would count and the task could never pass.
      checks: ["typecheck"],
      acceptance: "the project installs and type-checks on the empty shell",
    }),
    task({
      id: "schema",
      title: "the data model",
      kind: "feature",
      slice: "db",
      brief: `Model the data for: ${brief}. Replace the placeholder table with the real one.`,
      files: ["src/db/schema.ts", "src/shared/api.ts"],
      deps: ["scaffold"],
      checks: ["typecheck"],
      acceptance: "the schema describes exactly what the app stores, and every row and API type is inferred from it",
    }),
    task({
      id: "server",
      title: "the server and its API",
      kind: "feature",
      slice: "server",
      brief: `Build the server for: ${brief}. Every query goes through the Drizzle handle, and every route returns what \`src/shared/api.ts\` declares.`,
      files: ["src/server.ts", "src/server.test.ts"],
      deps: ["schema"],
      acceptance: "`bun test` covers every route's success and failure path against a temporary database",
    }),
    task({
      id: "ui",
      title: "the interface",
      kind: "feature",
      slice: "ui",
      brief: `Build the interface for: ${brief}. It talks to the API through the shared contract.`,
      files: ["index.html", "src/main.ts", "src/ui.ts"],
      deps: ["server"],
      acceptance: "the main flow works end to end in a browser, with empty, loading and error states",
    }),
    task({
      id: "style",
      title: "the look",
      kind: "feature",
      slice: "style",
      brief: `Style the app for: ${brief}. Use the scales already on \`:root\`; add to them rather than working around them.`,
      files: ["src/style.css"],
      deps: ["ui"],
      acceptance: "light and dark are both correct, it works at 360px wide, and it does not read as a default template",
    }),
    task({
      id: "readme",
      title: "the README",
      kind: "docs",
      slice: "docs",
      brief: `Write the README for: ${brief}.`,
      files: ["README.md"],
      deps: ["ui"],
      checks: ["typecheck"],
      acceptance: "what it is, how to run it, the schema it keeps, and the decisions that were made",
    }),
  ];
}

/** `bun-app`: the preset, the scaffold stage, and the planner that needs no model. */
export const bunAppPlugin = definePlugin({
  name: "bun-app",
  description: "one line to a typed Bun + Vite + Drizzle app: written scaffold, six planned tasks, checks that type-check and build",
  stages: [scaffoldStage],
  presets: {
    "bun-app": {
      description: "a full-stack Bun + Vite + Drizzle/SQLite app from one line, typed end to end",
      config: {
        planner: "bun-app",
        plugins: ["bun-app"],
        // A new app, not a change to this repository: every worktree is cut from an empty commit
        // so the scaffold owns package.json and tsconfig.json (docs/harness.md).
        greenfield: true,
        human: "none",
        attempts: 3,
        parallel: 1,
        // `scaffold` writes the shell before the brief is packed, so the worker's context is the
        // project it is about to edit rather than an empty directory.
        flow: ["route", "scaffold", "context", "work", "verify", "finish", "commit"],
        checks: [
          // Type safety is a check the orchestrator runs, not an instruction a worker may forget.
          { name: "typecheck", kind: "command", run: "bun run typecheck", kinds: ["feature", "code", "docs", "test"] },
          { name: "build", kind: "command", run: "bun run build", kinds: ["feature", "code"] },
          { name: "tests", kind: "tests", kinds: ["feature", "code", "test"] },
          { name: "drift", kind: "drift", optional: true },
        ],
      },
    },
  },
  planners: {
    "bun-app": (ctx: RunContext) => appTasks(ctx.brief),
  },
  report(_ctx: RunContext, summary) {
    if (summary.accepted === 0) return;
    return [`bun-app: ${summary.accepted} task${summary.accepted === 1 ? "" : "s"} on ${summary.branch}`, `run it: git switch ${summary.branch} && bun install && bun run db:push && bun run dev`].join("\n");
  },
});
