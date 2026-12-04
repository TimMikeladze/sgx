# Notes on shell reads, and Rust method callers

Two gaps found while using sgx on a Rust workspace (dux, 2026-12-03).

## Notes for files read through the shell

The PreToolUse hook matches `Read|Edit|Write|MultiEdit|NotebookEdit|apply_patch`. An agent that reads a
file with `cat`, `sed -n`, `head` or `rg` gets no notes for it.

Measured with a logging hook on Claude Code 2.1.336 (`claude -p`, Code Mode on through `--settings`):

- A REPL `file()` read fires PreToolUse as `Read` with `tool_input.file_path`. The current matcher
  already sees it.
- A REPL `$` command fires PreToolUse as `Bash` with `tool_input.command`. So does a plain `Bash` call.
- `additionalContext` from both reached the model.

Change:

- `TOUCH_MATCHER` gains `Bash`. `sgx init` replaces the matcher on an sgx PreToolUse entry it wrote
  before, so existing repositories pick it up on the next `init`.
- For `Bash`, the hook splits the command into shell words and keeps the ones that name an existing
  file inside the repository, relative to the hook's `cwd`. `path:12` and `path:12:3` count as
  `path`. Directories, globs, flags and anything outside the repository are skipped. At most 8 files
  per command, so `rg foo $(git ls-files)` style commands can't flood the context.
- A Bash command that names no file answers nothing and reads no notes.

## Rust method callers

`sgx brief crates/dux-lake/src/publish.rs` reports 0 callers for `Lake.publish`. Callers count only
at confidence 0.9 and up, and every Rust method call on a local fell to the name match (0.2 when more
than one `publish` exists). Four reasons:

- The Rust extractor records no locals, so a receiver never has a declared type.
- `impl Lake` blocks live in other files than `struct Lake` (`publish.rs` vs `catalog.rs`). The
  resolver looked for `Lake.publish` only in the file that declares `Lake`.
- `use dux_lake::Lake` names a workspace crate. Rust module resolution handled `crate::`, `self::`,
  `super::` and relative paths only.
- `pub use catalog::Lake` in `lib.rs` was a plain import, so a lookup through `lib.rs` stopped there.

Change:

- Rust locals: a function parameter `name: Type`, `let name: Type = ...`, `let name = Type::f(...)`
  (also with `?`, `.unwrap()`, `.expect(...)`, `.await` after it) and `let name = Type { ... }`.
  The type drops `&`, `mut`, lifetimes and `dyn`/`impl`, and `Box`, `Arc` and `Rc` are unwrapped, since method calls go through them to the inner type. `Mutex<T>` is not:
  `m.lock()` is the mutex's method. `Self` is the impl's type. `Type::f(...)` is a guess that `f`
  returns `Type` (`new`, `open`, `create` do); if `Type` has no member of the called name the
  resolver falls through to the name match as before. A type written with another crate's path keeps
  the path (see Chained receivers below): the last segment alone could match an unrelated repo type.
- The indexer records an extractor version in `meta`. A full index whose stored version differs
  reparses every file once, so an existing `.sgx` picks up Rust locals without being deleted.
- Resolver: when a member is not in the type's own file and the type is Rust, look for
  `Type.member` in every Rust file of the same crate (the longest Cargo root that holds the type's
  file). Same for `self.f()` in an impl whose struct is in another file, and for `Type::f()`.
- Modules: `Cargo.toml` `[package] name` maps a crate name (`-` read as `_`) to its root, so
  `dux_lake::x::Y` resolves inside `crates/dux-lake/src`.
- `pub use` and `pub(crate) use` record a `reexport` binding, which `lookupExport` follows.

### Chained receivers

The compute engine's call still had no edge after the above:

```rust
let lake = self.0.data.lake.clone();          // Compute(Arc<Inner>), Inner.data: Data, Data.lake: Arc<Mutex<Lake>>
lake.lock().map_err(|_| "lake poisoned")?.publish(&table, &paths, &mode)
```

The receiver was recorded as unknown (`?`), and 16 Rust `publish` methods is past the ambiguous-name
cap of 5, so the call got no edge at all. Change:

- **Receiver chains.** The Rust extractor records the receiver as a chain instead of giving up:
  `lake.lock().map_err()?`, `self.0.data.lake`, `Lake::open()?`, `helper().await`. Steps are `.field`,
  `.method()`, `?` and `.await`; a root is a name, `self`, `Type::f()` or `f()`. Anything else (an index,
  a closure, a macro) is still `?`. At most 8 steps.
- **Struct field types.** Named fields and tuple fields (`.0`) are stored as locals of the struct symbol,
  named `.lake` and `.0` so they never shadow a variable.
- **Types keep their containers.** A Rust local or field type is stored as `Mutex<Lake>`, `Option<Lake>`,
  not `Mutex`. `Arc`, `Box`, `Rc`, `&` and the lock guards are dropped, since method calls go through
  them. A container's own path (`std::sync::Mutex`, `tokio::sync::RwLock`) is fine. A leaf type
  written with another crate's path keeps it (`reqwest::Client`, `dux_lake::Lake`). The resolver
  looks it up through the module resolver, so a workspace crate's type links; any other path is an
  outside type, every step on it stays outside, and `c.get().unwrap().publish()` links to nothing.
- When one scope binds a name more than once (`let engine = spawn_blocking(..)` around
  `let engine = QueryEngine::open(..)?`), a written type wins over a chain or an outside type.
  Locals carry no line, so this is a guess that the typed binding is the one used. It is the binding
  the resolver used before chains were recorded, so it links nothing step 1 didn't.
- Incremental index: a chain never names the struct whose field it reads, so when a Rust struct or
  enum body, a signature, or the set of symbols changes, every Rust call with a chain receiver is
  resolved again (6,293 symbols on dux; an index after a one-field edit takes 3.0 s).
- **Typing a chain**, in the file each type was written in (a field type in `engine.rs` resolves through
  `engine.rs`'s `use` lines):
  - `clone()`, `to_owned()`, `as_ref()`, `as_mut()`, `borrow()`, `borrow_mut()` and `.await` keep the type.
  - `lock()`/`try_lock()` on `Mutex<T>` and `read()`/`write()` on `RwLock<T>` give a lock of `T`. `?`,
    `unwrap()`, `expect()` and `.await` on it give `T`, `map_err()` keeps it, and a method called on
    it directly is `T`'s. That covers std (`Result<Guard>`), tokio and parking_lot (the guard) alike.
  - `?`, `unwrap()`, `expect()`, `unwrap_or*()` on `Result<T, _>` and `Option<T>` give `T`;
    `map_err()`, `context()`, `with_context()`, `ok_or*()` keep the container.
  - A method of a repository type gives its declared return type, read from the signature
    (`-> Result<Self>` on `impl Lake` is `Result<Lake>`). `impl Trait` and `dyn Trait` are the trait.
  - `.field` on a repository struct gives the field's type.
  - A generic (`S`) or a std type with no rule here (`Vec`) leaves the chain untyped.
- A path call (`results::save()`, `Lake::open()`) records its receiver as `results::`, so a local
  variable named `results` never gives it a type. A full module path (`crate::results::save()`,
  `dux_lake::catalog::open()`) resolves through the module resolver at 1.0; it used to fall to the
  unique-name match.
- `let lake = self.0.data.lake.clone()` is stored as the chain and typed when `lake` is used.
- If the chain types to a repository type, the call resolves to its member at 0.9, as a typed local
  does. If it types to a container or an outside type, the method is that type's and nothing links.
  If any step can't be typed, the receiver counts as unknown, exactly as before.

Not covered: trait methods called through a generic (`T: Publisher`), iterator and collection
methods (`v.iter()`, `map.get(k)`), closures' inferred argument types, macros. Those stay on the
name match.

## Tests

- `src/v2/hook.test.ts`: a Bash `sed -n '1,40p' src/auth/login.ts` gets the file's note; `ls` and a
  command naming only a directory get nothing.
- `src/index/index.test.ts`: a two-crate workspace where `struct Lake` and `impl Lake { fn publish }`
  are in different files, re-exported from `lib.rs`, and called from the other crate through a
  parameter, `let` + `Lake::open()?`, `Arc<Lake>`, and `self.publish()` in the split impl. All
  resolve at 0.9; `m.lock()` on a `Mutex<Lake>` does not.
- The same file: the compute-engine shape (`self.0.data.lake.clone()` then
  `lake.lock().map_err(..)?.publish(..)`) with the struct chain split over files, a method returning a
  `MutexGuard<Lake>` (`self.lake().publish()`), a workspace-crate path root
  (`dux_lake::Lake::open().unwrap()`), `impl Trait` parameters, a module path beside a local of the
  same name, a shadowed `let`, and chains through `reqwest::Client` and `Vec` that must not link at 0.9.
  Then a field type and a return type change, and a non-force index moves the edge to the new type.
