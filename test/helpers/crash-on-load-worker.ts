// A parse worker whose module fails to load, as src/parse/worker.ts does without node_modules.
throw new Error("crash on load");
