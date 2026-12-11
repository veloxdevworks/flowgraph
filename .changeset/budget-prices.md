---
"@flowgraph/spec": minor
"@flowgraph/core": minor
---

`runtime.budget.prices` lets a graph list USD rates per million input and output tokens, keyed by model id or provider name. Calls from providers that report tokens but no price (LangChain vendors, Cursor) are then priced from the table, so `maxUSD` can cap them. A price the provider reports always wins; a call that reports only a total is charged at the higher rate. The `mock` and dry-run providers now report a known cost of zero, so a USD cap on a test or dry run no longer warns about unpriced calls.

`BUDGET_USD_UNPRICED` now also covers Cursor nodes, including the built-in `cursor` provider with no `providers:` entry, is quiet once a price is listed, and points at nodes inside `map` and inline subgraphs by their place in the graph.

**What to change:** nothing for existing graphs. To cap LangChain or Cursor spend with `maxUSD`, add your rates under `runtime.budget.prices`. Cursor token counts are estimates for now, so leave headroom.
