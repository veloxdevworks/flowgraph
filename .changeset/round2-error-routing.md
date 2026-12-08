---
"@flowgraph/core": minor
---

Record what failed when `on.error` routes, and let a subgraph's `fail` reach
its caller's route. `on.error: route:` and routing `node:error` hooks now write
an `ERROR_ROUTED` issue (failed node id, error code and message), and templates,
node `input` and `when` read the latest recovered failure as `{{ lastError }}`.
A `subgraph` node with `on.error: route:<node>` sends a `fail` inside its child
to that route instead of ending the run (also for a mapped subgraph item);
`continue`, hooks and retries still cannot turn a `fail` into success. Lint no
longer warns `NO_INBOUND_EDGE` for a node reached only through `on.error`.
