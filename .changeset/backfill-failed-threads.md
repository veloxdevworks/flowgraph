---
"@flowgraph/core": patch
"@flowgraph/checkpoint-sqlite": minor
"@flowgraph/checkpoint-postgres": minor
---

Threads that failed before the `failed` status existed (checkpoint schema 9 on sqlite, 7 on Postgres) still read `paused`, so retention never deleted them although `thread inspect` reported their last run as failed. A new migration marks them `failed`: a `paused` thread whose newest root checkpoint holds an `__error__` write. A thread paused at a gate, a finished thread and an active thread are untouched, and a reconciled thread is still resumable (resuming sets it `active`). Because the migration has no retention config, the retention sweep gives any `failed` row that carries no TTL the current `failedTtl` (when one is set), so reconciled threads are deleted that long after their last update. Memory saver sweeps do the same.

Data-affecting behavior:

- Checkpoint schema 10 on sqlite and 8 on Postgres. A flowgraph build from before this change refuses a migrated database at open ("checkpoint schema version N is newer than this flowgraph supports"). Upgrade every host that shares the database before the first one opens it.
- With `failedTtl` set, `failed` threads recorded while it was unset (not only reconciled ones) are now also deleted `failedTtl` after their last update.
