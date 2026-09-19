# Ecosystem Flavor Detection Design

## Intent

Cairn must identify the frameworks and ecosystem conventions that shape a
repository, not only the languages used to implement it. A package can have
several simultaneous flavors (for example Next.js, React, GraphQL, and Vite),
and a monorepo can contain packages with different flavor sets. Detection must
be explainable, incrementally refreshed, easy to extend, and cheap to include
in agent context.

The first release supports React, Next.js, Vite, Svelte, SvelteKit, FastAPI,
GraphQL, and HTMX. It also adds useful framework semantics for Next.js routes,
FastAPI endpoints, GraphQL schemas and operations, and HTMX endpoint links.

## Product behavior

- Discover package roots from manifests and workspace declarations instead of
  assigning every flavor to the repository root.
- Detect more than one flavor per package root.
- Combine manifest dependencies, configuration files, conventional paths,
  imports, and syntax evidence. A dependency or definitive configuration file
  is sufficient; weaker evidence must corroborate before activation.
- Store every activated flavor with its package root, confidence, optional
  version, traits, and the evidence that produced the result.
- Recompute affected package detections when manifests, configs, or source
  evidence change. A full index reconciles deleted package roots and evidence.
- Keep the default repo map compact. Detailed evidence is available through a
  `flavors` library/CLI/MCP query rather than being injected everywhere.
- A malformed manifest, config, GraphQL document, or framework-shaped source
  file must not abort repository indexing.

## Architecture

Flavor detection is a new deep module under `src/flavors/`. Its external seam
is deliberately small:

```ts
export function detectFlavors(context: FlavorContext): FlavorScan;
export function refreshFlavors(graph: Graph, files?: readonly string[]): FlavorScan;
export function listFlavors(graph: Graph, options?: { evidence?: boolean }): FlavorReport;
```

The implementation owns package discovery, evidence collection, scoring,
version extraction, trait inference, persistence, and deterministic ordering.
The indexer calls `refreshFlavors` after its normal parse/write pass. Renderers
and adapters consume only `listFlavors`.

Language parsing remains separate. Flavor adapters may enrich a `ParseResult`
through a private registry hook, but flavor definitions do not add conditions
to the language registry. GraphQL is registered as a structural language for
`.graphql` and `.gql`; GraphQL client/server libraries remain flavors or traits.

## Package roots

The repository root is always a package root. Additional roots come from:

- `package.json`, including npm/pnpm/Yarn workspace globs;
- `pyproject.toml`, `requirements.txt`, and `setup.py`;
- `Cargo.toml`, `go.mod`, `pom.xml`, and `*.csproj` as neutral package
  boundaries for future detectors.

Nested manifests form nested packages. Source and config evidence belongs to
the deepest package root containing its path. A workspace-only root remains in
the package table even when it has no detected flavors. Ignored directories
and files outside the indexed file set never participate.

## Detector registry

Most detectors are data definitions:

```ts
export interface FlavorDefinition {
  id: FlavorId;
  label: string;
  dependencies?: readonly string[];
  devDependencies?: readonly string[];
  configFiles?: readonly string[];
  conventionalFiles?: readonly string[];
  imports?: readonly string[];
  activate(evidence: readonly FlavorEvidence[]): FlavorActivation | null;
}
```

Definitions return evidence rather than mutating the graph. Shared collectors
read supported manifests once, inspect already-indexed imports, and match the
package-relative file inventory. Rich adapters may add a focused source scan
or parse enrichment without changing the external interface.

Evidence has a kind (`dependency`, `config`, `convention`, `import`, or
`syntax`), a repository-relative source path, a concise detail, and a weight.
Activation confidence is the capped sum of distinct evidence classes. Default
rule weights are:

- dependency: `0.80`
- definitive config: `0.80`
- convention: `0.40`
- import: `0.35`
- syntax: `0.35`

A flavor activates at `0.70`. A rule that is itself unambiguous, such as a
`.svelte` source file, `.graphql` document, or `hx-*` attribute, may carry
`0.80` regardless of its class. Repeated evidence of one class contributes
only its highest weight. Results and evidence sort by package root, flavor id,
kind, source, and detail, so identical repository state produces
byte-identical output.

## Initial definitions

- **React:** `react`/`react-dom` dependency or React imports plus JSX/TSX
  evidence. Traits include `react-dom` when present.
- **Next.js:** `next` dependency, `next.config.*`, or Next route conventions
  corroborated by `next/*` imports. Traits include `app-router`,
  `pages-router`, and `server-components` where evidenced.
- **Vite:** `vite` dependency, `vite.config.*`, or Vite imports plus
  `import.meta.env` syntax.
- **Svelte:** `svelte` dependency, `.svelte` files, or corroborated Svelte
  imports and syntax.
- **SvelteKit:** `@sveltejs/kit` dependency, `svelte.config.*` with the Kit
  adapter, or `src/routes/+*` conventions. Traits describe route/layout use.
- **FastAPI:** `fastapi` Python dependency or imports plus `FastAPI()` /
  `APIRouter()` and route-decorator syntax.
- **GraphQL:** `.graphql`/`.gql` files, `graphql` dependencies, or imports from
  common GraphQL libraries. Traits identify schema, client, and server
  evidence without turning Apollo, Relay, Strawberry, or Graphene into aliases
  for generic GraphQL.
- **HTMX:** `htmx.org` dependency or CDN/script evidence, or `hx-*` syntax.

Dependency versions are retained exactly as declared, with common range
prefixes removed only for the compact display label. Conflicting declarations
remain evidence; the nearest package manifest wins the displayed version.

## Persistence

A migration adds three tables:

- `packages(root PRIMARY KEY, manifest_path, name)`, with nullable manifest
  and name fields for the repository root;
- `flavors(package_root, flavor, label, version, confidence, traits_json,
  PRIMARY KEY(package_root, flavor))`;
- `flavor_evidence(package_root, flavor, kind, source, detail, weight,
  PRIMARY KEY(package_root, flavor, kind, source, detail))`.

Foreign keys cascade from `flavors` to `packages` and from evidence to its
flavor. The subsystem replaces detection rows transactionally after a scan.
Flavor-only changes bump the graph epoch so watchers and the UI refresh, but a
no-op scan does not.

## Framework graph enrichment

Enrichment uses ordinary Cairn symbols and existing `references`/`imports`
edges, preserving compatibility with context ranking and impact analysis.

- **Next.js:** route files add exported `route`, `layout`, `page`, and
  `middleware` symbols. App-router paths normalize route groups, parallel
  segments, dynamic parameters, and route handlers. Pages-router paths become
  URL patterns. Route-handler HTTP methods are recorded in signatures.
- **FastAPI:** decorated Python functions add an endpoint symbol containing
  the HTTP method and normalized route template. Router prefixes and
  `include_router` links are followed when literals make that safe. Dependency
  calls and request/response model references remain normal graph references.
- **GraphQL:** `.graphql`/`.gql` extraction adds type, interface, enum, input,
  field, query, mutation, subscription, fragment, and operation symbols.
  Fragment spreads and named type references become graph references. Parsing
  is structural and tolerant: valid declarations before malformed input remain
  available and the file is marked partial.
- **HTMX:** existing `hx-get`/`hx-post`/`hx-put`/`hx-patch`/`hx-delete`
  references are normalized by method and path and linked to matching Next.js
  or FastAPI endpoint symbols at confidence `1.0` for exact static paths and
  `0.8` for matching parameterized templates.

Generated framework symbols use the same deterministic handle rules as parser
symbols and point to real source spans, so `find`, `outline`, `show`, context,
notes, and change tracking continue to work without a parallel graph.

## Queries and presentation

`cairn flavors` prints one compact line per package:

```text
. · Next.js 15 [app-router, server-components] · React 19 · GraphQL
apps/api · FastAPI 0.115 · GraphQL [schema]
```

`cairn flavors --evidence` adds indented evidence lines. `--json` returns the
same stable report shape. The MCP `flavors` tool exposes the compact report and
an `evidence` boolean. Repo-map output starts with a single `flavors:` line
when detections exist and a `framework:` count line when enriched symbols
exist. The UI overview exposes the same report; visual redesign is out of
scope.

## Incrementality and failure handling

The initial implementation may rescan the small manifest/config inventory on
every changed index batch, but it must reuse imports already in SQLite and
must not reparse unchanged source files. This keeps the implementation simple
while package-level detection remains cheap. A later detector can optimize its
collector without changing callers.

Unreadable or malformed manifests contribute no dependency evidence and are
reported nowhere by default. Invalid evidence is ignored rather than lowering
confidence. Detectors never execute repository code or import configuration
files; all inspection is static.

## Extensibility contract

Adding a data-defined flavor requires one registry entry and fixtures. Adding
a rich flavor may also provide a focused enricher, but it must return standard
parse records and evidence. No detector may write SQLite directly, depend on
another detector's internal state, or alter the language registry.

## Verification

- Unit tests cover package ownership, every evidence class, scoring,
  deterministic ordering, malformed manifests, and all initial detectors.
- Index integration tests cover persistence, deletion, no-op refresh, epoch
  behavior, and monorepos with overlapping flavors.
- Parser/index tests cover Next.js routes, FastAPI routes, GraphQL structures,
  and HTMX-to-endpoint links.
- CLI, MCP, map, UI API, typecheck, full test suite, compiled build, and an
  end-to-end fixture prove the shipped interfaces.

## Non-goals

- Executing framework CLIs or configuration modules.
- Downloading package metadata or resolving installed transitive dependencies.
- Perfect type-aware React component or GraphQL resolver analysis.
- A universal plugin ABI or third-party dynamic code loading. The source
  registry is the supported extension point for this release.
