# Lookup and learning

An agent should find a decision even when it lives in a document, a later message or a neighbouring project. The default scope stays local. Hooks must run offline, respect the enabled list and leave the agent's actions alone.

- [x] Use one retrieval path for code, Markdown sections, sessions and project history. Keep exact symbols, source locations, prompt budgets and the JSON contract.
- [x] Propose local notes from completed work, surface conflicts, and use observed edits and feedback to improve subsequent lookups. Keep private drafts out of git.
- [x] Diagnose host wiring, expose tools before the first note and support explicit searches across repositories.
- [x] Trace execution and data flow, marking inferences separately from resolved references.
- [x] Exercise the CLI, hooks, MCP, dashboard and package with the checks used in CI. Compare eight application questions against the previous retrieval results.

Measure file retrieval separately from answer correctness. Record observable actions, never claim token savings without paired runs. External model calls stay explicit.

## Verification

With local vectors enabled, the prompt hook included the expected source file on 8 of 8 application questions, up from 6. The same questions guided development, so this measures regression coverage. On the two repository evaluation sets the answer appeared in 15 of 18 and 8 of 12 context packs, up from 14 and 8. The packs grew by about 560 characters on average. The first relevant result in `find` moved down on one set and up on the other (mean reciprocal rank 0.459 to 0.435 and 0.528 to 0.590). These measurements do not establish a reduction in model calls or cost.

See [reviewing drafts](learning.md), [measuring file suggestions](feedback.md) and [following dependencies](trace.md).
