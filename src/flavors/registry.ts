import type { FlavorEvidenceKind, FlavorId } from "./types.ts";

export interface DependencyRule {
  names: readonly string[];
  trait?: string;
}

export interface PathRule {
  kind: Exclude<FlavorEvidenceKind, "dependency" | "import">;
  path: RegExp;
  content?: RegExp;
  weight: number;
  detail: string;
  trait?: string;
}

export interface ImportRule {
  sources: readonly string[];
  trait?: string;
}

export interface FlavorDefinition {
  id: FlavorId;
  label: string;
  dependencies?: readonly DependencyRule[];
  files?: readonly PathRule[];
  imports?: readonly ImportRule[];
}

export const FLAVOR_DEFINITIONS: readonly FlavorDefinition[] = [
  {
    id: "react",
    label: "React",
    dependencies: [{ names: ["react"] }, { names: ["react-dom"], trait: "react-dom" }],
    imports: [{ sources: ["react", "react-dom"] }],
    files: [{ kind: "syntax", path: /\.(?:jsx|tsx)$/i, weight: 0.35, detail: "JSX/TSX source" }],
  },
  {
    id: "nextjs",
    label: "Next.js",
    dependencies: [{ names: ["next"] }],
    imports: [{ sources: ["next"] }],
    files: [
      { kind: "config", path: /(?:^|\/)next\.config\.(?:js|cjs|mjs|ts|cts|mts)$/i, weight: 0.8, detail: "Next.js config" },
      { kind: "convention", path: /^(?:src\/)?(?:proxy|middleware)\.(?:js|ts)$/i, weight: 0.8, detail: "Next.js request boundary" },
      { kind: "convention", path: /(?:^|\/)(?:src\/)?app\/.+\/(?:page|layout|route)\.(?:js|jsx|ts|tsx)$/i, weight: 0.4, detail: "Next.js app router", trait: "app-router" },
      { kind: "convention", path: /(?:^|\/)(?:src\/)?app\/(?:page|layout|route)\.(?:js|jsx|ts|tsx)$/i, weight: 0.4, detail: "Next.js app router", trait: "app-router" },
      { kind: "convention", path: /(?:^|\/)(?:src\/)?pages\/.+\.(?:js|jsx|ts|tsx)$/i, weight: 0.4, detail: "Next.js pages router", trait: "pages-router" },
      { kind: "syntax", path: /(?:^|\/)(?:src\/)?app\/.+\.(?:js|jsx|ts|tsx)$/i, content: /^[\s;]*(?:['"]use server['"]|export\s+(?:async\s+)?function\s+(?:generateMetadata|generateStaticParams))/m, weight: 0.35, detail: "Next.js server component", trait: "server-components" },
    ],
  },
  {
    id: "vite",
    label: "Vite",
    dependencies: [{ names: ["vite"] }],
    imports: [{ sources: ["vite"] }],
    files: [
      { kind: "config", path: /(?:^|\/)vite\.config\.(?:js|cjs|mjs|ts|cts|mts)$/i, weight: 0.8, detail: "Vite config" },
      { kind: "syntax", path: /\.[cm]?[jt]sx?$/i, content: /\bimport\.meta\.env\b/, weight: 0.35, detail: "import.meta.env" },
    ],
  },
  {
    id: "svelte",
    label: "Svelte",
    dependencies: [{ names: ["svelte"] }],
    imports: [{ sources: ["svelte"] }],
    files: [{ kind: "convention", path: /\.svelte$/i, weight: 0.8, detail: "Svelte component" }],
  },
  {
    id: "sveltekit",
    label: "SvelteKit",
    dependencies: [{ names: ["@sveltejs/kit"] }],
    imports: [{ sources: ["@sveltejs/kit"] }],
    files: [
      { kind: "syntax", path: /(?:^|\/)svelte\.config\.(?:js|mjs|ts)$/i, content: /@sveltejs\/adapter-/, weight: 0.8, detail: "SvelteKit adapter", trait: "adapter" },
      { kind: "convention", path: /(?:^|\/)src\/routes\/(?:.*\/)?\+(?:page|layout|server|error)(?:\.server)?\.(?:js|ts|svelte)$/i, weight: 0.8, detail: "SvelteKit route", trait: "routes" },
    ],
  },
  {
    id: "fastapi",
    label: "FastAPI",
    dependencies: [{ names: ["fastapi"] }],
    imports: [{ sources: ["fastapi"] }],
    files: [{ kind: "syntax", path: /\.pyi?$/i, content: /(?:\bFastAPI\s*\(|\bAPIRouter\s*\(|@\w+\.(?:get|post|put|patch|delete|options|head)\s*\()/, weight: 0.35, detail: "FastAPI application or route" }],
  },
  {
    id: "graphql",
    label: "GraphQL",
    dependencies: [
      { names: ["graphql", "graphql-tag"] },
      { names: ["@apollo/client", "relay-runtime", "urql"], trait: "client" },
      { names: ["@apollo/server", "strawberry-graphql", "graphene", "graphql-core"], trait: "server" },
    ],
    imports: [
      { sources: ["graphql", "graphql-tag"] },
      { sources: ["@apollo/client", "relay-runtime", "urql"], trait: "client" },
      { sources: ["@apollo/server", "strawberry", "graphene", "graphql"], trait: "server" },
    ],
    files: [{ kind: "convention", path: /\.(?:graphql|gql)$/i, weight: 0.8, detail: "GraphQL document", trait: "schema" }],
  },
  {
    id: "htmx",
    label: "HTMX",
    dependencies: [{ names: ["htmx.org"] }],
    imports: [{ sources: ["htmx.org"] }],
    files: [{ kind: "syntax", path: /\.(?:html?|[jt]sx?|svelte)$/i, content: /(?:\bhx-(?:get|post|put|patch|delete|target)\s*=|(?:unpkg|cdn\.jsdelivr\.net)\/[^"']*htmx)/i, weight: 0.8, detail: "HTMX attribute or script" }],
  },
];
