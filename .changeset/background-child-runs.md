---
"@flowgraph/spec": minor
"@flowgraph/core": minor
---

Add `spawn` and `await` nodes for background child runs. `spawn` starts a graph on its own thread (`{parent}/{spawnId}/1`, the placement child-thread scheme) and returns a handle at once, so the parent keeps going while gates inside the child pause only the child. `await` attaches to the child and maps its result into the parent exactly once. A spawn that runs again attaches to the existing child instead of starting another; `await` with `cancel: true` stops the child.
