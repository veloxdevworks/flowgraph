---
"@flowgraph/core": minor
"@flowgraph/checkpoint-sqlite": minor
---

Report long-term memory writes and let hosts list stored memory.

- Every committed write through `ctx.memory`, the `memory` node or the agent `remember` tool emits a `memory.write` event: `{ nodeId, op, scope, key, version, deduped }`, plus `tool` for tool writes. The value is never included, and refused writes emit nothing. `MemoryOpSource.onWrite` carries the same notice for programmatic hosts.
- `browseMemoryItems(db, options)` in `@flowgraph/checkpoint-sqlite` lists live items across scopes and threads, newest first, filtered by org, scopes, project, graph and key prefix, with paging. Each item carries its derived `scope` (`memoryRowScope`). It is for hosts that show memory to its owners; `ctx.memory` is unchanged.
