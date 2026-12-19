# Trace execution and data flow

```sh
sgx trace 'What happens when someone submits orders?'
sgx trace 'POST /api/orders'
sgx trace orders.ts#submit --depth 5
sgx impact 'What breaks if we remove orderDate?'
sgx impact orders.ts --json
```

`trace` follows calls from an entry point. `impact` follows callers back to affected code, including calls at module scope. Both commands use the local index and run offline.

Use a path, `path#qualname`, symbol handle or bare name. A bare name can match several definitions. A question that names an identifier tries that identifier first. For questions about an action, sgx looks for a matching route and falls back to keyword search. The first line lists how sgx found the starting point.

## Read a trace

In the fixture from `src/v2/trace.test.ts`, the orders route calls `submit`. It enqueues
`store_order`, which a handler in `jobs.ts` sends to `save`. The trace marks the handler link
as inferred and supplies the line that names the job.

The number is the distance from the starting point. The first location is the line that supplied the evidence. A second location points to the symbol or resource in another file. Arrows keep their direction in an impact report, so the affected caller appears on the left.

Resolved links come from the index with confidence of at least 0.9. Inferred links include weaker name matches, framework handlers, literal job or event names, handler maps, SQL and common ORM operations. A table write can lead to functions that read that table. Field searches look for property reads, assignments and declarations. Unrelated objects can share a field name. Dynamic dispatch and computed names can be missed. Confidence scores describe the matching rule, not the probability that a path runs.

## Limits

`--depth` accepts 1 through 10 and defaults to 8. The walk keeps up to 24 starting points and 64 steps, prioritizing direct links and paths through jobs and events. A visited symbol usually appears once, so a trace can omit alternative paths.

Source inference reads up to 3,000 local indexed code files or 16 MiB. It skips files whose contents changed since indexing. Run `sgx index` to refresh stale files. The JSON result includes `targets`, `steps`, `match` and `truncated`. Each step has `from`, `to`, `depth`, `kind`, `path`, `line`, `inferred` and `confidence`.
