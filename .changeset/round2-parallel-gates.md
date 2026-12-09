---
"@flowgraph/core": minor
---

New lint warning `PARALLEL_GATES_WAIT` when one node fans out to two or more
`hitl` / `workshop` gates. Those gates open in the same step, so no branch moves
on until all of them are answered. The warning and the docs point to
`spawn` / `await` for branches that should continue on their own.
