---
"@flowgraph/core": minor
"@flowgraph/spec": minor
---

`map` runs items in dependency order with `with.dependsOn`. It is a per-item template that renders the ids (from the new `with.id`) or indexes of the items this item waits for. Items run in waves under the map's `concurrency`; `collect` stays in input order. Cycles, self-dependencies, unknown ids, out-of-range indexes and duplicate ids fail the map before any item starts (`MAP_DEPENDENCY_CYCLE`, `MAP_DEPENDENCY_UNKNOWN`, `MAP_ITEM_ID_DUPLICATE`, `MAP_ITEM_ID_INVALID`). A failed item's dependents never start. After an item interrupt, finished items do not re-run on resume. Memo keys are unchanged.

**What to change:** nothing for existing graphs; a map without `dependsOn` compiles and runs as before. With `memoize`, add any dependency output an item reads to its inputs or `memoize.key`.
