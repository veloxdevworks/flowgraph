---
"@flowgraph/core": minor
"@flowgraph/spec": minor
"@flowgraph/checkpoint-sqlite": patch
---

Add run memory: `scope: run`, a key-value scratchpad shared by every node and agent of a thread.

- Run memory is checkpointed with the thread (reserved `__memory` channel), so it resumes, forks and time-travels with it, and needs no `runtime.memory`. Same operations and value rules as other scopes; fixed limits of 8 KB per item, 500 items and 256 KB per thread.
- Writes are replayed in order by the channel reducer, so parallel branches and map items that increment or append the same key both count.
- Reads with no explicit scope check `run` first. In a graph without `runtime.memory`, a `memory` node with no scope uses `run`, and agents can recall from and `remember` into `scopes: [run]`.
- New `memory` node op `promote` copies run items (by `key` or `prefix`) into a long-term scope, optionally removing them (`remove: true`).
- Embedded subgraphs start from the parent's run memory and hand their changes back.
- `getState(threadId).runMemory` returns the thread's run memory; `memoryOf(ctx)` gives code a run-memory handle when `ctx.memory` is absent. `ctx.memory` is still absent without `runtime.memory`.
