---
"@flowgraph/core": minor
"@flowgraph/checkpoint-sqlite": minor
"@flowgraph/checkpoint-postgres": minor
"@flowgraph/server": minor
"@flowgraph/testing": minor
---

Memory: pinned items, read-aware eviction, undo, an org review queue, and memory over HTTP.

- Eviction drops the least recently used item (written or read; reads are marked at most hourly). Items with the attr `pinned: true` are never evicted and come first in recall; a scope full of pinned items refuses new keys with `MEMORY_SCOPE_FULL`.
- Writes are refused when they contain a secret value the run has resolved, not only when they match a credential pattern.
- New `memory.review` host option (`{ journal, proposals }`). With a journal every long-term write gets an `undoId` on its `memory.write` event and `undoMemoryWrite` restores the earlier item (refusing with `MEMORY_UNDO_CONFLICT` over a later write). With a proposal store, the builtin `remember`/`forget` tools queue org-scope changes for review (`memory.proposal` event); `approveMemoryProposal` / `rejectMemoryProposal` resolve them. Entries are swept after seven days.
- `openSqliteBackend` and `openPostgresBackend` return `review` (memory schema 6 adds `fg_memory_undo` and `fg_memory_proposals`); `createInMemoryReviewStore()` for tests.
- The server serves durable memory at `/v1/memory/*` (reads, writes, undo, proposals), limited to the caller's org; `createHttpMemoryClient` is the client.
- `@flowgraph/testing` adds `describeMemoryReviewConformance` and a pinned/LRU case in the backend conformance suite.
