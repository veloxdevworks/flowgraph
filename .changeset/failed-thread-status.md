---
"@flowgraph/core": minor
"@flowgraph/spec": minor
"@flowgraph/checkpoint-sqlite": minor
"@flowgraph/checkpoint-postgres": minor
"@flowgraph/cli": patch
---

A run that ends with an unrecovered node error leaves its thread `failed`, not `paused`. A failed thread is still resumable (resuming sets it `active` again) and is kept like a paused one, unless the new `runtime.checkpoint.retention.failedTtl` is set (a duration such as `30d`, default `null`), which deletes failed threads that long after the failure. `thread inspect` reports `lastRun` as `{ status: "completed", at }` for a finished thread, and a failed `lastRun` carries `at` when the saver recorded the failure.

Data-affecting behavior:

- Checkpoint schema 9 on sqlite and 7 on Postgres add the `failed` status and `failed_ttl_ms` on `fg_checkpoint_threads`. SQLite cannot alter a CHECK constraint, so the migration rebuilds the table inside its transaction and keeps every row and index. A flowgraph build from before this change refuses a migrated database at open ("checkpoint schema version N is newer than this flowgraph supports") instead of writing to it. Upgrade every host that shares the database before the first one opens it.
- Only an `error` run whose checkpoint holds the node error is marked failed. Interrupted, paused and aborted runs, and a re-prompt budget that ran out, stay `paused`.
- Code that lists `CheckpointThreadStatus` values must handle `failed`. `retentionStatusForRun(status, failed)` takes the new flag.
