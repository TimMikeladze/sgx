/**
 * Loaded before every test file (bunfig.toml `[test] preload`). Tests never reach a model: distill and
 * ask --explain take a stand-in completer, and a key in the developer's shell must not change that.
 */
for (const key of ["ANTHROPIC_API_KEY"]) delete process.env[key];
