# Extensible Language Support Design

## Goal

Cairn indexes useful, token-efficient outlines and graph edges for Rust, C#, Java, PHP, Ruby, Lua, Racket, JSON, YAML, Markdown, HTML/HTMX, and CSS while making subsequent languages inexpensive to add.

## Interface

Language detection, parser loading, extraction, export policy, outline style, and module-resolution family are described once in a language registry. The parser consumes that registry without language switches. The index resolver consumes the same metadata through a small resolver-adapter seam.

Tree-sitter languages use statically imported ABI-compatible WASM so compiled binaries remain standalone. Languages without a bundled grammar use focused text extractors until an ABI-compatible grammar is shipped; callers receive the same `ParseResult` either way.

## Support levels

- Code languages expose declarations, nesting, documentation, calls/references, imports, tests, entry points, and best-effort repository-local module resolution.
- Document and data languages expose addressable regions rather than every syntax node: Markdown headings, JSON/YAML object paths, HTML IDs/templates/custom elements, HTMX route attributes, CSS selectors/custom properties/keyframes, and local links/assets.
- Unsupported or malformed constructs degrade to partial results and never abort an index.

## Graph model

Add symbol kinds `section`, `key`, `selector`, `property`, and `element`. Existing reference and import edges remain the storage primitives: local document/resource links are imports, while names inside a file are references. This avoids a database migration and keeps ranking behavior stable.

## Token-cost constraints

- Index only meaningful, addressable regions; never every scalar, tag, or CSS declaration.
- Signatures stay one line and bodies remain available through the existing L0-L3 fidelity ladder.
- Share extraction helpers across language families without hiding language-specific resolution rules.
- Load grammars lazily per worker as today.

## Verification

Each language has detection and extraction tests with literal expected symbols/imports. Representative languages also have cross-file resolution tests. Worker-pool parity, typechecking, the full suite, and the compiled-binary parser smoke test must remain green.
