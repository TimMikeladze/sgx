/**
 * Loaded before every test file (bunfig.toml `[test] preload`). Tests call `main()` with the
 * working directory set to this repository, and their deliberate failures were landing in the
 * real `.sgx` telemetry — `sgx usage` then reported test fixtures as the agent's own errors.
 */
process.env.SGX_USAGE = "0";
