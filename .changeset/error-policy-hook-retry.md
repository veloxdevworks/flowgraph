---
"@flowgraph/core": minor
---

Node error handling now follows one path for plain nodes and map items:

- When a `node:error` hook asks for a `retry` and the retry fails too, the error goes to the node's `on.error` policy instead of failing the run. `on.error: route:<node>` reaches the recovery node (with the retry's error as `{{ lastError }}`), and `continue` swallows it. Hooks are not asked a second time.
- A `node:error` hook `retry` runs the node or map item once more through its full `retry.maxAttempts`. It now also re-runs a failed map item, as it does for a plain node. Before, map items ignored it.
- When several map items fail and route to different nodes, the route of the lowest failing item index wins, whatever order the items finish in. Before, the highest failing index won. `{{ lastError }}` in the recovery node (and the nodes after it) is the winning item's error.

**What to change:** if a map's items can route to different recovery nodes (for example a `node:error` hook that picks the route from the error), the run now lands on the lowest failing index's node instead of the highest one's. Check that the recovery node you expect for that case is the one for the lowest index. Graphs whose items all route to one node are not affected.

A broad `node:error` hook that returns `retry` (with no `where:`) now also re-runs every failing map item through its full `retry.maxAttempts`, which can double the cost of flaky agent items. Narrow such hooks with `where:` if that isn't wanted.
