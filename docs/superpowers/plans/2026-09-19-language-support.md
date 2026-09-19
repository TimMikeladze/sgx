# Extensible Language Support Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add token-efficient structural and graph support for Rust, C#, Java, PHP, Ruby, Lua, Racket, JSON, YAML, Markdown, HTML/HTMX, and CSS.

**Architecture:** A central language registry is the parser seam. Bundled Tree-sitter grammars use capture-driven extractors; non-bundled formats use focused text extractors returning the same records. Module resolution uses adapters selected by registry metadata.

**Tech Stack:** Bun, TypeScript, `@vscode/tree-sitter-wasm`, Bun test, SQLite graph store.

**Spec:** `docs/superpowers/specs/2026-09-19-language-support-design.md`

## Global Constraints

- Preserve standalone compiled binaries through static WASM imports.
- Preserve deterministic output and stable L0-L3 token budgeting.
- Malformed input never throws out of `parseFile`.
- Do not touch the user's existing `.ship/run.lock` deletion.

## Review Focus

- A grammar with syntax errors must return `partial`, not abort indexing.
- Unicode offsets from both parser families must remain UTF-8 byte offsets.
- Registry extension matching must remain case-insensitive and exact.
- Text extractors must not index every scalar/tag/declaration and flood the graph.
- New resolver families must not fall through to ECMAScript resolution.

---

### Task 1: Central language registry

**Files:**
- Create: `src/parse/registry.ts`
- Modify: `src/parse/lang.ts`, `src/parse/runtime.ts`, `src/parse/parse.ts`, `src/parse/types.ts`
- Test: `src/parse/parse.test.ts`

**Interfaces:**
- Produces: `languageDefinition(id)`, `detectLanguage(path)`, and a definition containing extensions, runtime, extractor, resolver family, export policy, and outline style.

- [ ] Add a failing test proving every current extension resolves through the registry and unknown extensions return `null`.
- [ ] Run `bun test src/parse/parse.test.ts` and confirm the registry interface is missing.
- [ ] Move current grammar/extractor wiring behind the registry without changing `ParseResult` behavior.
- [ ] Run parser tests, typecheck, and commit.

### Task 2: Rust deep support

**Files:**
- Create: `src/parse/queries/rust.ts`, `src/parse/extract/rust.ts`
- Modify: registry, types, module resolver, resolver policy, default test globs
- Test: parser and index tests

**Interfaces:**
- Consumes: Task 1 registry definition.
- Produces: `.rs` parsing for functions, structs, enums, traits, impl methods, types, consts, `use` imports, calls, docs, `#[test]`, and crate-local resolution.

- [ ] Add failing literal extraction tests for representative Rust source.
- [ ] Run the focused parser test and confirm `unsupported-language`.
- [ ] Implement the Rust query/extractor and register the bundled WASM.
- [ ] Add a failing repository test for `mod`/`use` resolution, then implement Rust path resolution.
- [ ] Run focused tests, typecheck, and commit.

### Task 3: Bundled OO/dynamic languages

**Files:**
- Create: query and extractor modules for C#, Java, PHP, and Ruby
- Modify: registry, types, resolver adapters, test globs
- Test: parser and index tests

**Interfaces:**
- Consumes: registry and resolver seam.
- Produces: declarations, nesting, imports, calls, docs, tests, and repository-local resolution for `.cs`, `.java`, `.php`, `.rb`.

- [ ] Add table-driven failing extraction tests with literal expected symbols and imports.
- [ ] Confirm all four currently fail as unsupported.
- [ ] Implement shared extraction helpers plus language-specific queries and import handling.
- [ ] Add and satisfy representative cross-file resolution tests for namespace/package/relative imports.
- [ ] Run focused tests, typecheck, and commit.

### Task 4: Structural text extractors

**Files:**
- Create: `src/parse/extract/text.ts` and focused extractors for Lua, Racket, JSON, YAML, Markdown, and HTML
- Modify: registry, builder span interface, types, resolver adapters
- Test: parser and index tests

**Interfaces:**
- Consumes: registry text-extractor branch and `Builder` source spans.
- Produces: token-efficient addressable symbols plus local links/imports for `.lua`, `.rkt`, `.json`, `.yaml`/`.yml`, `.md`/`.markdown`, `.html`/`.htm`.

- [ ] Add failing tests for declarations/headings/key paths/HTML IDs and local references.
- [ ] Confirm every format currently fails as unsupported or module-only.
- [ ] Generalize `Builder` from Tree-sitter nodes to source spans and implement focused scanners.
- [ ] Add malformed-input and Unicode-offset tests and make them pass.
- [ ] Run focused tests, typecheck, and commit.

### Task 5: CSS and HTMX semantics

**Files:**
- Create: `src/parse/queries/css.ts`, `src/parse/extract/css.ts`
- Modify: HTML extractor, registry, resolver
- Test: parser and index tests

**Interfaces:**
- Consumes: registry and document symbol kinds.
- Produces: CSS selectors/custom properties/keyframes/imports and HTML `hx-*` route/resource references.

- [ ] Add failing CSS and HTMX tests with literal symbols/imports.
- [ ] Register the bundled CSS grammar and implement extraction.
- [ ] Extend HTML semantics for scripts, stylesheets, links, forms, and HTMX route attributes.
- [ ] Run focused tests, typecheck, and commit.

### Task 6: Rendering, UI, documentation, and release verification

**Files:**
- Modify: renderer language styles, UI language labels, `docs/spec.md`, `README.md`
- Test: render, UI, binary, and full-suite tests

**Interfaces:**
- Consumes: every language definition and new symbol kind.
- Produces: stable outlines, human labels, documented support, and standalone binary behavior.

- [ ] Add failing render tests for section/data/selector outlines without fake braces.
- [ ] Make outline style registry-driven and expose labels to the UI without importing parser WASM into the browser.
- [ ] Document support levels and extension mappings.
- [ ] Run `bun run typecheck`, `bun test`, `bun run build`, and the compiled parser smoke test.
- [ ] Perform the final review and commit fixes proven by failing tests.
