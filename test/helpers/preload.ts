/**
 * Loaded before every test file (bunfig.toml `[test] preload`). Tests call `main()` with the
 * working directory set to this repository, and their deliberate failures were landing in the
 * real `.sgx` telemetry — `sgx usage` then reported test fixtures as the agent's own errors.
 */
process.env.SGX_USAGE = "0";

/**
 * Tests never reach a model. `where` routes weak matches through jev on its own when a key is set,
 * so a key in the developer's shell would turn an ordinary `where` test into a network call. Tests
 * that exercise a transport inject `fetch` and a key explicitly.
 */
for (const key of ["SGX_TYPESAFE_API_KEY", "TYPESAFE_API_KEY", "ANTHROPIC_API_KEY"]) delete process.env[key];
