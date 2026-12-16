---
"@flowgraph/core": patch
"@flowgraph/checkpoint-sqlite": patch
"@flowgraph/checkpoint-postgres": patch
---

Threads that finished before the graph set `retention.finishedTtl` are stored as finished rows with `deletable = 0` and no TTL, so they were never deleted. With `finishedTtl` set, the retention sweep now gives such a row the current `finishedTtl` (and `maxFinishedThreads`, if configured), so it is deleted that long after its last update. Only rows with neither a TTL nor a cap are adopted; a row recorded with either keeps it, and paused, active and failed rows are untouched. Memory saver sweeps do the same. Core exports `finishedTtlRequested`.

Data-affecting behavior: with `finishedTtl` set, finished threads recorded while it was unset are now deleted `finishedTtl` after their last update. This includes a finished thread whose run used a per-thread retention policy without deletion, since the row cannot be told apart from an older one.
